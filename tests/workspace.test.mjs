import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {access, readdir, readFile, realpath} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const normalize = path => (process.platform === 'win32' ? path.toLowerCase() : path)

async function workspacePackages() {
  const entries = await readdir(join(root, 'packages'), {withFileTypes: true})
  const packages = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const directory = `packages/${entry.name}`
    const manifest = JSON.parse(await readFile(join(root, directory, 'package.json'), 'utf8'))
    packages.push({directory, manifest})
  }
  return packages.sort((left, right) => left.directory.localeCompare(right.directory))
}

function lockImporters(text) {
  const start = text.lastIndexOf('\nimporters:\n')
  const end = text.indexOf('\npackages:\n', start)
  assert.ok(start >= 0 && end > start, 'pnpm-lock.yaml must contain an importers section before packages')
  return new Set([...text.slice(start, end).matchAll(/^ {2}([^\s][^:]*):(?: \{\})?$/gm)].map(match => match[1]))
}

test('the repository uses pnpm workspaces with a pinned package manager and one lockfile', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.workspaces, undefined)
  assert.match(manifest.packageManager, /^pnpm@\d+\.\d+\.\d+$/)
  const workspace = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8')
  const workspaceLines = workspace.split(/\r?\n/)
  const packagesLine = workspaceLines.indexOf('packages:')
  assert.ok(packagesLine >= 0, 'pnpm-workspace.yaml must declare packages')
  assert.ok(
    workspaceLines.slice(packagesLine + 1).some(line => line === '  - packages/*'),
    'pnpm-workspace.yaml must include packages/*'
  )
  await assert.rejects(access(join(root, 'package-lock.json')), {code: 'ENOENT'})
  const lock = await readFile(join(root, 'pnpm-lock.yaml'), 'utf8')
  assert.match(lock, /^lockfileVersion:/m)
})

test('every workspace package is linked from the root install instead of the registry', async () => {
  const packages = await workspacePackages()
  assert.ok(packages.length >= 2)
  const importers = lockImporters(await readFile(join(root, 'pnpm-lock.yaml'), 'utf8'))
  for (const {directory, manifest} of packages) {
    assert.match(manifest.name, /^@bilimusic\//, `${directory} must use the @bilimusic scope`)
    assert.ok(importers.has(directory), `${directory} is missing from pnpm-lock.yaml`)
    assert.equal(normalize(await realpath(join(root, 'node_modules', manifest.name))), normalize(await realpath(join(root, directory))), `${manifest.name} must link to ${directory}`)
  }
})

test('internal packages resolve to the workspace copy', async () => {
  for (const {directory, manifest} of await workspacePackages()) {
    if (!manifest.main && !manifest.exports?.['.']) {
      const targets = Object.values(manifest.exports ?? {}).flatMap(value => (typeof value === 'string' ? [value] : Object.values(value)))
      assert.ok(targets.length > 0, `${manifest.name} must expose type entries`)
      for (const target of targets) {
        const file = resolve(root, directory, target)
        assert.ok(existsSync(file), `${manifest.name} export ${target} must exist`)
        assert.ok(normalize(file).startsWith(normalize(resolve(root, directory))), `${manifest.name} export ${target} must stay inside ${directory}`)
      }
      continue
    }
    const url = import.meta.resolve(manifest.name)
    assert.ok(url.startsWith('file:'), `${manifest.name} must resolve to a local file`)
    assert.ok(normalize(resolve(fileURLToPath(url))).startsWith(normalize(resolve(root, directory))), `${manifest.name} must resolve inside ${directory}, got ${url}`)
  }
})

test('internal dependency versions match the workspace manifests', async () => {
  const packages = await workspacePackages()
  const versions = new Map(packages.map(({manifest}) => [manifest.name, manifest.version]))
  for (const {directory, manifest} of packages) {
    for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
      if (!versions.has(name)) continue
      assert.equal(range, versions.get(name), `${directory} depends on ${name}@${range}, workspace has ${versions.get(name)}`)
    }
  }
})
