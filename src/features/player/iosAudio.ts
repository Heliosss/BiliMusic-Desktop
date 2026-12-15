import {useLoudnessSettings} from '../../services/loudness'
import type {NativeControlAction} from './contracts'
import {normalizeNativeSnapshot} from './contracts'
import {createSnapshotOrder} from './snapshotOrder'
import {createPlaybackHandoff} from './playbackHandoff'
import {writeNativeQueue} from './nativeQueue'
import {sourceTrack} from '../../domain/importedPresentation'
import {addPluginListener, invoke, type PluginListener} from '@tauri-apps/api/core'
import type {Track} from '../../domain/track'
import {createNativeClock} from './nativeClock'
import type {QueueSource, RepeatMode} from './playerStore'
import type {AutomaticResumePolicy, ResumeThreshold} from './resumePolicy'

import type {NativeAudioState as IOSAudioState, PlayerSnapshot} from './contracts'
export type {NativeAudioState as IOSAudioState} from './contracts'

let ready: Promise<PluginListener> | undefined
let listener: PluginListener | undefined
const retiredListeners = new Set<PluginListener>()
const removingListeners = new Set<PluginListener>()
let consumer: ((state: PlayerSnapshot) => void) | undefined
let listenerGeneration = 0
let lastEventAt = performance.now()
const clock = createNativeClock()
const order = createSnapshotOrder()
const handoff = createPlaybackHandoff()

function removeRetiredListeners() {
  for (const value of retiredListeners) {
    if (removingListeners.has(value)) continue
    removingListeners.add(value)
    void value
      .unregister()
      .then(
        () => {
          retiredListeners.delete(value)
        },
        () => undefined
      )
      .finally(() => removingListeners.delete(value))
  }
}

function bindIOSAudio() {
  const generation = ++listenerGeneration
  if (listener) retiredListeners.add(listener)
  listener = undefined
  removeRetiredListeners()
  ready = addPluginListener<IOSAudioState>('ios-player', 'state', state => {
    if (generation !== listenerGeneration) return
    if (!order.accept(state)) return
    if (state.action) {
      if (!handoff.shouldAcceptNativeAction(state)) return
      lastEventAt = performance.now()
      consumer?.(normalizeNativeSnapshot(state))
      return
    }
    if (!handoff.shouldAcceptNativeSnapshot(state)) return
    handoff.completeAdvance()
    lastEventAt = performance.now()
    clock.update(state, performance.now())
    consumer?.(normalizeNativeSnapshot(state))
  })
    .then(value => {
      if (generation !== listenerGeneration) {
        retiredListeners.add(value)
        removeRetiredListeners()
      } else {
        listener = value
        lastEventAt = performance.now()
      }
      return value
    })
    .catch(error => {
      if (generation === listenerGeneration) ready = undefined
      throw error
    })
  return ready
}
export function observeIOSAudio(callback: (state: PlayerSnapshot) => void) {
  consumer = callback
  return ready ?? bindIOSAudio()
}
export const restartIOSAudioObservation = bindIOSAudio
export const iosListenerAge = () => performance.now() - lastEventAt
export const setIOSCollection = (id: string, collectionRef?: string) => invoke('plugin:ios-player|control', {action: 'collection', id, collectionRef})
export const syncIOSQueue = (tracks: Track[], repeatMode: RepeatMode, shuffled: boolean, resumeThresholdSeconds: ResumeThreshold = 0, source?: QueueSource) => writeNativeQueue('ios-player', tracks, repeatMode, shuffled, resumeThresholdSeconds, source)
export async function playIOSAudio(track: Track, url: string, position: number, volume: number, playing = true, collectionRef?: string, rate = 1, seamless = false, upgradeUrl?: string, automaticResume?: AutomaticResumePolicy, loudnessGainDb = 0, diagnosticId?: string, accountSession?: string) {
  await ready
  await invoke('plugin:ios-player|play', {
    ...(accountSession ? {accountSession} : {}),
    ...(diagnosticId ? {diagnosticId} : {}),
    loudnessEnabled: useLoudnessSettings.getState().enabled,
    loudnessRevision: useLoudnessSettings.getState().revision,
    loudnessGainDb,
    url,
    id: track.id,
    track: sourceTrack(track),
    position,
    volume,
    playing,
    collectionRef,
    rate,
    ...(seamless ? {seamless: true} : {}),
    ...(upgradeUrl ? {upgradeUrl} : {}),
    ...(automaticResume ? {automaticResume} : {})
  })
}
export const controlIOSAudio = (action: NativeControlAction, value = 0, settingsRevision?: number, playback?: {id: string; session?: string}) => invoke('plugin:ios-player|control', {action, value, ...playback, ...(settingsRevision !== undefined ? {settingsRevision} : {})})
export const snapshotIOSAudio = async () => {
  const observed = order.latest
  const state = await invoke<IOSAudioState>('plugin:ios-player|snapshot')
  const serviceStopped = state.stopped && !state.engineInstanceId && !state.id && !state.action
  const accepted = serviceStopped ? order.retireIfCurrent(observed) : order.accept(state)
  if (!accepted) return normalizeNativeSnapshot(order.latest ?? {stopped: true})
  if (serviceStopped) {
    handoff.retireEngine(observed?.engineInstanceId)
    clock.update(state, performance.now())
    return normalizeNativeSnapshot(state)
  }
  if (state.action) {
    if (!handoff.shouldAcceptNativeAction(state)) return normalizeNativeSnapshot(order.latest ?? {stopped: true})
    lastEventAt = performance.now()
    return normalizeNativeSnapshot(state)
  }
  if (!handoff.shouldAcceptNativeSnapshot(state)) return normalizeNativeSnapshot(order.latest ?? {stopped: true})
  handoff.completeAdvance()
  lastEventAt = performance.now()
  clock.update(state, performance.now())
  return normalizeNativeSnapshot(state)
}
export const prepareIOSAudio = (track: Track, position = 0) => invoke('plugin:ios-player|control', {action: 'prepare', id: track.id, track: sourceTrack(track), value: position})
export function iosPlaybackClock() {
  return clock.position(performance.now())
}
