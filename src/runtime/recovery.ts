import {invoke, isTauri} from '@tauri-apps/api/core'

export type BootMode = 'normal' | 'large-screen' | 'background' | 'recovery'
export type DatabaseStatus = 'ok' | 'failed' | 'unknown'

export type BootFault = {
  module: string
  message: string
}

export type StartupBootStatus = {
  recoveryRequired: boolean
  databaseOk: boolean
  restartRequired: boolean
  databaseDeleted: boolean
  safeMode: boolean
  stage?: string | null
  code?: string | null
  detail?: string | null
  preservedDatabasePath?: string | null
  databaseStatus?: DatabaseStatus
  statusReadError?: string | null
}

export type StartupRetryResult = {
  recovered: boolean
  restartRequired: boolean
  status: StartupBootStatus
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
    restartRequired: false,
    databaseDeleted: false,
    safeMode: false,
    stage: null,
    code: null,
    detail: null,
    preservedDatabasePath: null,
    databaseStatus: 'ok',
    statusReadError: null
  }
}

function startupStatusUnavailable(detail: string): StartupBootStatus {
  return {
    recoveryRequired: true,
    databaseOk: false,
    restartRequired: false,
    databaseDeleted: false,
    safeMode: false,
    stage: 'boot-status',
    code: 'status_unavailable',
    detail,
    preservedDatabasePath: null,
    databaseStatus: 'unknown',
    statusReadError: detail
  }
}

function parseStartupBootStatus(raw: unknown): StartupBootStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.recoveryRequired !== 'boolean' || typeof record.databaseOk !== 'boolean') return null
  const optionalText = (value: unknown) => (typeof value === 'string' ? value : null)
  const optionalBoolean = (value: unknown) => (typeof value === 'boolean' ? value : false)
  return {
    recoveryRequired: record.recoveryRequired,
    databaseOk: record.databaseOk,
    restartRequired: optionalBoolean(record.restartRequired),
    databaseDeleted: optionalBoolean(record.databaseDeleted),
    safeMode: optionalBoolean(record.safeMode),
    stage: optionalText(record.stage),
    code: optionalText(record.code),
    detail: optionalText(record.detail),
    preservedDatabasePath: optionalText(record.preservedDatabasePath),
    databaseStatus: record.databaseOk ? 'ok' : 'failed',
    statusReadError: null
  }
}

export function resolveDatabaseStatus(status: StartupBootStatus): DatabaseStatus {
  if (status.statusReadError) return 'unknown'
  if (status.databaseStatus) return status.databaseStatus
  return status.databaseOk ? 'ok' : 'failed'
}

export function isRecoveredPendingRestart(status: StartupBootStatus): boolean {
  return resolveDatabaseStatus(status) === 'ok' && (status.restartRequired || status.recoveryRequired)
}

export function isRecoveryRequested(search: string): boolean {
  const params = new URLSearchParams(search)
  return params.get('recovery') === '1' || params.get('mode') === 'recovery'
}

export function resolveBootMode(options: {search: string; largeScreen?: boolean; auxiliaryWindow?: boolean; status?: StartupBootStatus | null}): BootMode {
  if (isRecoveryRequested(options.search) || options.status?.recoveryRequired || options.status?.restartRequired) return 'recovery'
  if (options.auxiliaryWindow) return 'background'
  if (options.largeScreen) return 'large-screen'
  return 'normal'
}

export async function fetchStartupBootStatus(callInvoke: typeof invoke = invoke, desktop: boolean = isTauri()): Promise<StartupBootStatus> {
  if (!desktop) return defaultStartupBootStatus()
  try {
    const raw = await callInvoke<unknown>('startup_boot_status')
    const parsed = parseStartupBootStatus(raw)
    if (!parsed) return startupStatusUnavailable('启动状态响应格式无效')
    return parsed
  } catch (cause) {
    return startupStatusUnavailable(cause instanceof Error ? cause.message : String(cause))
  }
}

export async function retryStartupDatabaseOpen(callInvoke: typeof invoke = invoke, desktop: boolean = isTauri()): Promise<StartupRetryResult | null> {
  if (!desktop) return null
  const raw = await callInvoke<unknown>('startup_retry_database_open')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('数据库重试响应格式无效')
  const record = raw as Record<string, unknown>
  const status = parseStartupBootStatus(record.status)
  if (typeof record.recovered !== 'boolean' || typeof record.restartRequired !== 'boolean' || !status) throw new Error('数据库重试响应格式无效')
  return {recovered: record.recovered, restartRequired: record.restartRequired, status}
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
  const databaseState = resolveDatabaseStatus(status)
  const readError = status.statusReadError ?? status.detail
  let databaseLine = '数据库状态：打开失败（原库已保留，未自动清理）'
  if (databaseState === 'ok') {
    databaseLine = '数据库状态：正常'
  } else if (databaseState === 'unknown') {
    databaseLine = '数据库状态：状态读取失败' + (readError ? '（' + readError + '）' : '')
  }
  const lines = ['BiliMusic 启动恢复摘要', databaseLine, `插件安全模式：${status.safeMode ? '已开启' : '未开启'}`]
  if (isRecoveredPendingRestart(status)) lines.push('启动状态：数据库已恢复，需完全退出后重新打开')
  if (status.stage || status.code) lines.push(`阶段 / 错误码：${status.stage ?? '-'} / ${status.code ?? '-'}`)
  if (status.preservedDatabasePath) lines.push(`已保留数据库路径：${status.preservedDatabasePath}`)
  if (status.detail && databaseState !== 'unknown') lines.push(`错误摘要：${status.detail}`)
  if (faults.length) {
    lines.push('隔离的启动异常：')
    for (const fault of faults) lines.push(`- ${fault.module}: ${fault.message}`)
  }
  return lines.join('\n')
}
