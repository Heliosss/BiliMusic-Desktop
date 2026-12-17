import type {LyricCandidate, LyricSearchResult} from '../../domain/lyrics'
import {accountEpoch} from '../../services/accountScope'
import {searchLyrics} from '../../services/desktopApi'
import {commandErrorMessage} from '../../services/userErrors'
import {assessCapabilityAccess, executeWithCapabilityGuard, selectBuiltInProvider, selectCapabilityProvider, type BuiltInSelectionPreference, type CapabilityAssessment} from '../../domain/capabilitySelection'

export type LyricSearchInput = {
  title: string
  artist?: string
  durationSeconds?: number
  forceRefresh?: boolean
  source?: {uploaderName?: string}
  resolvedQuery?: boolean
}

export type LyricSearchRequest = {
  title: string
  artist: string
  durationSeconds?: number
  durationMs?: number
  forceRefresh: boolean
  source?: {uploaderName?: string}
  resolvedQuery: boolean
  signal: AbortSignal
  accountEpoch: number
}

export type LyricSourceSelection = {kind: 'builtin'; key?: string} | {kind: 'plugin'; key: string; plugin: string; providerId: string; title: string; registrationId: string}

export type LyricSearchProvider = {
  readonly kind: 'builtin' | 'plugin'
  readonly key: string
  readonly title: string
  readonly plugin?: string
  readonly providerId?: string
  readonly registrationId?: string
  readonly search: (request: LyricSearchRequest) => Promise<LyricSearchResult>
}

export type LyricProviderLookupResult = {status: 'ready'; provider: LyricSearchProvider} | {status: 'unavailable'; error: Error}

export type LyricSearchState = {
  selection: LyricSourceSelection
  candidates: LyricCandidate[]
  loading: boolean
  searched: boolean
  error: string
  warning: string
}

export type LyricSearchSessionOptions = {
  epoch: number
  getAccountEpoch?: () => number
  builtInProvider?: LyricSearchProvider
  builtInProviders?: readonly LyricSearchProvider[]
  resolvePluginProvider: (selection: Extract<LyricSourceSelection, {kind: 'plugin'}>) => LyricProviderLookupResult
  subscribeProviderChanges?: (listener: () => void) => () => void
  formatError?: (cause: unknown) => string
  initialSelection?: LyricSourceSelection
}

type SearchLyricsFn = typeof searchLyrics

export function secondsToDurationMs(durationSeconds?: number): number | undefined {
  if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return undefined
  return Math.round(durationSeconds * 1000)
}

export function durationMsToSeconds(durationMs?: number): number {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return 0
  return durationMs / 1000
}

export function normalizeLyricSearchInput(input: LyricSearchInput) {
  const durationSeconds = typeof input.durationSeconds === 'number' && Number.isFinite(input.durationSeconds) && input.durationSeconds > 0 ? input.durationSeconds : undefined
  return {
    title: input.title.trim(),
    artist: (input.artist ?? '').trim(),
    durationSeconds,
    durationMs: secondsToDurationMs(durationSeconds),
    forceRefresh: Boolean(input.forceRefresh),
    source: input.source,
    resolvedQuery: Boolean(input.resolvedQuery)
  }
}

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('已停止搜索', 'AbortError')
}

async function runBuiltInSearch(request: LyricSearchRequest, searchFn: SearchLyricsFn): Promise<LyricSearchResult> {
  throwIfAborted(request.signal)
  const result = await searchFn(request.title, request.artist || undefined, request.forceRefresh, request.source, {
    durationSeconds: request.durationSeconds,
    signal: request.signal,
    resolvedQuery: request.resolvedQuery
  })
  throwIfAborted(request.signal)
  return result
}

export function createBuiltInLyricProvider(searchFn: SearchLyricsFn = searchLyrics, options: {key?: string; title?: string} = {}): LyricSearchProvider {
  return {
    kind: 'builtin',
    key: options.key ?? 'builtin',
    title: options.title ?? '内置歌词源',
    search: request => runBuiltInSearch(request, searchFn)
  }
}

export async function searchBuiltInLyrics(input: LyricSearchInput & {signal?: AbortSignal; accountEpoch?: number}, searchFn: SearchLyricsFn = searchLyrics): Promise<LyricSearchResult> {
  const normalized = normalizeLyricSearchInput(input)
  return runBuiltInSearch(
    {
      ...normalized,
      signal: input.signal ?? new AbortController().signal,
      accountEpoch: input.accountEpoch ?? 0
    },
    searchFn
  )
}

function builtInPreference(selection: Extract<LyricSourceSelection, {kind: 'builtin'}>): BuiltInSelectionPreference {
  return selection.key === undefined ? {kind: 'default'} : {kind: 'builtin', key: selection.key}
}

