import type {NativeAudioState} from './contracts'

function actionSignature(state: NativeAudioState) {
  return [state.action ?? '', state.engineInstanceId ?? '', state.sessionId ?? '', state.sourceRevision ?? state.revision ?? '', state.sequence ?? '', state.id ?? '', state.track?.id ?? ''].join('\u0000')
}

function isUnstampedAction(state: NativeAudioState) {
  return Boolean(state.action) && state.revision === undefined && state.sourceRevision === undefined && state.sequence === undefined
}

/** Sequence numbers belong to a driver instance, never to the whole app lifetime. */
export function createSnapshotOrder() {
  let latest: NativeAudioState | undefined
  let command: NativeAudioState | undefined
  let lastActionSignature: string | undefined
  const retired = new Set<string>()
  function retirePreviousEngine(next: NativeAudioState) {
    if (!latest?.engineInstanceId || next.engineInstanceId === latest.engineInstanceId) return
    retired.add(latest.engineInstanceId)
    latest = undefined
    lastActionSignature = undefined
  }
  function acceptUnstampedAction(signature: string | undefined) {
    if (latest?.engineInstanceId) return false
    lastActionSignature = signature
    return true
  }
  function acceptCommand(next: NativeAudioState, revision: number) {
    if (next.sequence === undefined) return true
    if (command && command.engineInstanceId === next.engineInstanceId) {
      const last = command.sourceRevision ?? command.revision ?? 0
      if (revision < last || (revision === last && next.sequence <= (command.sequence ?? 0))) return false
    }
    command = next
    return true
  }
  return {
    get latest() {
      return latest
    },
    retireIfCurrent(observed: NativeAudioState | undefined) {
      if (latest !== observed) return false
      if (latest?.engineInstanceId) retired.add(latest.engineInstanceId)
      latest = undefined
      command = undefined
      lastActionSignature = undefined
      return true
    },
    accept(next: NativeAudioState) {
      if (latest?.engineInstanceId && !next.engineInstanceId) return false
      if (next.engineInstanceId && retired.has(next.engineInstanceId)) return false
      retirePreviousEngine(next)
      const signature = next.action ? actionSignature(next) : undefined
      if (signature !== undefined && signature === lastActionSignature) return false
      if (isUnstampedAction(next)) return acceptUnstampedAction(signature)
      const revision = next.sourceRevision ?? next.revision ?? 0
      const previous = latest?.sourceRevision ?? latest?.revision ?? 0
      if (latest && (revision < previous || (revision === previous && next.sequence !== undefined && next.sequence < (latest.sequence ?? 0)))) return false
      // Older players emit commands without clock fields. They must not replace
      // the authoritative sample or reset its media clock.
      if (next.action) {
        if (!acceptCommand(next, revision)) return false
        lastActionSignature = signature
        return true
      }
      latest = next
      lastActionSignature = undefined
      return true
    }
  }
}
