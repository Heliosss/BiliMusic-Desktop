import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const bundle = await build({
  stdin: {
    contents: `
      export * as domain from './src/domain/capabilitySelection.ts'
      export * as legacy from './src/features/plugins/capabilitySelection.ts'
    `,
    resolveDir: process.cwd(),
    loader: 'js'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  logLevel: 'silent'
})

const {domain, legacy} = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
})()

test('domain capability selection stays a pure rule module with no imports', async () => {
  const source = await readFile('src/domain/capabilitySelection.ts', 'utf8')
  const lines = source.split('\n').map(line => line.trimStart())
  assert.equal(
    lines.some(line => /^import\b/.test(line)),
    false
  )
  assert.equal(
    lines.some(line => line.startsWith('export') && line.includes(' from ')),
    false
  )
  assert.equal(source.includes('require('), false)
  assert.ok(Object.keys(domain).length > 0)
})

test('legacy capability selection path is a pure re-export facade over domain', async () => {
  const source = await readFile('src/features/plugins/capabilitySelection.ts', 'utf8')
  assert.equal(source.trim(), "export * from '../../domain/capabilitySelection'")
  assert.deepEqual(Object.keys(legacy).sort(), Object.keys(domain).sort())
  for (const name of Object.keys(domain)) assert.equal(legacy[name], domain[name], `${name} resolves to the domain export`)
})

test('domain selection preserves deterministic order, explicit no-fallback and guard semantics through the facade', async () => {
  const providers = [
    {provider: 'beta', id: 'b', contract: 'catalog.lyrics-search', version: 1, registrationId: 'beta#1'},
    {provider: 'alpha', id: 'a', contract: 'catalog.lyrics-search', version: 1, registrationId: 'alpha#1'}
  ]
  assert.deepEqual(
    legacy.sortCapabilityProviders(providers).map(item => item.provider),
    ['alpha', 'beta']
  )
  assert.deepEqual(legacy.selectCapabilityProvider([...providers].reverse(), {preference: {kind: 'plugin', provider: 'missing'}}), {status: 'unavailable', reason: 'not_found'})
  assert.deepEqual(legacy.selectCapabilityProvider(providers, {preference: {kind: 'plugin', provider: 'alpha', registrationId: 'alpha#2'}}), {status: 'unavailable', reason: 'stale_registration'})
  assert.deepEqual(legacy.selectCapabilityProvider(providers, {preference: {kind: 'default'}}), {status: 'builtin'})
  assert.equal(legacy.selectCapabilityProvider(providers, {preference: {kind: 'default'}, allowBuiltIn: false}).provider.provider, 'alpha')
  assert.equal(legacy.selectCapabilityProvider([], {preference: {kind: 'default'}, allowBuiltIn: false}).reason, 'not_found')
  assert.equal(legacy.assessCapabilityAccess({available: true, authorized: true, executionValid: false, revoked: true, cancelled: true}).execution, 'cancelled')
  assert.equal(legacy.assessCapabilityAccess({available: true, authorized: true, executionValid: true}).usable, true)

  let committed = false
  const blocked = await legacy.executeWithCapabilityGuard({
    checkBefore: () => domain.assessCapabilityAccess({available: false, authorized: true, executionValid: true}),
    checkAfter: () => domain.assessCapabilityAccess({available: true, authorized: true, executionValid: true}),
    run: async () => 'value',
    commit: () => {
      committed = true
    }
  })
  assert.equal(blocked.committed, false)
  assert.equal(committed, false)

  const result = await legacy.executeWithCapabilityGuard({
    checkBefore: () => domain.assessCapabilityAccess({available: true, authorized: true, executionValid: true}),
    checkAfter: () => domain.assessCapabilityAccess({available: true, authorized: true, executionValid: true, revoked: true}),
    run: async () => 'value',
    commit: () => {
      committed = true
    }
  })
  assert.equal(result.committed, false)
  assert.equal(committed, false)
})
