import {ERROR_CODES, PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import {toWireCallContext, type PluginCallContext} from './callContext'

export type InvokeFn = <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T>
export type ExtensionDispatchFn = (plugin: string, kind: string, payload: Record<string, unknown>, callerRequest?: string, callContext?: PluginCallContext) => Promise<unknown>
export type ProviderDispatchFn = (plugin: string, kind: 'extension', payload: Record<string, unknown>, callContext?: PluginCallContext) => Promise<unknown>

type ErrorCode = (typeof ERROR_CODES)[number]

function isErrorCode(code: string): code is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(code)
}

function parseStructuredError(error: unknown): {code: string; message: string; field?: string; retryAtMs?: number} | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined
  const record = error as {code?: unknown; message?: unknown; retryAtMs?: unknown; field?: unknown}
  if (typeof record.code !== 'string') return undefined
  const message = typeof record.message === 'string' && record.message.length > 0 ? record.message : '插件操作失败'
  const field = typeof record.field === 'string' ? record.field : undefined
  const retryAtMs = typeof record.retryAtMs === 'number' && Number.isSafeInteger(record.retryAtMs) && record.retryAtMs >= 0 ? record.retryAtMs : undefined
  return {code: record.code, message, field, retryAtMs}
}

function normalizeHostError(error: unknown): Error {
  if (error instanceof Error) return error
  const parsed = parseStructuredError(error)
  if (!parsed) return new Error(typeof error === 'string' ? error : String(error))
  const details = {
    ...(parsed.field !== undefined && {field: parsed.field}),
    ...(parsed.retryAtMs !== undefined && {retryAtMs: parsed.retryAtMs})
  }
  if (isErrorCode(parsed.code)) return new PluginError(parsed.code, parsed.message, details)
  return Object.assign(new Error(parsed.message), {code: parsed.code, ...details})
}

export function createExtensionInvoker(invokeFn: InvokeFn): ExtensionDispatchFn {
  return (plugin, kind, payload, callerRequest, callContext) => {
    if (!callContext) return invokeFn('extension_dispatch', {pluginId: plugin, kind, payload, callerRequest})
    if (callContext.signal?.aborted) return Promise.reject(new PluginError('cancelled', '插件操作已取消'))
    const wire = toWireCallContext(callContext)
    if (wire.remainingMs <= 0) return Promise.reject(new PluginError('timeout', '扩展接口响应超时'))
    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        callContext.signal?.removeEventListener('abort', onAbort)
      }
      const finish = (callback: () => void) => {
        if (settled) return
        settled = true
        cleanup()
        callback()
      }
      const sendCancel = async () => {
        try {
          await invokeFn('extension_cancel', {requestId: wire.requestId})
        } catch {
          // The host may already be gone.
        }
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        void sendCancel()
        reject(new PluginError('cancelled', '插件操作已取消'))
      }
      callContext.signal?.addEventListener('abort', onAbort, {once: true})
      const run = async () => {
        try {
          const value = await invokeFn('extension_dispatch', {
            pluginId: plugin,
            kind,
            payload,
            callerRequest,
            callContext: wire,
            ...(wire.expectedInstance ? {expectedInstance: wire.expectedInstance} : {})
          })
          finish(() => resolve(value))
        } catch (error) {
          finish(() => reject(normalizeHostError(error)))
        }
      }
      void run()
    })
  }
}
