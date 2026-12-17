// Invoke the active package manager and a standalone npm CLI without assuming
// that `npm_execpath` is a JavaScript entry point. Under pnpm it is the native
// pnpm executable, while external author projects still use npm explicitly.
import {execFileSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {basename, dirname, isAbsolute, join, resolve} from 'node:path'
import {parsePackEntry} from './check-npm-pack.mjs'

export function packageManager(env = process.env) {
  const execPath = env.npm_execpath
  if (!execPath) throw Error('Run through a package manager script (npm run / pnpm run)')
  const userAgent = env.npm_config_user_agent ?? ''
  const pnpmCliNames = ['pnpm', 'pnpm.exe', 'pnpm.js', 'pnpm.cjs', 'pnpm.cmd']
  const isPnpm = /(?:^|\s)pnpm\//.test(userAgent) || pnpmCliNames.includes(basename(execPath).toLowerCase())
  const command = /\.[cm]?js$/i.test(execPath) ? process.execPath : execPath
  return {name: isPnpm ? 'pnpm' : 'npm', command, prefixArgs: command === process.execPath ? [execPath] : []}
}

export function pnpmCli(env = process.env) {
  try {
    const manager = packageManager(env)
    if (manager.name === 'pnpm') return manager
  } catch {
    /* Start the configured pnpm from PATH when run directly with node. */
  }
  return {command: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', prefixArgs: [], shell: process.platform === 'win32'}
}

export function runPnpm(cwd, args, options = {}) {
  const pnpm = pnpmCli()
  return execFileSync(pnpm.command, [...pnpm.prefixArgs, ...args], {cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, shell: pnpm.shell, ...options})
}

export function npmCli(env = process.env) {
  const userAgent = env.npm_config_user_agent ?? ''
  if (env.npm_execpath && /\.[cm]?js$/i.test(env.npm_execpath) && /(?:^|\s)npm\//.test(userAgent)) return {command: process.execPath, prefixArgs: [env.npm_execpath]}
  const candidates = [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), join(dirname(process.execPath), '..', 'lib/node_modules/npm/bin/npm-cli.js')]
  const cli = candidates.find(existsSync)
  if (cli) return {command: process.execPath, prefixArgs: [cli]}
  return {command: process.platform === 'win32' ? 'npm.cmd' : 'npm', prefixArgs: [], shell: process.platform === 'win32'}
}

export function runNpm(cwd, args, options = {}) {
  const npm = npmCli()
  return execFileSync(npm.command, [...npm.prefixArgs, ...args], {cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, shell: npm.shell, ...options})
}

export function packWorkspacePackage(root, key, out) {
  const stdout = runPnpm(root, ['--filter', `@bilimusic/${key}`, 'pack', '--silent', '--json', '--skip-manifest-obfuscation', '--pack-destination', out])
  const entry = parsePackEntry(stdout)
  const path = isAbsolute(entry.filename) ? entry.filename : resolve(out, entry.filename)
  return {name: entry.name, version: entry.version, filename: entry.filename, path, files: entry.files.map(file => file.path)}
}
