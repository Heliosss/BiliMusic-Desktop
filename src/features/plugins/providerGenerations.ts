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
  readonly source: 'declared' | 'dynamic'
  readonly session?: PluginSession
  readonly generation: number
  readonly key: string
}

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

export type ProviderScopeState = {
  sequence: number
  declared: Map<string, DeclaredEntry>
  dynamic: Map<PluginSession, Map<string, ProviderRecord>>
}

const scopes = new WeakMap<object, ProviderScopeState>()

export function providerScope(scope: object): ProviderScopeState {
  let state = scopes.get(scope)
  if (!state) {
    state = {sequence: 0, declared: new Map(), dynamic: new Map()}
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

export function registerDynamicProvider(state: ProviderScopeState, session: PluginSession, key: string, descriptor: {id?: string; title?: string; contract: string; version: number}, digest: string, grants: readonly Grant[]) {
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
    source: 'dynamic',
    session,
    generation,
    key
  }
  let owned = state.dynamic.get(session)
  if (!owned) {
    owned = new Map()
    state.dynamic.set(session, owned)
  }
  owned.set(key, record)
  return record
}

export function removeDynamicProvider(state: ProviderScopeState, session: PluginSession, key: string) {
  const owned = state.dynamic.get(session)
  const removed = owned?.get(key)
  if (!removed) return undefined
  owned?.delete(key)
  if (!owned?.size) state.dynamic.delete(session)
  return removed
}

export function removeDynamicSession(state: ProviderScopeState, session: PluginSession) {
  const removed = [...(state.dynamic.get(session)?.values() ?? [])]
  state.dynamic.delete(session)
  return removed
}

export function dynamicProviderRecords(state: ProviderScopeState) {
  return [...state.dynamic.values()].flatMap(owned => [...owned.values()])
}

export function liveProviderRecord(state: ProviderScopeState, record: ProviderRecord) {
  if (record.source === 'dynamic') {
    if (record.session?.signal.aborted) return undefined
    const current = record.session ? state.dynamic.get(record.session)?.get(record.key) : undefined
    return current && current.registrationId === record.registrationId && current.authVersion === record.authVersion ? current : undefined
  }
  const existing = state.declared.get(record.key)
  return existing && existing.record.registrationId === record.registrationId && existing.record.authVersion === record.authVersion ? existing.record : undefined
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
  return [...contracts]
}
