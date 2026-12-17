import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {readdir, readFile} from 'node:fs/promises'
import {dirname, join, relative, resolve} from 'node:path'
import ts from 'typescript'
import {buildRuntimeGraph} from '../scripts/architecture-baseline.mjs'
import {FORBIDDEN_DIRECTION_RULES, checkExternalStateWrites, checkForbiddenDirections, checkRuntimeCycles, validateArchitectureExceptions} from '../scripts/architecture-guards.mjs'

async function filesUnder(directory, extension) {
  const entries = await readdir(directory, {withFileTypes: true})
  const files = await Promise.all(
    entries.map(entry => {
      const path = join(directory, entry.name)
      if (entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'target', 'dist', 'build', 'tests'].includes(entry.name)) {
        return filesUnder(path, extension)
      }
      return entry.isFile() && entry.name !== 'tests.rs' && extension.test(entry.name) ? [path] : []
    })
  )
  return files.flat()
}

const runtimeGraph = buildRuntimeGraph(['src/main.tsx', 'src/large-screen/main.tsx'])
const architectureExceptions = JSON.parse(await readFile('tests/fixtures/architecture-exceptions.json', 'utf8'))

test('services never depend on features or app code at runtime', async () => {
  const {metafile} = await runtimeGraph
  for (const [file, input] of Object.entries(metafile.inputs)) {
    if (!file.startsWith('src/services/')) continue
    for (const dependency of input.imports) {
      if (dependency.external) continue
      assert.doesNotMatch(dependency.path, /^src\/(features|app)\//, `Move application logic out of services: ${file} -> ${dependency.path}`)
    }
  }
})

test('Rust repositories do not depend on the IPC interface', async () => {
  async function checkDirectory(directory) {
    for (const entry of await readdir(directory, {withFileTypes: true})) {
      const file = join(directory, entry.name)
      if (entry.isDirectory()) {
        await checkDirectory(file)
      } else if (file.endsWith('.rs')) {
        const source = await readFile(file, 'utf8')
        assert.doesNotMatch(source, /\binterface\s*::/, `Map repository errors at the IPC boundary: ${file}`)
      }
    }
  }
  await checkDirectory('src-tauri/src/infrastructure/repositories')
})

test('application runtime imports contain no cycles between feature modules', async () => {
  const {metafile} = await runtimeGraph
  const cycles = checkRuntimeCycles(metafile)
  assert.equal(cycles.length, 0, `Runtime import cycles:\n${cycles.map(cycle => cycle.path).join('\n')}`)
})

test('runtime imports respect forbidden dependency directions and only retain current exceptions', async () => {
  const {metafile} = await runtimeGraph
  const {violations, staleExceptions} = checkForbiddenDirections(metafile, architectureExceptions)
  assert.equal(violations.length, 0, `Forbidden runtime dependencies:\n${violations.map(violation => violation.message).join('\n')}`)
  assert.equal(staleExceptions.length, 0, `Stale direction exceptions:\n${staleExceptions.map(exception => exception.message).join('\n')}`)
})

test('lyrics modules only reference plugin internals through the exact lyric provider adapter edge', async () => {
  const {metafile} = await runtimeGraph
  const edges = []
  for (const [file, input] of Object.entries(metafile.inputs)) {
    if (!file.startsWith('src/features/lyrics/')) continue
    for (const dependency of input.imports) {
      if (dependency.external || !dependency.path.startsWith('src/features/plugins/')) continue
      edges.push(`${file} -> ${dependency.path}`)
    }
  }
  const rule = FORBIDDEN_DIRECTION_RULES.find(entry => entry.rule === 'lyrics-no-plugin-internals')
  assert.ok(rule)
  assert.deepEqual([...rule.allowedEdges], ['src/features/lyrics/TrackLyricsDialog.tsx -> src/features/plugins/lyricProviders.ts'])
  assert.equal(Object.isFrozen(rule.allowedEdges), true)
  assert.deepEqual(edges.sort(), [...rule.allowedEdges])
  assert.ok(edges.includes('src/features/lyrics/TrackLyricsDialog.tsx -> src/features/plugins/lyricProviders.ts'))
})

test('domain capability selection stays free of imports and upper-layer dependencies', async () => {
  const domainPath = 'src/domain/capabilitySelection.ts'
  const source = await readFile(domainPath, 'utf8')
  const sourceFile = ts.createSourceFile(domainPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const imports = []
  const visit = node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      imports.push(node.moduleSpecifier.getText(sourceFile))
    }
    if (ts.isImportEqualsDeclaration(node)) imports.push(node.moduleReference.getText(sourceFile))
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        imports.push(node.getText(sourceFile))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  assert.deepEqual(imports, [])
  assert.doesNotMatch(source, /\b(?:features|plugins|app|services|react|tauri)\b/i)
})

test('cross-module Zustand state writes stay within recorded exceptions', async () => {
  const {violations, staleExceptions} = await checkExternalStateWrites(process.cwd(), architectureExceptions)
  assert.equal(violations.length, 0, `Unapproved state writes:\n${violations.map(violation => violation.message).join('\n')}`)
  assert.equal(staleExceptions.length, 0, `Stale state write exceptions:\n${staleExceptions.map(exception => exception.message).join('\n')}`)
})

test('architecture exceptions follow issue 209 milestone and task ownership', () => {
  const violations = validateArchitectureExceptions(architectureExceptions)
  assert.deepEqual(violations, [], violations.map(violation => violation.message).join('\n'))
  const counts = {M1: 0, M2: 0, M3: 0, M4: 0, M5: 0}
  for (const exception of [...architectureExceptions.directionExceptions, ...architectureExceptions.stateWriteExceptions]) {
    counts[exception.targetMilestone] += 1
  }
  assert.deepEqual(counts, {M1: 0, M2: 0, M3: 0, M4: 0, M5: 0})
  assert.equal(architectureExceptions.directionExceptions.length, 0)
  assert.equal(architectureExceptions.stateWriteExceptions.length, 0)
  assert.equal(
    architectureExceptions.stateWriteExceptions.some(exception => exception.store === 'usePlayerStore'),
    false
  )
})

test('executable plugins use the public SDK without importing application modules', async () => {
  const roots = ['plugins', 'packages/plugin-sdk', 'packages/plugin-tools']
  const sources = (await Promise.all(roots.map(root => filesUnder(root, /\.(?:[cm]?js|[cm]?ts|tsx)$/)))).flat()
  const hostPrivate = /^(?:src|src-tauri|native|platforms)\//
  for (const file of sources) {
    if (/\.test\.[a-z]+$/.test(file)) continue
    const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true)
    function check(specifier) {
      if (!specifier || !ts.isStringLiteralLike(specifier)) return
      const name = specifier.text.replaceAll('\\', '/')
      const target = name.startsWith('.') || name.startsWith('/') ? relative(process.cwd(), resolve(dirname(file), name)) : name
      assert.doesNotMatch(target.replaceAll('\\', '/').replace(/^@\//, 'src/'), hostPrivate, `Private host module: ${file} -> ${name}`)
    }
    function visit(node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) check(node.moduleSpecifier)
      if (ts.isExternalModuleReference(node)) check(node.expression)
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) check(node.argument.literal)
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')) {
        check(node.arguments[0])
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  const entryPoints = sources.filter(file => file.startsWith('plugins/') || file.startsWith('packages/plugin-tools/examples/')).filter(file => /\.(?:[cm]?js|tsx?)$/.test(file) && !file.endsWith('.d.ts'))
  const {metafile} = await build({
    entryPoints,
    outdir: 'artifacts/architecture-checks/plugin-sources',
    bundle: true,
    write: false,
    metafile: true,
    platform: 'neutral',
    logLevel: 'silent',
    external: ['@bilimusic/plugin-sdk', '@bilimusic/plugin-sdk/view']
  })
  for (const file of Object.keys(metafile.inputs)) {
    assert.doesNotMatch(file.replaceAll('\\', '/'), hostPrivate, `Private host module: ${file}`)
  }
})

test('application hosts never special-case a published or example plugin ID', async () => {
  const manifests = (await Promise.all(['plugins', 'packages/plugin-tools/examples'].map(root => filesUnder(root, /^manifest\.json$/)))).flat()
  const ids = await Promise.all(manifests.map(async file => JSON.parse(await readFile(file, 'utf8')).id))
  const files = (await Promise.all(['src', 'src-tauri/src', 'native', 'platforms'].map(root => filesUnder(root, /\.(?:tsx?|[cm]?js|rs|swift|kt|ets)$/)))).flat()
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    for (const id of ids) {
      assert.ok(!source.includes(id), `Plug-in ID hard-coded in ${file}: ${id}`)
    }
  }
})

test('private cache reads cannot introduce unscoped literal query keys', async () => {
  const {default: ts} = await import('typescript'),
    {readdir, readFile} = await import('node:fs/promises')
  // Recommendations, anonymous hot-search charts and device-scoped playback and
  // plugin storage are independent of the active Bilibili profile.
  const publicKeys = new Set(['video-detail', 'video-danmaku', 'creator-profile', 'creator-search', 'collection-parts', 'search-suggestions', 'playback-cache', 'plugin-blob-overview', 'plugin-blob-location', 'storage-overview', 'recommendations', 'music-hot-search'])
  async function walk(dir) {
    for (const e of await readdir(dir, {withFileTypes: true})) {
      const file = `${dir}/${e.name}`
      if (e.isDirectory()) {
        await walk(file)
        continue
      }
      if (!/\.tsx?$/.test(file)) {
        continue
      }
      const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true)
      function visit(n) {
        if (ts.isPropertyAssignment(n) && n.name.getText(source) === 'queryKey' && ts.isArrayLiteralExpression(n.initializer)) {
          const first = n.initializer.elements[0]
          if (first && ts.isStringLiteral(first)) assert.ok(publicKeys.has(first.text), `${file}: private key ${first.text} must use accountQueryKey`)
        }
        ts.forEachChild(n, visit)
      }
      visit(source)
    }
  }
  await walk('src')
})
