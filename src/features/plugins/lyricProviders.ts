import {useMemo} from 'react'
import type {LyricsSearchMatch, ProviderDeclaration} from '../../../packages/plugin-sdk/sdk.mjs'
import {PluginError, validateLyricsSearchResult} from '../../../packages/plugin-sdk/contract.mjs'
import type {LyricCandidate, LyricSearchResult} from '../../domain/lyrics'
import {accountEpoch} from '../../services/accountScope'
import {rankLyricCandidates} from '../../services/musicMatchRanking'
import {canonicalKey, createCallContext, linkAbortSignals, type PluginCallContext} from './callContext'
import {assessCapabilityAccess, executeWithCapabilityGuard, selectCapabilityProvider, sortCapabilityProviders, type CapabilityAssessment} from '../../domain/capabilitySelection'
import {dispatchProviderExtension, useDesktopExtensions, type InstalledExtension} from './host'
import type {ProviderDispatchFn} from './hostDispatch'
import {providesContract} from './workspace'
import {durationMsToSeconds, normalizeLyricSearchInput, secondsToDurationMs, type LyricProviderLookupResult, type LyricSearchProvider, type LyricSearchRequest, type LyricSourceSelection} from '../lyrics/lyricSearch'

const contract = 'catalog.lyrics-search'
const version = 1

export type LyricProvider = ProviderDeclaration & {
  plugin: string
  key: string
  digest?: string
  registrationId: string
}

type ActiveRegistration = {
  provider: LyricProvider
  fingerprint: string
  controller: AbortController
}

type PluginSelection = Extract<LyricSourceSelection, {kind: 'plugin'}>

type DesiredProvider = {
  key: string
  extension: InstalledExtension
  provider: ProviderDeclaration
  fingerprint: string
}

function grantContracts(scope: unknown): unknown[] {
  if (!scope || typeof scope !== 'object') return []
  const contracts = (scope as {contracts?: unknown}).contracts
  return Array.isArray(contracts) ? contracts : []
}

function contractGrants(grants: InstalledExtension['grants']) {
  return grants.filter(grant => grant.name === 'extensions.provide' && (!grant.scope || grantContracts(grant.scope).includes(contract)))
}

function providerFingerprint(extension: InstalledExtension, provider: ProviderDeclaration) {
  return canonicalKey({
    plugin: extension.manifest.id,
    id: provider.id,
    version: provider.version,
    title: provider.title,
    digest: extension.digest ?? '',
    grants: contractGrants(extension.grants)
  })
}

function desiredProviders(extensions: readonly InstalledExtension[]): DesiredProvider[] {
  const desired = new Map<string, DesiredProvider>()
  for (const extension of extensions) {
    if (!providesContract(extension.grants, contract)) continue
    const {manifest} = extension
    for (const provider of manifest.contributes?.providers ?? []) {
      if (provider.contract !== contract || provider.version !== version) continue
      const key = `${manifest.id}:${provider.id}`
      desired.set(key, {key, extension, provider, fingerprint: providerFingerprint(extension, provider)})
    }
  }
  return [...desired.values()]
}

function selectionFor(provider: LyricProvider): PluginSelection {
  return {kind: 'plugin', key: provider.key, plugin: provider.plugin, providerId: provider.id, title: provider.title, registrationId: provider.registrationId}
}

function capabilityDescriptor(provider: LyricProvider) {
  return {
    provider: provider.plugin,
    id: provider.id,
    contract: provider.contract,
    version: provider.version,
    registrationId: provider.registrationId,
    ...(provider.digest !== undefined && {digest: provider.digest}),
    key: provider.key
  }
}

export function mapPluginLyricCandidates(items: LyricsSearchMatch[], sourceLabel: string): LyricCandidate[] {
  return items.map(item => ({
    provider: 'local',
    sourceLabel,
    id: item.id,
    trackName: item.title,
    artistName: item.artist,
    albumName: item.album ?? '',
    duration: durationMsToSeconds(item.durationMs),
    instrumental: false,
    syncedLyrics: item.synced,
    plainLyrics: item.plain,
    translatedLyrics: item.translation,
    romanizedLyrics: item.romanization
  }))
}

