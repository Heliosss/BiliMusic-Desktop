import type {NativeAudioState} from './contracts'

export type PlaybackIntent = 'play' | 'pause'

export type PlaybackWatermark = {
  intentGeneration?: number
  engineInstanceId?: string
  sessionId?: string
  sourceRevision?: number
  revision?: number
  sequence?: number
  trackId?: string
  playRequest?: number
  logicalPlaybackVersion?: number
}

export type PlaybackIntentState = {
  kind: PlaybackIntent
  generation: number
  pause?: PlaybackWatermark
}

export type NativeActionContext = {
  playRequest?: number
  trackId?: string
  autonomousQueue?: boolean
  advancing?: boolean
  source?: 'user' | 'media-key' | 'interruption' | 'focus' | 'native'
  userInitiated?: boolean
}

export type EndedKey = string | {engineInstanceId?: string; sessionId?: string; sourceRevision?: number; revision?: number; trackId?: string; id?: string; playRequest?: number}

const mediaActions = new Set(['next', 'previous', 'ended', 'resume'])
const advanceActions = new Set(['next', 'previous', 'ended'])

function revisionOf(state: Pick<NativeAudioState, 'sourceRevision' | 'revision'>) {
  return state.sourceRevision ?? state.revision
}

function isServiceStopped(state: NativeAudioState) {
  return Boolean(state.stopped && !state.engineInstanceId && !state.id && !state.action)
}

function hasActionStamp(state: NativeAudioState) {
  return state.engineInstanceId !== undefined || state.sessionId !== undefined || state.sourceRevision !== undefined || state.revision !== undefined || state.sequence !== undefined || state.id !== undefined || state.track?.id !== undefined
}

function actionKey(state: NativeAudioState) {
  const sequence = state.sequence
  const revision = revisionOf(state)
  // Stamped duplicates are identified by driver, session, source revision and
  // sequence. An id distinguishes commands that only carry an asset identity.
  return [state.action ?? '', state.engineInstanceId ?? '', state.sessionId ?? '', revision ?? '', sequence ?? '', sequence === undefined ? (state.id ?? state.track?.id ?? '') : ''].join('\u0000')
}

function endedKeyOf(key: EndedKey) {
  if (typeof key === 'string') return key
  if (!key || typeof key !== 'object') return ''
  return [key.engineInstanceId ?? '', key.sessionId ?? '', key.sourceRevision ?? key.revision ?? '', key.trackId ?? key.id ?? '', key.playRequest ?? ''].join('\u0000')
}

function addBounded(set: Set<string>, value: string, limit = 256) {
  if (set.size >= limit) {
    const first = set.values().next().value
    if (first !== undefined) set.delete(first)
  }
  set.add(value)
}

function differs(left?: string, right?: string) {
  return Boolean(left && right && left !== right)
}

function sequenceAdvances(stateSequence?: number, watermarkSequence?: number) {
  return stateSequence !== undefined && watermarkSequence !== undefined && stateSequence > watermarkSequence
}

function revisionAdvances(stateRevision?: number, watermarkRevision?: number, stateSequence?: number, watermarkSequence?: number) {
  if (stateRevision === undefined) return sequenceAdvances(stateSequence, watermarkSequence)
  if (watermarkRevision === undefined) return false
  if (stateRevision > watermarkRevision) return true
  if (stateRevision < watermarkRevision) return false
  return sequenceAdvances(stateSequence, watermarkSequence)
}

function advancesPast(state: NativeAudioState, watermark: PlaybackWatermark) {
  if (differs(state.engineInstanceId, watermark.engineInstanceId)) return true
  if (differs(state.sessionId, watermark.sessionId)) return true
  return revisionAdvances(revisionOf(state), watermark.sourceRevision ?? watermark.revision, state.sequence, watermark.sequence)
}

function isUserInitiatedResume(context: NativeActionContext) {
  return context.userInitiated === true || context.source === 'user' || context.source === 'media-key'
}

function shouldAcceptResume(state: NativeAudioState, context: NativeActionContext, intent: PlaybackIntent, pauseWatermark: PlaybackWatermark | undefined) {
  if (intent !== 'pause') return true
  if (context.source === 'interruption' || context.source === 'focus') return false
  const userInitiated = isUserInitiatedResume(context)
  if (!hasActionStamp(state) || !pauseWatermark) return userInitiated
  return advancesPast(state, pauseWatermark)
}