function normalizeBuiltInProviders(options: LyricSearchSessionOptions): LyricSearchProvider[] {
  let providers: LyricSearchProvider[]
  if (options.builtInProviders !== undefined) providers = [...options.builtInProviders]
  else if (options.builtInProvider !== undefined) providers = [options.builtInProvider]
  else providers = [createBuiltInLyricProvider()]
  const counts = new Map<string, number>()
  for (const provider of providers) counts.set(provider.key, (counts.get(provider.key) ?? 0) + 1)
  const duplicates = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([key]) => key)
    .sort((left, right) => {
      if (left < right) return -1
      return left > right ? 1 : 0
    })
  if (duplicates.length) throw new Error(`内置歌词源 key 重复: ${duplicates.join(', ')}`)
  return providers
}

function sameSelection(left: LyricSourceSelection, right: LyricSourceSelection): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'builtin') return right.kind === 'builtin' && (left.key ?? 'builtin') === (right.key ?? 'builtin')
  if (right.kind === 'builtin') return false
  return left.key === right.key && left.plugin === right.plugin && left.providerId === right.providerId && left.title === right.title && left.registrationId === right.registrationId
}

export function createLyricSearchSession(options: LyricSearchSessionOptions) {
  const getAccountEpoch = options.getAccountEpoch ?? accountEpoch
  const builtInProviders = normalizeBuiltInProviders(options)
  const formatError = options.formatError ?? commandErrorMessage
  const listeners = new Set<(state: LyricSearchState) => void>()
  let alive = true
  let operation = 0
  let activeController: AbortController | undefined
  let resultSelection: LyricSourceSelection | undefined
  let state: LyricSearchState = {
    selection: options.initialSelection ?? {kind: 'builtin'},
    candidates: [],
    loading: false,
    searched: false,
    error: '',
    warning: ''
  }

  const update = (patch: Partial<LyricSearchState>) => {
    state = {...state, ...patch}
    for (const listener of listeners) listener(state)
  }

  const unavailable = (error: Error, applies: () => boolean) => {
    if (applies()) {
      resultSelection = undefined
      update({candidates: [], loading: false, error: formatError(error), warning: ''})
    }
  }

  const builtInReady = (selection: Extract<LyricSourceSelection, {kind: 'builtin'}>): boolean => selectBuiltInProvider(builtInProviders, {preference: builtInPreference(selection)}).status === 'selected'

  const invalidateIfUnavailable = (forceError = false): boolean => {
    if (!alive) return false
    let lookupError: Error
    if (state.selection.kind === 'plugin') {
      const lookup = options.resolvePluginProvider(state.selection)
      if (lookup.status === 'ready') return false
      lookupError = lookup.status === 'unavailable' ? lookup.error : new Error('歌词插件来源已失效')
    } else {
      if (builtInReady(state.selection)) return false
      lookupError = new Error('内置歌词源不可用')
    }
    activeController?.abort()
    activeController = undefined
    operation++
    const hadResultOrPending = state.candidates.length > 0 || resultSelection !== undefined || state.loading || Boolean(state.warning)
    resultSelection = undefined
    if (hadResultOrPending || forceError) {
      update({
        candidates: [],
        loading: false,
        warning: '',
        error: formatError(lookupError)
      })
    }
    return true
  }

  let unsubscribeProviders: (() => void) | undefined

  const detachProviders = () => {
    unsubscribeProviders?.()
    unsubscribeProviders = undefined
  }

  const attachProviders = () => {
    if (!alive || unsubscribeProviders || !options.subscribeProviderChanges) return
    unsubscribeProviders = options.subscribeProviderChanges(() => {
      invalidateIfUnavailable(false)
    })
  }

  const resolveProvider = (selection: LyricSourceSelection, applies: () => boolean): LyricSearchProvider | undefined => {
    if (selection.kind === 'builtin') {
      const chosen = selectBuiltInProvider(builtInProviders, {preference: builtInPreference(selection)})
      const available = chosen.status === 'selected'
      const assessment = assessCapabilityAccess({available, authorized: available, executionValid: available})
      if (chosen.status === 'selected' && assessment.usable) return chosen.provider
      unavailable(new Error('内置歌词源不可用'), applies)
      return undefined
    }
    const lookup = options.resolvePluginProvider(selection)
    if (lookup.status === 'ready') {
      const provider = lookup.provider
      const chosen = selectCapabilityProvider(
        [
          {
            provider: provider.plugin ?? selection.plugin,
            id: provider.providerId ?? selection.providerId,
            contract: 'catalog.lyrics-search',
            version: 1,
            ...(provider.registrationId !== undefined && {registrationId: provider.registrationId})
          }
        ],
        {
          preference: {kind: 'plugin', provider: selection.plugin, id: selection.providerId, registrationId: selection.registrationId},
          allowBuiltIn: false
        }
      )
      const assessment = assessCapabilityAccess({available: chosen.status === 'selected', authorized: chosen.status === 'selected', executionValid: chosen.status === 'selected'})
      if (chosen.status === 'selected' && assessment.usable) return provider
    }
    unavailable(lookup.status === 'unavailable' ? lookup.error : new Error('歌词插件来源已失效'), applies)
    return undefined
  }

  const selectionStillReady = (selection: LyricSourceSelection, applies: () => boolean): boolean => {
    if (selection.kind === 'builtin') {
      const available = builtInReady(selection)
      const assessment = assessCapabilityAccess({available, authorized: available, executionValid: available})
      if (assessment.usable) return true
      unavailable(new Error('内置歌词源不可用'), applies)
      return false
    }
    const lookup = options.resolvePluginProvider(selection)
    const assessment = assessCapabilityAccess({available: lookup.status === 'ready', authorized: lookup.status === 'ready', executionValid: lookup.status === 'ready'})
    if (lookup.status === 'ready' && assessment.usable) return true
    unavailable(lookup.status === 'unavailable' ? lookup.error : new Error('歌词插件来源已失效'), applies)
    return false
  }

  const search = async (input: LyricSearchInput): Promise<void> => {
    if (!alive || getAccountEpoch() !== options.epoch) return
    activeController?.abort()
    const controller = new AbortController()
    activeController = controller
    const op = ++operation
    const currentSelection = state.selection
    resultSelection = undefined
    update({loading: true, searched: true, error: '', warning: ''})
    const applies = () => alive && operation === op && !controller.signal.aborted && getAccountEpoch() === options.epoch && sameSelection(state.selection, currentSelection)
    try {
      const provider = resolveProvider(currentSelection, applies)
      if (!provider) return
      const normalized = normalizeLyricSearchInput(input)
      const execution = (): CapabilityAssessment => {
        const valid = applies() && operation === op && !controller.signal.aborted && getAccountEpoch() === options.epoch && sameSelection(state.selection, currentSelection)
        return assessCapabilityAccess({available: true, authorized: true, executionValid: valid, cancelled: controller.signal.aborted})
      }
      await executeWithCapabilityGuard({
        checkBefore: execution,
        checkAfter: () => {
          const ready = selectionStillReady(currentSelection, applies)
          const base = execution()
          if (!base.usable) return base
          if (!ready) return assessCapabilityAccess({available: false, authorized: false, executionValid: false, revoked: true})
          return base
        },
        run: () => provider.search({...normalized, signal: controller.signal, accountEpoch: options.epoch}),
        commit: result => {
          if (applies()) {
            resultSelection = currentSelection
            update({candidates: result.candidates, warning: result.warning || '', error: '', loading: false})
          }
        }
      })
    } catch (cause) {
      if (applies()) {
        resultSelection = undefined
        update({candidates: [], error: formatError(cause), warning: '', loading: false})
      }
    } finally {
      if (activeController === controller) activeController = undefined
      if (applies() && state.loading) update({loading: false})
    }
  }

  const canUseCandidate = (candidate: LyricCandidate): boolean => {
    if (!alive || getAccountEpoch() !== options.epoch) return false
    if (invalidateIfUnavailable(true)) return false
    if (!resultSelection || !sameSelection(state.selection, resultSelection)) return false
    return state.candidates.includes(candidate)
  }

  const selectSource = (selection: LyricSourceSelection) => {
    if (!alive) return
    activeController?.abort()
    activeController = undefined
    operation++
    resultSelection = undefined
    update({selection, candidates: [], loading: false, searched: false, error: '', warning: ''})
  }

  const cancel = () => {
    activeController?.abort()
    activeController = undefined
    operation++
    if (alive && state.loading) update({loading: false})
  }

  const dispose = () => {
    alive = false
    detachProviders()
    activeController?.abort()
    activeController = undefined
    operation++
    resultSelection = undefined
    listeners.clear()
  }

  const subscribe = (listener: (state: LyricSearchState) => void) => {
    if (!alive) return () => {}
    const first = listeners.size === 0
    listeners.add(listener)
    if (first) {
      attachProviders()
      invalidateIfUnavailable(false)
    }
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) detachProviders()
    }
  }

  return {getState: () => state, subscribe, selectSource, search, canUseCandidate, cancel, dispose}
}