export function createLyricProviderRegistry(dispatch: ProviderDispatchFn = dispatchProviderExtension, getAccountEpoch: () => number = accountEpoch) {
  const active = new Map<string, ActiveRegistration>()
  let latestExtensions: readonly InstalledExtension[] = []
  let providersSnapshot: readonly LyricProvider[] = []
  let sequence = 0

  const availabilityError = (selection: PluginSelection): Error => {
    const current = active.get(selection.key)
    if (current && current.provider.registrationId !== selection.registrationId) return new PluginError('stale_context', '所选歌词插件已重新注册或更新，请重新选择')
    if (latestExtensions.some(item => item.manifest.id === selection.plugin)) return new PluginError('permission_denied', '所选歌词插件授权已撤销或未启用歌词提供能力')
    return new PluginError('not_found', '所选歌词插件已不可用')
  }

  const selectionError = (selection: PluginSelection, reason?: 'not_found' | 'stale_registration' | 'unauthorized') => {
    if (reason === 'stale_registration') return new PluginError('stale_context', '所选歌词插件已重新注册或更新，请重新选择')
    if (reason === 'unauthorized') return new PluginError('permission_denied', '所选歌词插件授权已撤销或未启用歌词提供能力')
    return availabilityError(selection)
  }

  const assessRequest = (entry: ActiveRegistration, request: LyricSearchRequest, selection: PluginSelection): CapabilityAssessment => {
    const current = active.get(entry.provider.key)
    const live = current === entry && entry.provider.registrationId === selection.registrationId
    const extension = latestExtensions.find(item => item.manifest.id === entry.provider.plugin)
    const authorized = Boolean(extension && providesContract(extension.grants, contract))
    const declared = Boolean(extension?.manifest.contributes?.providers?.some(provider => provider.id === entry.provider.id && provider.contract === contract && provider.version === version))
    return assessCapabilityAccess({
      available: authorized && declared && Boolean(current),
      authorized,
      executionValid: live && request.accountEpoch === getAccountEpoch(),
      revoked: Boolean(extension) && !authorized,
      cancelled: request.signal.aborted
    })
  }

  const assessmentError = (entry: ActiveRegistration, request: LyricSearchRequest, selection: PluginSelection, assessment: CapabilityAssessment) => {
    if (request.signal.aborted || assessment.execution === 'cancelled') return new PluginError('cancelled', '插件操作已取消')
    if (request.accountEpoch !== getAccountEpoch()) return new PluginError('stale_context', '账号会话已切换')
    return availabilityError(selection)
  }

  const searchRegistered = async (entry: ActiveRegistration, request: LyricSearchRequest): Promise<LyricSearchResult> => {
    const selection = selectionFor(entry.provider)
    const before = assessRequest(entry, request, selection)
    if (!before.usable) throw assessmentError(entry, request, selection, before)
    if (!request.title) return {candidates: []}
    const linked = linkAbortSignals(request.signal, entry.controller.signal)
    try {
      const callContext = createCallContext({
        signal: linked.signal,
        authScope: 'foreground',
        owner: 'page',
        accountSession: String(request.accountEpoch),
        authVersion: entry.provider.digest ?? entry.provider.registrationId,
        registrationId: entry.provider.registrationId
      })
      let committed: LyricSearchResult | undefined
      const outcome = await executeWithCapabilityGuard({
        checkBefore: () => assessRequest(entry, request, selection),
        checkAfter: () => assessRequest(entry, request, selection),
        run: async () => {
          const raw = await dispatch(
            entry.provider.plugin,
            'extension',
            {
              id: entry.provider.id,
              contract,
              version,
              method: 'search',
              input: {
                title: request.title,
                artist: request.artist,
                ...(request.durationMs !== undefined && {durationMs: request.durationMs})
              }
            },
            callContext
          )
          const mapped = mapPluginLyricCandidates(validateLyricsSearchResult(raw), entry.provider.title)
          return {candidates: rankLyricCandidates(mapped, request.title, request.artist, request.durationSeconds)}
        },
        commit: value => {
          committed = value
        }
      })
      if (!outcome.committed || !committed) throw assessmentError(entry, request, selection, outcome.assessment)
      return committed
    } catch (error) {
      if (request.signal.aborted) throw error
      if (request.accountEpoch !== getAccountEpoch()) throw new PluginError('stale_context', '账号会话已切换')
      if (active.get(entry.provider.key) !== entry) throw availabilityError(selection)
      throw error
    } finally {
      linked.dispose()
    }
  }

  const adapterFor = (entry: ActiveRegistration): LyricSearchProvider => {
    const {provider} = entry
    return {
      kind: 'plugin',
      key: provider.key,
      title: provider.title,
      plugin: provider.plugin,
      providerId: provider.id,
      registrationId: provider.registrationId,
      search: request => searchRegistered(entry, request)
    }
  }

  const sync = (extensions: readonly InstalledExtension[]): readonly LyricProvider[] => {
    latestExtensions = extensions
    const desired = sortCapabilityProviders(
      desiredProviders(extensions).map(item => ({
        item,
        provider: item.extension.manifest.id,
        id: item.provider.id,
        contract: item.provider.contract,
        version: item.provider.version
      }))
    ).map(entry => entry.item)
    const desiredByKey = new Map(desired.map(item => [item.key, item]))
    let changed = false
    for (const [key, entry] of [...active]) {
      const next = desiredByKey.get(key)
      if (next && next.fingerprint === entry.fingerprint) continue
      entry.controller.abort()
      active.delete(key)
      changed = true
    }
    const nextProviders: LyricProvider[] = []
    for (const item of desired) {
      const existing = active.get(item.key)
      if (existing) {
        nextProviders.push(existing.provider)
        continue
      }
      const provider: LyricProvider = {
        ...item.provider,
        plugin: item.extension.manifest.id,
        key: item.key,
        ...(item.extension.digest !== undefined && {digest: item.extension.digest}),
        registrationId: `${item.key}#${++sequence}`
      }
      active.set(item.key, {provider, fingerprint: item.fingerprint, controller: new AbortController()})
      nextProviders.push(provider)
      changed = true
    }
    const stable = !changed && providersSnapshot.length === nextProviders.length && providersSnapshot.every((provider, index) => provider === nextProviders[index])
    if (stable) return providersSnapshot
    providersSnapshot = nextProviders
    return providersSnapshot
  }

  const resolve = (selection: PluginSelection): LyricProviderLookupResult => {
    const descriptors = sortCapabilityProviders([...active.values()].map(entry => capabilityDescriptor(entry.provider)))
    const choice = selectCapabilityProvider(descriptors, {
      preference: {kind: 'plugin', provider: selection.plugin, id: selection.providerId, registrationId: selection.registrationId},
      allowBuiltIn: false
    })
    if (choice.status === 'selected') {
      const entry = active.get(choice.provider.key)
      if (entry && entry.provider.registrationId === selection.registrationId) return {status: 'ready', provider: adapterFor(entry)}
    }
    const reason = choice.status === 'unavailable' ? choice.reason : undefined
    return {status: 'unavailable', error: selectionError(selection, reason)}
  }

  return {sync, resolve}
}

