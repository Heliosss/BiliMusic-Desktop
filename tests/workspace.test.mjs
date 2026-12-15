import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {readdir, readFile} from 'node:fs/promises'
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

test('the root manifest declares the packages directory as an npm workspace', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.deepEqual(manifest.workspaces, ['packages/*'])
})

test('every workspace package is linked from the root install instead of the registry', async () => {
  const packages = await workspacePackages()
  assert.ok(packages.length >= 2)
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
  for (const {directory, manifest} of packages) {
    assert.match(manifest.name, /^@bilimusic\//, `${directory} must use the @bilimusic scope`)
    const linked = lock.packages[`node_modules/${manifest.name}`]
    assert.ok(linked, `${manifest.name} is missing from package-lock.json`)
    assert.equal(linked.link, true, `${manifest.name} must be linked, not downloaded`)
    assert.equal(linked.resolved, directory)
  }
})

test('internal packages resolve to the workspace copy', async () => {
  for (const {directory, manifest} of await workspacePackages()) {
    if (!manifest.main && !manifest.exports?.['.']) {
      const targets = Object.values(manifest.exports ?? {}).flatMap(value =>
        typeof value === 'string' ? [value] : Object.values(value)
      )
      assert.ok(targets.length > 0, `${manifest.name} must expose type entries`)
      for (const target of targets) {
        const file = resolve(root, directory, target)
        assert.ok(existsSync(file), `${manifest.name} export ${target} must exist`)
        assert.ok(
          normalize(file).startsWith(normalize(resolve(root, directory))),
          `${manifest.name} export ${target} must stay inside ${directory}`
        )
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
