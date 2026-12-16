import {isDetachedServiceStopped, type NativeAudioState} from './contracts'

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

type EndedIdentity = {
  engineInstanceId?: string
  sessionId?: string
  sourceRevision?: number
  revision?: number
  trackId?: string
  id?: string
  playRequest?: number
}

export type EndedKey = string | EndedIdentity

type ConfirmedSession = {
  engineInstanceId: string
  sessionId: string
  sourceRevision: number
  trackId?: string
}

const mediaActions = new Set(['next', 'previous', 'ended', 'pause', 'resume'])
const advanceActions = new Set(['next', 'previous', 'ended'])

function revisionOf(state: Pick<NativeAudioState, 'sourceRevision' | 'revision'>) {
  return state.sourceRevision ?? state.revision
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

function endedTrackId(key: EndedIdentity) {
  return key.trackId ?? key.id ?? ''
}

function endedRevision(key: EndedIdentity) {
  return key.sourceRevision ?? key.revision
}

function isStampedEnded(key: EndedIdentity) {
  return key.engineInstanceId !== undefined || key.sessionId !== undefined || key.sourceRevision !== undefined || key.revision !== undefined
}

function stampedEndedKey(key: EndedIdentity) {
  return ['stamped', key.engineInstanceId ?? '', key.sessionId ?? '', endedRevision(key) ?? '', endedTrackId(key)].join('\u0000')
}

function legacyEndedKey(key: EndedIdentity) {
  return ['legacy', endedTrackId(key), key.playRequest ?? ''].join('\u0000')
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

function shouldAcceptResume(state: NativeAudioState, context: NativeActionContext, intent: PlaybackIntent, pauseWatermark: PlaybackWatermark | undefined, activeSession: ConfirmedSession | undefined) {
  if (intent !== 'pause') return true
  if (context.source === 'interruption' || context.source === 'focus') return false
  const userInitiated = isUserInitiatedResume(context)
  if (!hasActionStamp(state) || !pauseWatermark) return userInitiated
  if (differs(state.engineInstanceId, pauseWatermark.engineInstanceId) || differs(state.sessionId, pauseWatermark.sessionId)) {
    // A different session in the action packet is never proof of advancing
    // past an explicit pause. Only a session/engine already confirmed by a
    // snapshot after the pause may supersede the watermark.
    return Boolean(activeSession && activeSession.engineInstanceId === state.engineInstanceId && activeSession.sessionId === state.sessionId)
  }
  return revisionAdvances(revisionOf(state), pauseWatermark.sourceRevision ?? pauseWatermark.revision, state.sequence, pauseWatermark.sequence)
}

function endedKeyFromState(state: NativeAudioState, context: NativeActionContext): EndedIdentity {
  const trackId = state.track?.id ?? state.id ?? context.trackId ?? ''
  const revision = revisionOf(state)
  if (state.engineInstanceId !== undefined || state.sessionId !== undefined || revision !== undefined) {
    return {engineInstanceId: state.engineInstanceId, sessionId: state.sessionId, sourceRevision: revision, trackId}
  }
  return {trackId, playRequest: context.playRequest}
}

export function createPlaybackHandoff() {
  let intent: PlaybackIntent = 'play'
  let generation = 0
  let pauseWatermark: PlaybackWatermark | undefined
  let activeEngine: string | undefined
  let activeSession: ConfirmedSession | undefined
  const retiredEngines = new Set<string>()
  const retiredSessions = new Set<string>()
  const acceptedActionKeys = new Set<string>()
  const acceptedEndedKeys = new Set<string>()
  let pendingUnstampedAction: {action: string; playRequest?: number; trackId?: string} | undefined

  function sessionKey(engineInstanceId: string, sessionId: string) {
    return `${engineInstanceId}:${sessionId}`
  }

  function isSyntheticLegacy(engineInstanceId?: string, sessionId?: string) {
    return engineInstanceId === 'legacy' || Boolean(sessionId?.startsWith('legacy:'))
  }

  function isRetiredSession(engineInstanceId?: string, sessionId?: string) {
    if (!engineInstanceId || !sessionId || isSyntheticLegacy(engineInstanceId, sessionId)) return false
    return retiredSessions.has(sessionKey(engineInstanceId, sessionId))
  }

  function retireActiveSession() {
    if (!activeSession) return
    if (!isSyntheticLegacy(activeSession.engineInstanceId, activeSession.sessionId)) {
      addBounded(retiredSessions, sessionKey(activeSession.engineInstanceId, activeSession.sessionId))
    }
    activeSession = undefined
  }

  function retireEngine(engineInstanceId?: string) {
    const id = engineInstanceId ?? activeEngine
    if (id) {
      if (id !== 'legacy') retiredEngines.add(id)
      if (activeEngine === id) activeEngine = undefined
    }
    if (activeSession && (engineInstanceId === undefined || activeSession.engineInstanceId === engineInstanceId)) retireActiveSession()
  }

  function acceptEngine(engineInstanceId?: string) {
    if (!engineInstanceId) return true
    if (engineInstanceId !== 'legacy' && retiredEngines.has(engineInstanceId)) return false
    if (activeEngine && activeEngine !== engineInstanceId) {
      if (activeEngine !== 'legacy') retiredEngines.add(activeEngine)
      if (activeSession?.engineInstanceId === activeEngine) retireActiveSession()
    }
    activeEngine = engineInstanceId
    return true
  }

  function isAllowedActionSession(state: NativeAudioState) {
    if (state.engineInstanceId && state.sessionId) {
      if (isRetiredSession(state.engineInstanceId, state.sessionId)) return false
      if (activeSession && (activeSession.engineInstanceId !== state.engineInstanceId || activeSession.sessionId !== state.sessionId)) return false
    }
    return !state.engineInstanceId || acceptEngine(state.engineInstanceId)
  }

  function clearExplicitPause() {
    ++generation
    intent = 'play'
    pauseWatermark = undefined
    return generation
  }

  function recordConfirmedSession(state: NativeAudioState) {
    if (!state.engineInstanceId || !state.sessionId) return
    const trackId = state.track?.id ?? state.id
    const revision = revisionOf(state)
    if (trackId === undefined || revision === undefined) return
    if (activeSession && (activeSession.engineInstanceId !== state.engineInstanceId || activeSession.sessionId !== state.sessionId)) retireActiveSession()
    activeSession = {engineInstanceId: state.engineInstanceId, sessionId: state.sessionId, sourceRevision: revision, trackId}
  }

  function matchesActiveSession(key: EndedIdentity) {
    if (!isStampedEnded(key) || key.engineInstanceId === undefined || key.sessionId === undefined || !activeSession) return true
    return activeSession.engineInstanceId === key.engineInstanceId && activeSession.sessionId === key.sessionId
  }

  function isConfirmedNewerEnded(key: EndedIdentity) {
    if (!activeSession || !pauseWatermark) return false
    if (key.engineInstanceId !== activeSession.engineInstanceId || key.sessionId !== activeSession.sessionId) return false
    const keyRevision = endedRevision(key)
    if (keyRevision !== undefined && keyRevision < activeSession.sourceRevision) return false
    if (differs(key.engineInstanceId, pauseWatermark.engineInstanceId)) return true
    if (differs(key.sessionId, pauseWatermark.sessionId)) return true
    const watermarkRevision = pauseWatermark.sourceRevision ?? pauseWatermark.revision
    if (keyRevision !== undefined && watermarkRevision !== undefined) return keyRevision > watermarkRevision
    return false
  }

  function pauseBlocksEnded(key: EndedIdentity) {
    if (intent !== 'pause') return false
    const watermark = pauseWatermark
    if (!isStampedEnded(key)) {
      if (!watermark) return true
      if (watermark.playRequest !== undefined && key.playRequest !== undefined && key.playRequest !== watermark.playRequest) return false
      if (watermark.trackId !== undefined && endedTrackId(key) && watermark.trackId !== endedTrackId(key)) return false
      return true
    }
    if (!watermark) return true
    const sameEngine = !differs(key.engineInstanceId, watermark.engineInstanceId)
    const sameSession = !differs(key.sessionId, watermark.sessionId)
    const keyRevision = endedRevision(key)
    const watermarkRevision = watermark.sourceRevision ?? watermark.revision
    const notNewer = keyRevision === undefined || watermarkRevision === undefined || keyRevision <= watermarkRevision
    if (sameEngine && sameSession && notNewer) return true
    return !isConfirmedNewerEnded(key)
  }

  function acceptActionEvent(state: NativeAudioState, context: NativeActionContext, action: string) {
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
  }

  function acceptEnded(key: EndedKey) {
    if (typeof key === 'string') {
      if (intent === 'pause' || !key || acceptedEndedKeys.has(key)) return false
      addBounded(acceptedEndedKeys, key)
      return true
    }
    if (!key || typeof key !== 'object') return false
    const stamped = isStampedEnded(key)
    if (stamped && !matchesActiveSession(key)) return false
    if (pauseBlocksEnded(key)) return false
    const normalized = stamped ? stampedEndedKey(key) : legacyEndedKey(key)
    if (!normalized || acceptedEndedKeys.has(normalized)) return false
    addBounded(acceptedEndedKeys, normalized)
    return true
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
    get activeConfirmedSession() {
      return activeSession ? {...activeSession} : undefined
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
      activeSession = undefined
      retiredEngines.clear()
      retiredSessions.clear()
      acceptedActionKeys.clear()
      acceptedEndedKeys.clear()
      pendingUnstampedAction = undefined
    },
    completeAdvance() {
      pendingUnstampedAction = undefined
    },
    shouldAcceptNativeSnapshot(state: NativeAudioState, _context: NativeActionContext = {}) {
      if (isDetachedServiceStopped(state)) {
        retireEngine()
        return true
      }
      if (isRetiredSession(state.engineInstanceId, state.sessionId)) return false
      if (state.engineInstanceId && !acceptEngine(state.engineInstanceId)) return false
      if (intent === 'pause' && state.status === 'playing') {
        if (!pauseWatermark) return false
        if (!advancesPast(state, pauseWatermark)) return false
      }
      recordConfirmedSession(state)
      return true
    },
    shouldAcceptNativeAction(state: NativeAudioState, context: NativeActionContext = {}) {
      const action = state.action
      if (!action) return true
      if (!isAllowedActionSession(state)) return false
      if (!mediaActions.has(action)) return true
      if (action === 'resume') return shouldAcceptResume(state, context, intent, pauseWatermark, activeSession)
      if (action === 'ended') return acceptEnded(endedKeyFromState(state, context))
      return acceptActionEvent(state, context, action)
    },
    shouldAcceptEnded(key: EndedKey) {
      return acceptEnded(key)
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
