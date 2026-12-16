import {invoke, isTauri} from '@tauri-apps/api/core'

export type BootMode = 'normal' | 'large-screen' | 'background' | 'recovery'

export type BootFault = {
  module: string
  message: string
}

export type StartupBootStatus = {
  recoveryRequired: boolean
  databaseOk: boolean
  databaseDeleted: boolean
  safeMode: boolean
  stage?: string | null
  code?: string | null
  detail?: string | null
  preservedDatabasePath?: string | null
}

const EXTENSION_THEME_KEY = 'bilimusic-extension-theme'
const EXTENSION_THEME_BOOT_KEY = 'bilimusic-extension-theme-boot'
const EXTENSION_THEME_TOKENS = [
  '--base',
  '--panel',
  '--panel-raised',
  '--line',
  '--ink',
  '--muted',
  '--cyan',
  '--extension-theme-accent-text',
  '--extension-theme-selection',
  '--extension-theme-focus',
  '--extension-theme-danger',
  '--extension-theme-warning',
  '--extension-theme-success',
  '--extension-theme-app-shade',
  '--extension-theme-player-shade',
  '--extension-theme-lyrics-shade',
  '--extension-theme-app-backdrop',
  '--extension-theme-app-color'
] as const

export function defaultStartupBootStatus(): StartupBootStatus {
  return {
    recoveryRequired: false,
    databaseOk: true,
    databaseDeleted: false,
    safeMode: false,
    stage: null,
    code: null,
    detail: null,
    preservedDatabasePath: null
  }
}

export function isRecoveryRequested(search: string): boolean {
  const params = new URLSearchParams(search)
  return params.get('recovery') === '1' || params.get('mode') === 'recovery'
}

export function resolveBootMode(options: {search: string; largeScreen?: boolean; auxiliaryWindow?: boolean; status?: StartupBootStatus | null}): BootMode {
  if (isRecoveryRequested(options.search) || options.status?.recoveryRequired) return 'recovery'
  if (options.auxiliaryWindow) return 'background'
  if (options.largeScreen) return 'large-screen'
  return 'normal'
}

export async function fetchStartupBootStatus(callInvoke: typeof invoke = invoke, desktop: boolean = isTauri()): Promise<StartupBootStatus> {
  if (!desktop) return defaultStartupBootStatus()
  try {
    return await callInvoke<StartupBootStatus>('startup_boot_status')
  } catch (cause) {
    return {
      recoveryRequired: false,
      databaseOk: true,
      databaseDeleted: false,
      safeMode: false,
      stage: 'boot-status',
      code: 'status_unavailable',
      detail: cause instanceof Error ? cause.message : String(cause),
      preservedDatabasePath: null
    }
  }
}

export function resetExtensionThemeStorage(storage: Pick<Storage, 'removeItem' | 'setItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined, root: HTMLElement | undefined = typeof document !== 'undefined' ? document.documentElement : undefined) {
  try {
    storage?.setItem(EXTENSION_THEME_KEY, 'default')
    storage?.removeItem(EXTENSION_THEME_BOOT_KEY)
  } catch {
    // Storage may be blocked in restricted environments; continue cleaning DOM state.
  }
  if (!root) return
  delete root.dataset.extensionTheme
  for (const token of EXTENSION_THEME_TOKENS) root.style.removeProperty(token)
}

export async function enablePluginSafeMode(callInvoke: typeof invoke = invoke, desktop: boolean = isTauri()): Promise<boolean> {
  if (!desktop) return false
  await callInvoke('extension_set_safe_mode', {enabled: true})
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('bilimusic-plugin-safe-mode-changed'))
  return true
}

export function buildRecoverySummary(status: StartupBootStatus, faults: readonly BootFault[] = []): string {
  const lines = ['BiliMusic 启动恢复摘要', `数据库状态：${status.databaseOk ? '正常' : '打开失败（原库已保留，未自动清理）'}`, `插件安全模式：${status.safeMode ? '已开启' : '未开启'}`]
  if (status.stage || status.code) lines.push(`阶段 / 错误码：${status.stage ?? '-'} / ${status.code ?? '-'}`)
  if (status.preservedDatabasePath) lines.push(`已保留数据库路径：${status.preservedDatabasePath}`)
  if (status.detail) lines.push(`错误摘要：${status.detail}`)
  if (faults.length) {
    lines.push('隔离的启动异常：')
    for (const fault of faults) lines.push(`- ${fault.module}: ${fault.message}`)
  }
  return lines.join('\n')
}