export function createPlaybackHandoff() {
  let intent: PlaybackIntent = 'play'
  let generation = 0
  let pauseWatermark: PlaybackWatermark | undefined
  let activeEngine: string | undefined
  const retiredEngines = new Set<string>()
  const acceptedActionKeys = new Set<string>()
  const acceptedEndedKeys = new Set<string>()
  let pendingUnstampedAction: {action: string; playRequest?: number; trackId?: string} | undefined

  function retireEngine(engineInstanceId?: string) {
    const id = engineInstanceId ?? activeEngine
    if (!id) return
    retiredEngines.add(id)
    if (activeEngine === id) activeEngine = undefined
  }

  function acceptEngine(engineInstanceId?: string) {
    if (!engineInstanceId) return true
    if (retiredEngines.has(engineInstanceId)) return false
    if (activeEngine && activeEngine !== engineInstanceId) retiredEngines.add(activeEngine)
    activeEngine = engineInstanceId
    return true
  }

  function clearExplicitPause() {
    ++generation
    intent = 'play'
    pauseWatermark = undefined
    return generation
  }

  return {
    get intent() {
      return intent
    },
    get generation() {
      return generation
    },
    get pauseWatermark(): PlaybackWatermark | undefined {
      return pauseWatermark ? {...pauseWatermark} : undefined
    },
    get activeEngineInstanceId() {
      return activeEngine
    },
    currentIntent(): PlaybackIntentState {
      return {kind: intent, generation, ...(pauseWatermark ? {pause: {...pauseWatermark}} : {})}
    },
    isExplicitPauseActive() {
      return intent === 'pause'
    },
    markExplicitPause(watermark: PlaybackWatermark = {}) {
      ++generation
      intent = 'pause'
      pauseWatermark = {...watermark, intentGeneration: generation}
      pendingUnstampedAction = undefined
      return {...pauseWatermark}
    },
    clearExplicitPause,
    markPlayIntent(watermark?: PlaybackWatermark) {
      const next = clearExplicitPause()
      pendingUnstampedAction = undefined
      return watermark ? {...watermark, intentGeneration: next} : next
    },
    retireEngine,
    isRetiredEngine(engineInstanceId?: string) {
      return Boolean(engineInstanceId && retiredEngines.has(engineInstanceId))
    },
    observeEngine(engineInstanceId?: string) {
      return acceptEngine(engineInstanceId)
    },
    reset() {
      intent = 'play'
      generation = 0
      pauseWatermark = undefined
      activeEngine = undefined
      retiredEngines.clear()
      acceptedActionKeys.clear()
      acceptedEndedKeys.clear()
      pendingUnstampedAction = undefined
    },
    completeAdvance() {
      pendingUnstampedAction = undefined
    },
    shouldAcceptNativeSnapshot(state: NativeAudioState, _context: NativeActionContext = {}) {
      if (isServiceStopped(state)) {
        retireEngine()
        return true
      }
      if (state.engineInstanceId && !acceptEngine(state.engineInstanceId)) return false
      if (intent === 'pause' && state.status === 'playing') {
        if (!pauseWatermark) return false
        if (!advancesPast(state, pauseWatermark)) return false
      }
      return true
    },
    shouldAcceptNativeAction(state: NativeAudioState, context: NativeActionContext = {}) {
      const action = state.action
      if (!action) return true
      if (state.engineInstanceId) {
        if (retiredEngines.has(state.engineInstanceId)) return false
        if (!acceptEngine(state.engineInstanceId)) return false
      }
      if (!mediaActions.has(action)) return true
      if (action === 'resume') return shouldAcceptResume(state, context, intent, pauseWatermark)
      if (context.autonomousQueue && advanceActions.has(action)) {
        // Autonomous drivers advance natively; foreground only adopts snapshots.
        return true
      }
      if (hasActionStamp(state)) {
        const key = actionKey(state)
        if (acceptedActionKeys.has(key)) return false
        addBounded(acceptedActionKeys, key)
        return true
      }
      const pending = pendingUnstampedAction
      if (pending && pending.action === action) return false
      pendingUnstampedAction = {action, playRequest: context.playRequest, trackId: context.trackId}
      return true
    },
    shouldAcceptEnded(key: EndedKey) {
      const normalized = endedKeyOf(key)
      if (!normalized) return false
      if (acceptedEndedKeys.has(normalized)) return false
      addBounded(acceptedEndedKeys, normalized)
      return true
    }
  }
}

export type PlaybackHandoff = ReturnType<typeof createPlaybackHandoff>

export const playbackHandoff = createPlaybackHandoff()
export const markExplicitPause = (watermark?: PlaybackWatermark) => playbackHandoff.markExplicitPause(watermark)
export const clearExplicitPause = () => playbackHandoff.clearExplicitPause()
export const markPlayIntent = (watermark?: PlaybackWatermark) => playbackHandoff.markPlayIntent(watermark)
export const shouldAcceptNativeAction = (state: NativeAudioState, context?: NativeActionContext) => playbackHandoff.shouldAcceptNativeAction(state, context)
export const shouldAcceptNativeSnapshot = (state: NativeAudioState, context?: NativeActionContext) => playbackHandoff.shouldAcceptNativeSnapshot(state, context)
export const shouldAcceptEnded = (key: EndedKey) => playbackHandoff.shouldAcceptEnded(key)
