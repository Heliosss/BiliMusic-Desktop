export type CapabilityAvailability = 'available' | 'unavailable'
export type CapabilityAuthorization = 'authorized' | 'unauthorized'
export type CapabilityExecutionState = 'valid' | 'stale' | 'revoked' | 'cancelled'

export type CapabilityAssessment = {
  availability: CapabilityAvailability
  authorization: CapabilityAuthorization
  execution: CapabilityExecutionState
  usable: boolean
  reason?: string
}

export type CapabilityProviderDescriptor = {
  readonly provider: string
  readonly id?: string
  readonly contract: string
  readonly version: number
  readonly registrationId?: string
  readonly digest?: string
}

export type CapabilitySelectionPreference = {kind: 'default'} | {kind: 'builtin'} | {kind: 'plugin'; provider: string; id?: string; registrationId?: string}

export type CapabilitySelectionResult<T extends CapabilityProviderDescriptor> = {status: 'builtin'} | {status: 'selected'; provider: T; source: 'user' | 'default'} | {status: 'unavailable'; reason: 'not_found' | 'stale_registration' | 'unauthorized'}

function compareText(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

export function sortCapabilityProviders<T extends CapabilityProviderDescriptor>(items: readonly T[]): T[] {
  return [...items].sort((left, right) => {
    return compareText(left.provider, right.provider) || compareText(left.id ?? '', right.id ?? '') || compareText(left.contract, right.contract) || left.version - right.version || compareText(left.registrationId ?? '', right.registrationId ?? '')
  })
}

export type BuiltInProviderDescriptor = {readonly key: string}

export type BuiltInSelectionPreference = {kind: 'default'} | {kind: 'builtin'; key?: string}

export type BuiltInSelectionResult<T extends BuiltInProviderDescriptor> = {status: 'selected'; provider: T; source: 'user' | 'default'} | {status: 'unavailable'; reason: 'not_found' | 'duplicate_key'}

/**
 * Deterministic, order-independent built-in provider resolver:
 * 1) Explicit key matches exactly; a missing key returns unavailable and NEVER
 *    silently falls back to another built-in provider.
 * 2) The default preference prefers defaultKey (or the legacy `builtin` key),
 *    then the canonically sorted first provider; an empty list is unavailable.
 * 3) Duplicate keys are rejected deterministically before selecting anything.
 */
export function selectBuiltInProvider<T extends BuiltInProviderDescriptor>(providers: readonly T[], options: {preference?: BuiltInSelectionPreference; defaultKey?: string} = {}): BuiltInSelectionResult<T> {
  const ordered = [...providers].sort((left, right) => compareText(left.key, right.key))
  for (let index = 1; index < ordered.length; index++) {
    if (ordered[index].key === ordered[index - 1].key) return {status: 'unavailable', reason: 'duplicate_key'}
  }
  const preference = options.preference ?? {kind: 'default'}
  if (preference.kind === 'builtin' && preference.key !== undefined) {
    const matched = ordered.find(item => item.key === preference.key)
    return matched ? {status: 'selected', provider: matched, source: 'user'} : {status: 'unavailable', reason: 'not_found'}
  }
  if (!ordered.length) return {status: 'unavailable', reason: 'not_found'}
  const preferred = ordered.find(item => item.key === (options.defaultKey ?? 'builtin'))
  return preferred ? {status: 'selected', provider: preferred, source: 'default'} : {status: 'selected', provider: ordered[0], source: 'default'}
}

export function assessCapabilityAccess(input: {available: boolean; authorized: boolean; executionValid: boolean; revoked?: boolean; cancelled?: boolean; reason?: string}): CapabilityAssessment {
  const availability: CapabilityAvailability = input.available ? 'available' : 'unavailable'
  const authorization: CapabilityAuthorization = input.authorized ? 'authorized' : 'unauthorized'
  const execution: CapabilityExecutionState = input.cancelled ? 'cancelled' : input.revoked ? 'revoked' : input.executionValid ? 'valid' : 'stale'
  const usable = availability === 'available' && authorization === 'authorized' && execution === 'valid'
  return {
    availability,
    authorization,
    execution,
    usable,
    ...(usable ? {} : {reason: input.reason ?? (availability === 'unavailable' ? 'not_found' : authorization === 'unauthorized' ? 'permission_denied' : execution === 'cancelled' ? 'cancelled' : 'stale_context')})
  }
}

type PluginSelectionPreference = Extract<CapabilitySelectionPreference, {kind: 'plugin'}>

function selectPluginProvider<T extends CapabilityProviderDescriptor>(ordered: readonly T[], preference: PluginSelectionPreference): CapabilitySelectionResult<T> {
  const matched = ordered.filter(item => item.provider === preference.provider && (preference.id === undefined || item.id === preference.id))
  if (!matched.length) return {status: 'unavailable', reason: 'not_found'}
  if (preference.registrationId !== undefined) {
    const exact = matched.find(item => item.registrationId === preference.registrationId)
    if (!exact) return {status: 'unavailable', reason: 'stale_registration'}
    return {status: 'selected', provider: exact, source: 'user'}
  }
  return {status: 'selected', provider: matched[0], source: 'user'}
}

/**
 * Deterministic, order-independent capability provider resolver:
 * 1) Explicit user choice always takes precedence; if unavailable or its
 *    registration rotated, returns `unavailable` and NEVER silently falls back.
 * 2) Otherwise chooses explicit defaultKey (or built-in when absent), using
 *    canonical sorting so registration/installation order never alters results.
 */
export function selectCapabilityProvider<T extends CapabilityProviderDescriptor>(
  providers: readonly T[],
  options: {
    preference?: CapabilitySelectionPreference
    defaultProvider?: {provider: string; id?: string}
    allowBuiltIn?: boolean
  } = {}
): CapabilitySelectionResult<T> {
  const ordered = sortCapabilityProviders(providers)
  const preference = options.preference ?? {kind: 'default'}

  if (preference.kind === 'builtin') {
    return options.allowBuiltIn === false ? {status: 'unavailable', reason: 'not_found'} : {status: 'builtin'}
  }

  if (preference.kind === 'plugin') return selectPluginProvider(ordered, preference)

  if (options.defaultProvider) {
    const fallback = ordered.find(item => item.provider === options.defaultProvider?.provider && (options.defaultProvider?.id === undefined || item.id === options.defaultProvider.id))
    if (fallback) return {status: 'selected', provider: fallback, source: 'default'}
  }

  if (options.allowBuiltIn !== false) return {status: 'builtin'}
  return ordered.length ? {status: 'selected', provider: ordered[0], source: 'default'} : {status: 'unavailable', reason: 'not_found'}
}

export async function executeWithCapabilityGuard<T>(options: {checkBefore: () => CapabilityAssessment; checkAfter: () => CapabilityAssessment; run: () => Promise<T>; commit: (value: T) => void}): Promise<{committed: boolean; assessment: CapabilityAssessment; value?: T}> {
  const before = options.checkBefore()
  if (!before.usable) return {committed: false, assessment: before}
  const value = await options.run()
  const after = options.checkAfter()
  if (!after.usable) return {committed: false, assessment: after}
  options.commit(value)
  return {committed: true, assessment: after, value}
}
