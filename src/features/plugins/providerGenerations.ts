import type {Grant, PluginManifest, PluginSession} from './context'

export type ProviderDescriptor = {
  readonly provider: string
  readonly id?: string
  readonly contract: string
  readonly version: number
  readonly title?: string
}

export type ProviderRecord = ProviderDescriptor & {
  readonly registrationId: string
  readonly digest?: string
  readonly authVersion: string
  readonly providerInstance?: string
  readonly callbackToken?: string
  readonly callbackSequence?: number
  readonly source: 'declared' | 'dynamic'
  readonly session?: PluginSession
  readonly generation: number
  readonly key: string
}

export type ProviderBinding =
  | {
      readonly kind: 'bound'
      readonly registrationId: string
      readonly authVersion: string
      readonly callbackToken?: string
      readonly callbackSequence?: number
      readonly providerInstance?: string
    }
  | {readonly kind: 'initial'}
  | {readonly kind: 'unregistered'}

type InstalledSnapshot = {
  manifest: PluginManifest
  grants: Grant[]
  digest?: string
}

type DeclaredEntry = {
  record: ProviderRecord
  digestKey: string
  grantsKey: string
}

type CallbackState = {
  nonce?: string
  tokenSequence: number
  sequence: number
  token?: string
  unregistered: boolean
}

export type ProviderScopeState = {
  sequence: number
  declared: Map<string, DeclaredEntry>
  dynamic: Map<PluginSession, Map<string, ProviderRecord>>
  callbacks: Map<PluginSession, Map<string, CallbackState>>
}

const scopes = new WeakMap<object, ProviderScopeState>()

export function providerScope(scope: object): ProviderScopeState {
  let state = scopes.get(scope)
  if (!state) {
    state = {sequence: 0, declared: new Map(), dynamic: new Map(), callbacks: new Map()}
    scopes.set(scope, state)
  }
  return state
}

function compareCodeUnits(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function canonicalJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map(item => (item === undefined ? null : canonicalJsonValue(item)))
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort(compareCodeUnits)) {
      const entry = source[key]
      if (entry === undefined) continue
      result[key] = canonicalJsonValue(entry)
    }
    return result
  }
  return null
}

function utf8Bytes(value: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value)
  const out: number[] = []
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x80) out.push(code)
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    else out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
  }
  return Uint8Array.from(out)
}

