import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

export const root = fileURLToPath(new URL('../..', import.meta.url))

export function runCommand(command) {
  const result = spawnSync(command, {cwd: root, shell: true, stdio: 'inherit'})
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

export function runSteps(steps) {
  for (const step of steps) {
    if (Array.isArray(step)) runBin(step[0], step.slice(1))
    else runCommand(step)
  }
}
