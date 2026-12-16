import type {FloatingLanguage} from '../../domain/lyricTimeline'
import type {Track} from '../../domain/track'
export type NativeCapabilities = {autonomousQueue: boolean; seamlessSourceSwitch: boolean; nativeSleepTimer: boolean; snapshotRebind: boolean}
export type NativeAudioState = {
  capabilities?: NativeCapabilities
  engineInstanceId?: string
  sessionId?: string
  diagnosticId?: string
  sourceRevision?: number
  autonomousQueue?: boolean
  queueVersion?: number
  track?: Track & {queueId?: string; queueRevision?: number; queueEntryId?: string; bindingVersion?: number; bindingStatus?: string}
  expandedEntries?: Record<string, Track[]>
  recoveryAttempted?: boolean
  sleepDeadline?: number
  sleepDuration?: number
  sleepExpired?: boolean
  revision?: number
  sequence?: number
  seekRevision?: number
  stopped?: boolean
  floatingLyricsEnabled?: boolean
  floatingLyricsFontSize?: number
  floatingLyricsStyleRevision?: number
  floatingLyricsLocked?: boolean
  floatingLyricsLanguage?: FloatingLanguage
  id?: string
  status?: 'playing' | 'paused' | 'buffering' | 'error'
  position?: number
  positionObservedAt?: number
  rate?: number
  duration?: number
  error?: string
  errorCode?: string
  initialErrorCode?: string
  action?: 'next' | 'previous' | 'ended' | 'pause' | 'resume' | 'favorite' | 'cyclemode'
}

export type PlayerSnapshot = NativeAudioState & {engineInstanceId: string; sessionId: string; sourceRevision: number; sequence: number; capabilities: NativeCapabilities}
export function isDetachedServiceStopped(state: NativeAudioState) {
  return Boolean(state.stopped && !state.engineInstanceId && !state.id && !state.action)
}
export function normalizeNativeSnapshot(state: NativeAudioState): PlayerSnapshot | NativeAudioState {
  if (isDetachedServiceStopped(state)) return {...state, stopped: true}
  return {
    ...state,
    engineInstanceId: state.engineInstanceId ?? 'legacy',
    sessionId: state.sessionId ?? `legacy:${state.id ?? ''}`,
    sourceRevision: state.sourceRevision ?? state.revision ?? 0,
    sequence: state.sequence ?? 0,
    capabilities: state.capabilities ?? {autonomousQueue: state.autonomousQueue === true, seamlessSourceSwitch: false, nativeSleepTimer: false, snapshotRebind: false}
  }
}
// Action packets are event envelopes, not full capabilities/clock snapshots.
// Preserve omitted fields so the store never treats fabricated defaults as
// explicit state from the native driver.
export function normalizeNativeAction(state: NativeAudioState): NativeAudioState {
  return {...state}
}

export type NativeControlAction = 'liked' | 'mix-with-others' | 'loudness' | 'loudness-gain' | 'pause' | 'resume' | 'resume-user' | 'stop' | 'next' | 'previous' | 'seek' | 'rate' | 'volume' | 'sleepStart' | 'sleepRepeat' | 'sleepDismiss' | 'sleepCancel' | 'videoFullscreen' | 'keyboard' | 'keepAwake' | 'largeScreen'
export type ControlCommand = {action: NativeControlAction; value?: number}
