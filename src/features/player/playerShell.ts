import {usePlayerStore, type PlayerState} from './playerStore'

type PlayerStateAction = {[Key in keyof PlayerState]-?: PlayerState[Key] extends (...args: never[]) => unknown ? Key : never}[keyof PlayerState]
type Primitive = string | number | boolean | bigint | symbol | null | undefined

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends Primitive
    ? T
    : T extends ReadonlyArray<infer Item>
      ? ReadonlyArray<DeepReadonly<Item>>
      : T extends ReadonlyMap<infer Key, infer Value>
        ? ReadonlyMap<DeepReadonly<Key>, DeepReadonly<Value>>
        : T extends ReadonlySet<infer Item>
          ? ReadonlySet<DeepReadonly<Item>>
          : T extends object
            ? {readonly [Key in keyof T]: DeepReadonly<T[Key]>}
            : T

export type PlayerReadonlyState = DeepReadonly<Omit<PlayerState, PlayerStateAction>>

const MUTATION_ERROR = 'Read-only player state cannot be mutated'
const MUTATING_ARRAY_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin'])
const MAP_MUTATORS = new Set(['set', 'delete', 'clear'])
const SET_MUTATORS = new Set(['add', 'delete', 'clear'])
const DATE_MUTATORS = new Set(['setTime', 'setMilliseconds', 'setSeconds', 'setMinutes', 'setHours', 'setDate', 'setMonth', 'setFullYear', 'setUTCMilliseconds', 'setUTCSeconds', 'setUTCMinutes', 'setUTCHours', 'setUTCDate', 'setUTCMonth', 'setUTCFullYear'])

const readonlySnapshots = new WeakMap<PlayerState, PlayerReadonlyState>()
const readonlyProxies = new WeakMap<object, object>()
const readonlyProxySet = new WeakSet<object>()

function rejectMutation(): never {
  throw new TypeError(MUTATION_ERROR)
}

function readOnlyMethodResult(result: unknown): unknown {
  if (result && typeof result === 'object' && typeof (result as {next?: unknown}).next === 'function') return result
  return readonlyView(result)
}

function collectionMutators(target: object): Set<string> | null {
  if (target instanceof Map) return MAP_MUTATORS
  if (target instanceof Set) return SET_MUTATORS
  if (target instanceof Date) return DATE_MUTATORS
  return null
}

function readonlyCollectionGet(target: object, property: string | symbol): unknown {
  const current = Reflect.get(target, property, target) as unknown
  if (typeof current !== 'function') return readonlyView(current)
  if (typeof property === 'string' && collectionMutators(target)?.has(property)) return rejectMutation
  const method = current as (...args: unknown[]) => unknown
  return (...args: unknown[]) => readOnlyMethodResult(Reflect.apply<object, unknown[], unknown>(method, target, args))
}

function readonlyGet(target: object, property: string | symbol, receiver: object, isArray: boolean): unknown {
  if (isArray && typeof property === 'string' && MUTATING_ARRAY_METHODS.has(property)) return rejectMutation
  const descriptor = Reflect.getOwnPropertyDescriptor(target, property)
  if (descriptor && !descriptor.configurable && 'value' in descriptor && !descriptor.writable) return descriptor.value as unknown
  if (target instanceof Map || target instanceof Set || target instanceof Date) return readonlyCollectionGet(target, property)
  return readonlyView(Reflect.get(target, property, receiver) as unknown)
}

function hasFrozenObjectProperty(target: object): boolean {
  if (Object.isExtensible(target)) return false
  for (const key of Reflect.ownKeys(target)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(target, key)
    if (descriptor && !descriptor.configurable && 'value' in descriptor && !descriptor.writable && descriptor.value !== null && typeof descriptor.value === 'object') return true
  }
  return false
}

function createReadonlyProxy(target: object, isArray: boolean): object {
  return new Proxy(target, {
    get(currentTarget, property, receiver) {
      return readonlyGet(currentTarget, property, receiver as object, isArray)
    },
    set() {
      return rejectMutation()
    },
    defineProperty() {
      return rejectMutation()
    },
    deleteProperty() {
      return rejectMutation()
    },
    setPrototypeOf() {
      return rejectMutation()
    }
  })
}

function readonlyProjection(target: object, isArray: boolean): object {
  const projection: object = isArray ? new Array((target as unknown[]).length) : {}
  const proxy = createReadonlyProxy(projection, isArray)
  readonlyProxySet.add(proxy)
  readonlyProxies.set(target, proxy)
  for (const key of Reflect.ownKeys(target)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(target, key)
    if (!descriptor || !descriptor.enumerable) continue
    const value: unknown = 'value' in descriptor ? (descriptor.value as unknown) : Reflect.get(target, key, target)
    Reflect.set(projection, key, readonlyView(value))
  }
  return proxy
}

function readonlyView<T>(value: T): DeepReadonly<T> {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value as DeepReadonly<T>
  if (typeof value === 'function') return value
  if (readonlyProxySet.has(value)) return value as DeepReadonly<T>
  const cached = readonlyProxies.get(value)
  if (cached) return cached as DeepReadonly<T>

  const target = value as object
  const isArray = Array.isArray(target)
  if (hasFrozenObjectProperty(target)) return readonlyProjection(target, isArray) as DeepReadonly<T>
  const proxy = createReadonlyProxy(target, isArray)
  readonlyProxySet.add(proxy)
  readonlyProxies.set(target, proxy)
  return proxy as DeepReadonly<T>
}

function readonlyState(state: PlayerState): PlayerReadonlyState {
  const cached = readonlySnapshots.get(state)
  if (cached) return cached
  const snapshot: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(state)) {
    if (typeof value !== 'function') snapshot[key] = readonlyView(value)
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
