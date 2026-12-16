import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

export const root = fileURLToPath(new URL('../..', import.meta.url))

/** Arguments after the task name, forwarded to the task's final command. */
export function forwardedArgs(from = 3) {
  return process.argv.slice(from)
}

function quoteArgument(value) {
  if (/^[A-Za-z0-9_./:@=+,~-]+$/.test(value)) return value
  if (process.platform === 'win32') {
    let escaped = value.replaceAll('"', '\\"')
    if (escaped.endsWith('\\')) escaped += '\\'
    return `"${escaped}"`
  }
  const escaped = value.replaceAll("'", "'\\''")
  return `'${escaped}'`
}

export function appendArgs(command, args) {
  if (args.length === 0) return command
  const forwarded = args.map(quoteArgument).join(' ')
  return `${command} ${forwarded}`
}

export function runCommand(command, args = []) {
  const result = spawnSync(appendArgs(command, args), {cwd: root, shell: true, stdio: 'inherit'})
  if (result.status !== 0) process.exit(result.status ?? 1)
}

export function runBin(name, args = []) {
  const executable = process.platform === 'win32' ? `${name}.cmd` : name
  const result = spawnSync(join(root, 'node_modules', '.bin', executable), args, {
    cwd: root,
    shell: process.platform === 'win32',
    stdio: 'inherit'
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

export function runSteps(steps, args = []) {
  steps.forEach((step, index) => {
    // Trailing CLI arguments only apply to the command the task actually runs,
    // never to prerequisite build steps.
    const stepArgs = index === steps.length - 1 ? args : []
    if (Array.isArray(step)) runBin(step[0], [...step.slice(1), ...stepArgs])
    else runCommand(step, stepArgs)
  })
}
