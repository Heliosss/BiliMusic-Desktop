import type {LyricCandidate, LyricSearchResult} from '../../domain/lyrics'
import {accountEpoch} from '../../services/accountScope'
import {searchLyrics} from '../../services/desktopApi'
import {commandErrorMessage} from '../../services/userErrors'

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

export type LyricSourceSelection = {kind: 'builtin'} | {kind: 'plugin'; key: string; plugin: string; providerId: string; title: string; registrationId: string}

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

export function createBuiltInLyricProvider(searchFn: SearchLyricsFn = searchLyrics): LyricSearchProvider {
  return {
    kind: 'builtin',
    key: 'builtin',
    title: '内置歌词源',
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

function sameSelection(left: LyricSourceSelection, right: LyricSourceSelection): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'builtin') return true
  if (right.kind === 'builtin') return false
  return left.key === right.key && left.plugin === right.plugin && left.providerId === right.providerId && left.title === right.title && left.registrationId === right.registrationId
}

export function createLyricSearchSession(options: LyricSearchSessionOptions) {
  const getAccountEpoch = options.getAccountEpoch ?? accountEpoch
  const builtInProvider = options.builtInProvider ?? createBuiltInLyricProvider()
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

  const invalidateIfUnavailable = (forceError = false): boolean => {
    if (!alive || state.selection.kind !== 'plugin') return false
    const lookup = options.resolvePluginProvider(state.selection)
    if (lookup.status === 'ready') return false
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
        error: formatError(lookup.error)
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
    if (selection.kind === 'builtin') return builtInProvider
    const lookup = options.resolvePluginProvider(selection)
    if (lookup.status === 'ready') return lookup.provider
    unavailable(lookup.error, applies)
    return undefined
  }

  const pluginStillReady = (selection: LyricSourceSelection, applies: () => boolean): boolean => {
    if (selection.kind === 'builtin') return true
    const lookup = options.resolvePluginProvider(selection)
    if (lookup.status === 'ready') return true
    unavailable(lookup.error, applies)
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
      const result = await provider.search({...normalized, signal: controller.signal, accountEpoch: options.epoch})
      if (!pluginStillReady(currentSelection, applies)) return
      if (applies()) {
        resultSelection = currentSelection
        update({candidates: result.candidates, warning: result.warning || '', error: '', loading: false})
      }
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
