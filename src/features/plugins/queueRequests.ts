import {failure, type Call, type PluginSession} from './context'

type ReplyHook = NonNullable<Call['afterComplete']>
type Position = {queueId: string; revision: string; current?: string}
type Admission = {position: Position; play: () => Promise<void>}

// Each RPC owns its reply, but concurrent calls for one selection share the
// admission. The first successful reply starts work exactly once.
export class PlaylistRequest {
  private readonly lifetime = new AbortController()
  private result?: Promise<Admission>
  private waiting = 0
  private started = false
  private queueId?: string

  constructor(
    readonly key: string,
    private readonly release: () => void
  ) {}

  matches(key: string, currentQueueId?: string) {
    return key === this.key && (!this.queueId || currentQueueId === this.queueId)
  }

  async join(signal: AbortSignal, afterComplete: ReplyHook, prepare: (signal: AbortSignal) => Promise<Admission>) {
    ++this.waiting
    let settled = false
    const finish = () => {
      if (settled) return false
      settled = true
      signal.removeEventListener('abort', cancel)
      --this.waiting
      return true
    }
    const cancel = () => {
      if (finish() && !this.started && !this.waiting) {
        this.lifetime.abort()
        this.release()
      }
    }
    signal.addEventListener('abort', cancel, {once: true})
    try {
      this.result ??= prepare(this.lifetime.signal)
      const admitted = await this.result
      if (signal.aborted) failure('cancelled', '播放请求已取消')
      this.queueId = admitted.position.queueId
      afterComplete(() => {
        if (!finish() || this.started) return
        this.started = true
        void admitted.play().finally(this.release)
      })
      return admitted.position
    } catch (error) {
      cancel()
      throw error
    }
  }
}

type PendingEdit = {queueId: string; handle: string; active: boolean; committed: Promise<string | undefined>}

// Register dependencies at admission, not when replies arrive. A dependent
// edit must observe its predecessor's actual commit, never a predicted number.
export class QueueEdits {
  private tail?: PendingEdit

  check(session: PluginSession, revision: unknown, queueId: string, token: string) {
    session.check()
    let supplied: string | null
    try {
      supplied = session.read<string | null>('queueRevision', revision)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'stale_context') failure('conflict', '队列已更新')
      throw error
    }
    const pending = this.tail?.queueId === queueId ? this.tail : undefined
    if (pending ? revision !== pending.handle : supplied !== token) failure('conflict', '队列已更新')
    return pending
  }

  enqueue(session: PluginSession, call: Call, queueId: string, base: string, pending: PendingEdit | undefined, apply: (expected: string) => Promise<string>) {
    const reservation = session.reserveQueueRevision()
    const release = () => {
      reservation.discard()
      item.active = false
      if (this.tail === item) this.tail = pending?.active ? pending : undefined
    }
    const acknowledged = new Promise<boolean>(resolve => {
      // The host can receive a retry before the dependency chain drains.
      const cancel = () => {
        release()
        resolve(false)
      }
      call.signal.addEventListener('abort', cancel, {once: true})
      call.afterComplete!(() => {
        call.signal.removeEventListener('abort', cancel)
        resolve(!call.signal.aborted)
      })
    })
    const committed = Promise.all([pending?.committed ?? base, acknowledged])
      .then(async ([expected, accepted]) => {
        if (!accepted || !expected) return undefined
        const actual = await apply(expected)
        reservation.commit(actual)
        return actual
      })
      // Release unbound handles on every failure, including failed predecessors.
      .catch(() => undefined)
      .finally(release)
    const item = {queueId, handle: reservation.handle, committed, active: true}
    this.tail = item
    return reservation.handle
  }
}
