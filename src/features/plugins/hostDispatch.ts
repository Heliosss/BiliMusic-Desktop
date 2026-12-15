import {PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import {toWireCallContext, type PluginCallContext} from './callContext'

export type InvokeFn = <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T>
export type ExtensionDispatchFn = (plugin: string, kind: string, payload: Record<string, unknown>, callerRequest?: string, callContext?: PluginCallContext) => Promise<unknown>
export type ProviderDispatchFn = (plugin: string, kind: 'extension', payload: Record<string, unknown>, callContext?: PluginCallContext) => Promise<unknown>

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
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
          const value = await invokeFn('extension_dispatch', {pluginId: plugin, kind, payload, callerRequest, callContext: wire})
          finish(() => resolve(value))
        } catch (error) {
          finish(() => reject(toError(error)))
        }
      }
      void run()
    })
  }
}
