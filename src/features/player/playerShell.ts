import {usePlayerStore, type PlayerState} from './playerStore'

type PlayerStateAction = {[Key in keyof PlayerState]-?: PlayerState[Key] extends (...args: never[]) => unknown ? Key : never}[keyof PlayerState]
export type PlayerReadonlyState = Omit<PlayerState, PlayerStateAction>

const readonlySnapshots = new WeakMap<PlayerState, PlayerReadonlyState>()

function readonlyState(state: PlayerState): PlayerReadonlyState {
  const cached = readonlySnapshots.get(state)
  if (cached) return cached
  const snapshot: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(state)) {
    if (typeof value !== 'function') snapshot[key] = value
  }
  const readonly = Object.freeze(snapshot) as PlayerReadonlyState
  readonlySnapshots.set(state, readonly)
  return readonly
}

export function usePlayerReadonly<T>(selector: (state: PlayerReadonlyState) => T): T {
  return usePlayerStore(state => selector(readonlyState(state)))
}

export function getPlayerReadonlyState(): PlayerReadonlyState {
  return readonlyState(usePlayerStore.getState())
}

export function subscribePlayerReadonly(listener: (state: PlayerReadonlyState, previous: PlayerReadonlyState) => void): () => void {
  return usePlayerStore.subscribe((state, previous) => listener(readonlyState(state), readonlyState(previous)))
}

export function setQueueOpen(open: boolean): void {
  usePlayerStore.getState().setQueueOpen(open)
}

export function openQueuePanel(): void {
  setQueueOpen(true)
}

export function closeQueuePanel(): void {
  setQueueOpen(false)
}

export function dismissQueueFeedback(serial?: number): void {
  usePlayerStore.getState().dismissQueueFeedback(serial)
}

export function clearPlaybackError(): void {
  usePlayerStore.getState().clearError()
}