export const lyricProviderRegistry = createLyricProviderRegistry()
const providerListeners = new Set<() => void>()
lyricProviderRegistry.sync(useDesktopExtensions.getState().extensions)
useDesktopExtensions.subscribe(state => {
  lyricProviderRegistry.sync(state.extensions)
  for (const listener of [...providerListeners]) listener()
})

export function resolveLyricPluginProvider(selection: PluginSelection): LyricProviderLookupResult {
  return lyricProviderRegistry.resolve(selection)
}

export function subscribeLyricProviders(listener: () => void): () => void {
  providerListeners.add(listener)
  return () => {
    providerListeners.delete(listener)
  }
}

export function lyricProviderListenerCount(): number {
  return providerListeners.size
}

export function useLyricProviders(): readonly LyricProvider[] {
  const extensions = useDesktopExtensions(state => state.extensions)
  return useMemo(() => lyricProviderRegistry.sync(extensions), [extensions])
}

export async function searchPluginLyrics(provider: LyricProvider, title: string, artist: string, durationSeconds?: number, options: {signal?: AbortSignal; callContext?: PluginCallContext} = {}): Promise<LyricCandidate[]> {
  const callContext =
    options.callContext ??
    createCallContext({
      signal: options.signal,
      authScope: 'foreground',
      owner: 'page',
      authVersion: provider.digest ?? provider.registrationId,
      registrationId: provider.registrationId
    })
  if (options.signal?.aborted || callContext.signal?.aborted) throw new PluginError('cancelled', '插件操作已取消')
  const normalized = normalizeLyricSearchInput({title, artist, durationSeconds})
  if (!normalized.title) return []
  const durationMs = normalized.durationMs ?? secondsToDurationMs(durationSeconds)
  const assess = () =>
    assessCapabilityAccess({
      available: true,
      authorized: true,
      executionValid: !(options.signal?.aborted || callContext.signal?.aborted),
      cancelled: options.signal?.aborted || callContext.signal?.aborted
    })
  let committed: LyricCandidate[] | undefined
  const outcome = await executeWithCapabilityGuard({
    checkBefore: assess,
    checkAfter: assess,
    run: async () => {
      const result = await dispatchProviderExtension(
        provider.plugin,
        'extension',
        {
          id: provider.id,
          contract,
          version,
          method: 'search',
          input: {title: normalized.title, artist: normalized.artist, ...(durationMs !== undefined && {durationMs})}
        },
        callContext
      )
      return mapPluginLyricCandidates(validateLyricsSearchResult(result), provider.title)
    },
    commit: value => {
      committed = value
    }
  })
  if (!outcome.committed || !committed) throw new PluginError('cancelled', '插件操作已取消')
  return committed
}
