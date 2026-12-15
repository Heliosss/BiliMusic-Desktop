import {readFile, stat} from 'node:fs/promises'
import {isAbsolute, join, normalize, resolve} from 'node:path'

const fixturePath = 'tests/fixtures/refactor-samples.json'
const requiredSections = ['legacyQueue', 'legacyDatabase', 'legacyPluginPackages', 'accountSwitchRoundtrip']

function assertSafeReference(reference) {
  if (typeof reference !== 'string' || !reference.trim()) throw new Error('Refactor sample reference must be a path')
  const normalized = normalize(reference)
  if (isAbsolute(reference) || normalized.startsWith('..') || normalized.split(/[\\/]/).includes('..')) {
    throw new Error(`Refactor sample reference must stay inside the repository: ${reference}`)
  }
  return reference.replaceAll('\\', '/')
}

export async function loadRefactorSamples(rootDir = process.cwd()) {
  const absoluteRoot = resolve(rootDir)
  const raw = await readFile(join(absoluteRoot, fixturePath), 'utf8')
  const samples = JSON.parse(raw)
  if (!samples || typeof samples !== 'object' || Array.isArray(samples)) {
    throw new Error('Refactor samples fixture must be a JSON object')
  }
  if (samples.schemaVersion !== 1) throw new Error('Unsupported refactor samples schema version')
  for (const section of requiredSections) {
    const value = samples[section]
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Missing refactor sample section: ${section}`)
    }
    const listed = value.references ?? []
    if (!Array.isArray(listed)) throw new Error(`Refactor sample references must be an array: ${section}`)
    for (const item of listed) {
      const reference = assertSafeReference(item)
      const info = await stat(join(absoluteRoot, reference))
      if (!info.isFile()) throw new Error(`Refactor sample reference is not a file: ${reference}`)
    }
  }
  const roundtrip = samples.accountSwitchRoundtrip
  if (!roundtrip.accounts || typeof roundtrip.accounts !== 'object' || !Array.isArray(roundtrip.steps)) {
    throw new Error('Invalid account switch roundtrip sample')
  }
  return samples
}

export function replayAccountSwitchRoundtrip(sample) {
  const config = sample && typeof sample === 'object' && 'accountSwitchRoundtrip' in sample ? sample.accountSwitchRoundtrip : sample
  if (!config || typeof config !== 'object') throw new Error('Missing account switch roundtrip sample')
  const {accounts, steps} = config
  if (!accounts || typeof accounts !== 'object' || !Array.isArray(steps) || !steps.length) {
    throw new Error('Invalid account switch roundtrip sample')
  }
  const state = {
    accounts,
    stages: [],
    pending: new Map(),
    applied: [],
    blocked: [],
    blockedByKind: {write: 0, query: 0, rollback: 0},
    currentAccount: null,
    epoch: -1,
    stage: null
  }
  for (const step of steps) {
    if (!step || typeof step !== 'object' || typeof step.type !== 'string') {
      throw new Error('Invalid account switch step')
    }
    if (step.type !== 'switch' && !state.stage) {
      throw new Error('Account switch sample must begin with a switch step')
    }
    const handler = stepHandlers[step.type]
    if (!handler) throw new Error(`Unknown step type: ${step.type}`)
    handler(state, step)
  }
  if (state.pending.size) {
    throw new Error(`Unresolved pending sample events: ${[...state.pending.keys()].sort().join(', ')}`)
  }
  return {
    stages: state.stages,
    sequence: state.stages.map(item => item.account),
    applied: state.applied,
    blocked: state.blocked,
    staleWriteBackBlocks: {
      total: state.blocked.length,
      writes: state.blockedByKind.write,
      queries: state.blockedByKind.query,
      rollbacks: state.blockedByKind.rollback,
      ids: [...state.blocked]
    },
    pending: state.pending.size,
    final: {
      account: state.currentAccount,
      uid: state.currentAccount ? (accounts[state.currentAccount].uid ?? null) : null,
      epoch: state.epoch
    }
  }
}

function switchAccount(state, account, step) {
  if (!Object.hasOwn(state.accounts, account)) {
    throw new Error(`Unknown synthetic account in step ${step?.type ?? 'switch'}: ${account}`)
  }
  state.epoch++
  state.currentAccount = account
  const uid = state.accounts[account].uid ?? null
  state.stage = {
    id: `stage-${state.epoch}-${account}`,
    account,
    uid,
    epoch: state.epoch,
    applied: [],
    blocked: []
  }
  state.stages.push(state.stage)
}

function requireActiveAccount(state, account, message) {
  if (account !== undefined && account !== state.currentAccount) throw new Error(message)
}

function applyEvent(state, eventId) {
  state.stage.applied.push(eventId)
  state.applied.push(eventId)
}

function blockEvent(state, eventId, operation) {
  state.stage.blocked.push(eventId)
  state.blocked.push(eventId)
  state.blockedByKind[operation.kind] = (state.blockedByKind[operation.kind] ?? 0) + 1
}

function handleDirect(state, step) {
  requireActiveAccount(state, step.account, `Step ${step.id} targets inactive account ${step.account}`)
  if (typeof step.id !== 'string') throw new Error('Direct sample event requires an id')
  applyEvent(state, step.id)
}

function handleBegin(state, step) {
  if (typeof step.id !== 'string' || state.pending.has(step.id)) {
    throw new Error('Invalid or duplicate pending event id')
  }
  if (!(step.kind in state.blockedByKind)) throw new Error(`Unknown pending event kind: ${step.kind}`)
  requireActiveAccount(state, step.account, `Pending event ${step.id} targets inactive account ${step.account}`)
  state.pending.set(step.id, {
    kind: step.kind,
    operation: step.operation,
    account: state.currentAccount,
    epoch: state.epoch
  })
}

function handleComplete(state, step) {
  const operation = state.pending.get(step.id)
  if (!operation) throw new Error(`Completion without pending event: ${step.id}`)
  state.pending.delete(step.id)
  if (operation.epoch !== state.epoch || operation.account !== state.currentAccount) {
    blockEvent(state, step.id, operation)
  } else {
    applyEvent(state, step.id)
  }
}

const stepHandlers = {
  switch: (state, step) => switchAccount(state, step.to, step),
  write: handleDirect,
  query: handleDirect,
  begin: handleBegin,
  complete: handleComplete
}