function hashUtf8(value: string) {
  let h1 = 0x811c9dc5
  let h2 = 0x050c5d1f
  for (const byte of utf8Bytes(value)) {
    h1 = Math.imul((h1 ^ byte) >>> 0, 0x01000193) >>> 0
    h2 = Math.imul((h2 ^ (byte ^ 0x5a)) >>> 0, 0x01000193) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

export function grantsFingerprint(grants: readonly Grant[]) {
  const entries = grants.map(grant => [grant.name, grant.scope === undefined || grant.scope === null ? '' : JSON.stringify(canonicalJsonValue(grant.scope))] as const).sort((left, right) => compareCodeUnits(left[0], right[0]) || compareCodeUnits(left[1], right[1]))
  return hashUtf8(JSON.stringify(entries))
}

export function providerAuthVersion(digest: string, grants: readonly Grant[], generation: number) {
  return `${digest}:${grantsFingerprint(grants)}:${generation}`
}

export function providesContract(grants: readonly Grant[], contract: string) {
  return grants.some(grant => grant.name === 'extensions.provide' && grant.scope && Array.isArray((grant.scope as Record<string, unknown>).contracts) && ((grant.scope as Record<string, unknown>).contracts as unknown[]).includes(contract))
}

function snapshotDigest(entry: InstalledSnapshot) {
  const digest = 'digest' in entry && typeof (entry as {digest?: unknown}).digest === 'string' ? (entry as {digest: string}).digest : undefined
  return digest ?? entry.manifest.version
}

function nextGeneration(state: ProviderScopeState) {
  state.sequence += 1
  return state.sequence
}

type DesiredDeclared = {
  provider: string
  id: string
  title: string
  contract: string
  version: number
  digest: string
  digestKey: string
  grantsKey: string
  grants: readonly Grant[]
}

function addDeclared(desired: Map<string, DesiredDeclared>, entry: InstalledSnapshot) {
  const providerId = entry.manifest.id
  const hasDigest = 'digest' in entry && typeof (entry as {digest?: unknown}).digest === 'string'
  const digest = snapshotDigest(entry)
  const digestKey = String(hasDigest ? digest : `version:${entry.manifest.version}`)
  const grantsKey = grantsFingerprint(entry.grants)
  for (const declaration of entry.manifest.contributes?.providers ?? []) {
    if (!providesContract(entry.grants, declaration.contract)) continue
    const key = `${providerId}|${declaration.contract}|${declaration.version}|${declaration.id}`
    desired.set(key, {
      provider: providerId,
      id: declaration.id,
      title: declaration.title,
      contract: declaration.contract,
      version: declaration.version,
      digest,
      digestKey,
      grantsKey,
      grants: entry.grants
    })
  }
}

function desiredDeclaredProviders(installed: readonly InstalledSnapshot[]) {
  const desired = new Map<string, DesiredDeclared>()
  for (const entry of installed) addDeclared(desired, entry)
  return desired
}

export function reconcileDeclaredProviders(state: ProviderScopeState, installed: readonly InstalledSnapshot[]) {
  const desired = desiredDeclaredProviders(installed)
  for (const [key, existing] of [...state.declared]) {
    const next = desired.get(key)
    if (next && next.digestKey === existing.digestKey && next.grantsKey === existing.grantsKey) continue
    state.declared.delete(key)
  }
  for (const [key, item] of desired) {
    if (state.declared.has(key)) continue
    const generation = nextGeneration(state)
    const record: ProviderRecord = {
      provider: item.provider,
      id: item.id,
      title: item.title,
      contract: item.contract,
      version: item.version,
      digest: item.digest,
      registrationId: `decl:${key}:${generation}`,
      authVersion: providerAuthVersion(item.digest, item.grants, generation),
      source: 'declared',
      generation,
      key
    }
    state.declared.set(key, {record, digestKey: item.digestKey, grantsKey: item.grantsKey})
  }
}

export function declaredProviderRecords(state: ProviderScopeState, installed: readonly InstalledSnapshot[]) {
  reconcileDeclaredProviders(state, installed)
  return [...state.declared.values()].map(entry => entry.record)
}

function callbackTokenIdentity(token: string | undefined) {
  if (!token) return undefined
  const match = /^cb:([^:]+):([1-9]\d*)$/.exec(token)
  if (!match) return undefined
  const sequence = Number(match[2])
  if (!Number.isSafeInteger(sequence)) return undefined
  return {nonce: match[1], sequence}
}

function computeCallbackRegistration(previous: CallbackState | undefined, callbackToken?: string) {
  const identity = callbackTokenIdentity(callbackToken)
  const sameNonce = Boolean(identity && previous && previous.nonce === identity.nonce)
  if (identity && sameNonce && identity.sequence <= previous!.tokenSequence) return undefined
  const previousSequence = previous?.sequence ?? 0
  const sequence = !identity || sameNonce ? previousSequence + 1 : 1
  const priorTokenSequence = sameNonce ? (previous?.tokenSequence ?? 0) : 0
  const tokenSequence = identity ? Math.max(identity.sequence, priorTokenSequence) : (previous?.tokenSequence ?? 0)
  return {identity, sequence, tokenSequence}
}

function ensureSessionMap<T>(map: Map<PluginSession, Map<string, T>>, session: PluginSession) {
  let entries = map.get(session)
  if (!entries) {
    entries = new Map()
    map.set(session, entries)
  }
  return entries
}

export function registerDynamicProvider(state: ProviderScopeState, session: PluginSession, key: string, descriptor: {id?: string; title?: string; contract: string; version: number}, digest: string, grants: readonly Grant[], callbackToken?: string) {
  const previous = state.callbacks.get(session)?.get(key)
  const next = computeCallbackRegistration(previous, callbackToken)
  if (!next) return undefined
  const generation = nextGeneration(state)
  const record: ProviderRecord = {
    provider: session.manifest.id,
    ...(descriptor.id ? {id: descriptor.id} : {}),
    ...(descriptor.title !== undefined ? {title: descriptor.title} : {}),
    contract: descriptor.contract,
    version: descriptor.version,
    digest,
    registrationId: `dyn:${session.instance}:${generation}`,
    authVersion: providerAuthVersion(digest, grants, generation),
    providerInstance: session.instance,
    ...(callbackToken !== undefined && {callbackToken}),
    callbackSequence: next.sequence,
    source: 'dynamic',
    session,
    generation,
    key
  }
  ensureSessionMap(state.dynamic, session).set(key, record)
  ensureSessionMap(state.callbacks, session).set(key, {
    ...(next.identity?.nonce !== undefined && {nonce: next.identity.nonce}),
    tokenSequence: next.tokenSequence,
    sequence: next.sequence,
    ...(callbackToken !== undefined && {token: callbackToken}),
    unregistered: false
  })
  return record
}

export function removeDynamicProvider(state: ProviderScopeState, session: PluginSession, key: string, callbackToken?: string) {
  const owned = state.dynamic.get(session)
  const removed = owned?.get(key)
  if (!removed) return undefined
  if (callbackToken !== undefined && removed.callbackToken !== callbackToken) return undefined
  owned?.delete(key)
  if (!owned?.size) state.dynamic.delete(session)
  let callbacks = state.callbacks.get(session)
  if (!callbacks) {
    callbacks = new Map()
    state.callbacks.set(session, callbacks)
  }
  const previous = callbacks.get(key)
  const identity = callbackTokenIdentity(removed.callbackToken)
  const retainedNonce = previous?.nonce ?? identity?.nonce
  callbacks.set(key, {
    ...(retainedNonce !== undefined && {nonce: retainedNonce}),
    tokenSequence: previous?.tokenSequence ?? identity?.sequence ?? 0,
    sequence: previous?.sequence ?? removed.callbackSequence ?? 1,
    unregistered: true
  })
  return removed
}

export function removeDynamicSession(state: ProviderScopeState, session: PluginSession) {
  const removed = [...(state.dynamic.get(session)?.values() ?? [])]
  state.dynamic.delete(session)
  state.callbacks.delete(session)
  return removed
}

export function dynamicProviderRecords(state: ProviderScopeState) {
  return [...state.dynamic.values()].flatMap(owned => [...owned.values()])
}

type DeclaredBinding = {readonly kind: 'bound'; readonly record: ProviderRecord} | {readonly kind: 'initial'} | {readonly kind: 'unregistered'}

function sessionMatchesProvider(session: PluginSession, provider: string, providerInstance?: string) {
  if (session.signal.aborted || session.manifest.id !== provider) return false
  return providerInstance === undefined || session.instance === providerInstance
}

function candidateMatchesDeclared(candidate: ProviderRecord, record: ProviderRecord) {
  if (candidate.provider !== record.provider || candidate.contract !== record.contract || candidate.version !== record.version) return false
  return record.id === undefined || candidate.id === undefined || candidate.id === record.id
}

function findLiveDeclaredDynamic(state: ProviderScopeState, record: ProviderRecord, providerInstance?: string): ProviderRecord | undefined {
  let fallback: ProviderRecord | undefined
  for (const [session, owned] of state.dynamic) {
    if (!sessionMatchesProvider(session, record.provider, providerInstance)) continue
    for (const candidate of owned.values()) {
      if (!candidateMatchesDeclared(candidate, record)) continue
      if (providerInstance !== undefined) return candidate
      fallback ??= candidate
    }
  }
  return fallback
}

function hasUnregisteredDeclaredCallback(state: ProviderScopeState, record: ProviderRecord, providerInstance?: string) {
  const key = `${record.contract}@${record.version}`
  for (const [session, entries] of state.callbacks) {
    if (!sessionMatchesProvider(session, record.provider, providerInstance)) continue
    if (entries.get(key)?.unregistered) return true
  }
  return false
}

function declaredBinding(state: ProviderScopeState, record: ProviderRecord, providerInstance?: string): DeclaredBinding {
  const live = findLiveDeclaredDynamic(state, record, providerInstance)
  if (live) return {kind: 'bound', record: live}
  if (hasUnregisteredDeclaredCallback(state, record, providerInstance)) return {kind: 'unregistered'}
  return {kind: 'initial'}
}

export function providerBinding(state: ProviderScopeState, record: ProviderRecord, providerInstance?: string): ProviderBinding {
  if (record.source === 'dynamic') {
    return {
      kind: 'bound',
      registrationId: record.registrationId,
      authVersion: record.authVersion,
      ...(record.callbackToken !== undefined && {callbackToken: record.callbackToken}),
      ...(record.callbackSequence !== undefined && {callbackSequence: record.callbackSequence}),
      ...(record.providerInstance !== undefined && {providerInstance: record.providerInstance})
    }
  }
  const binding = declaredBinding(state, record, providerInstance)
  if (binding.kind !== 'bound') return {kind: binding.kind}
  const current = binding.record
  return {
    kind: 'bound',
    registrationId: current.registrationId,
    authVersion: current.authVersion,
    ...(current.callbackToken !== undefined && {callbackToken: current.callbackToken}),
    ...(current.callbackSequence !== undefined && {callbackSequence: current.callbackSequence}),
    ...(current.providerInstance !== undefined && {providerInstance: current.providerInstance})
  }
}

export function providerBindingCurrent(expected: ProviderBinding, current: ProviderBinding) {
  if (expected.kind === 'bound') {
    return current.kind === 'bound' && current.registrationId === expected.registrationId && current.authVersion === expected.authVersion && current.callbackToken === expected.callbackToken && current.callbackSequence === expected.callbackSequence
  }
  if (expected.kind === 'initial') {
    return current.kind === 'initial' || (current.kind === 'bound' && current.callbackSequence === 1)
  }
  return false
}

export function liveProviderRecord(state: ProviderScopeState, record: ProviderRecord, expected?: {readonly binding: ProviderBinding; readonly providerInstance?: string}) {
  if (record.source === 'dynamic') {
    if (record.session?.signal.aborted) return undefined
    const current = record.session ? state.dynamic.get(record.session)?.get(record.key) : undefined
    if (!current || current.registrationId !== record.registrationId || current.authVersion !== record.authVersion || current.callbackToken !== record.callbackToken || current.callbackSequence !== record.callbackSequence) return undefined
    if (expected && !providerBindingCurrent(expected.binding, providerBinding(state, current, expected.providerInstance))) return undefined
    return current
  }
  const existing = state.declared.get(record.key)
  if (!existing || existing.record.registrationId !== record.registrationId || existing.record.authVersion !== record.authVersion) return undefined
  if (expected) {
    const current = providerBinding(state, existing.record, expected.providerInstance)
    if (!providerBindingCurrent(expected.binding, current)) return undefined
  }
  return existing.record
}

export function invalidateDeclaredPlugin(state: ProviderScopeState, plugin: string) {
  const contracts = new Set<string>()
  for (const [key, entry] of [...state.declared]) {
    if (entry.record.provider !== plugin) continue
    contracts.add(entry.record.contract)
    state.declared.delete(key)
  }
  return [...contracts]
}

export function invalidateProviderScope(state: ProviderScopeState) {
  const contracts = new Set<string>()
  for (const entry of state.declared.values()) contracts.add(entry.record.contract)
  state.declared.clear()
  for (const owned of state.dynamic.values()) {
    for (const record of owned.values()) contracts.add(record.contract)
  }
  state.dynamic.clear()
  state.callbacks.clear()
  return [...contracts]
}
