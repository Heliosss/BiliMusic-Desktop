import assert from 'node:assert/strict'
import {access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename, dirname, join} from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import ts from 'typescript'

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'))

test('package manifest is a private workspace with type-only globals entry points', () => {
  assert.equal(manifest.name, '@bilimusic/plugin-platform')
  assert.equal(manifest.version, '0.1.0')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.private, true)
  assert.deepEqual(manifest.exports, {
    './globals': {types: './globals.d.mts'},
    './logic': {types: './logic.d.mts'},
    './standard': {types: './standard.d.mts'}
  })
  assert.deepEqual(manifest.files, ['globals.d.mts', 'logic.d.mts', 'standard.d.mts', 'README.md', 'LICENSE'])
  assert.equal(manifest.exports['./platform'], undefined)
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies']) {
    assert.equal(manifest[field], undefined, `${field} must stay empty`)
  }
  assert.equal(manifest.scripts.test, 'node --test test/*.test.mjs')
})

test('published files are declarations and docs only, with no SDK dependency or runtime code', async () => {
  for (const file of manifest.files) await access(join(packageDir, file))
  for (const file of ['globals.d.mts', 'logic.d.mts', 'standard.d.mts']) {
    const content = await readFile(join(packageDir, file), 'utf8')
    assert.doesNotMatch(content, /@bilimusic\/plugin-sdk/, `${file} must not reference plugin-sdk`)
    const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
    for (const statement of sourceFile.statements) {
      if (ts.isModuleDeclaration(statement)) continue
      if (ts.isExportDeclaration(statement)) {
        const clause = statement.exportClause
        if (clause && ts.isNamedExports(clause) && clause.elements.length === 0) continue
      }
      assert.fail(`${file} contains a runtime statement: ${statement.getText(sourceFile)}`)
    }
  }
  assert.ok(!manifest.files.includes('platform.js'))
  assert.ok(!manifest.files.some(file => file.startsWith('fixtures/')))
})

async function createTempWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'plugin-platform-types-'))
  const packageRoot = join(root, 'node_modules', '@bilimusic', 'plugin-platform')
  await mkdir(packageRoot, {recursive: true})
  await writeFile(join(root, 'package.json'), JSON.stringify({private: true, type: 'module'}) + '\n')
  for (const file of ['package.json', 'globals.d.mts', 'logic.d.mts', 'standard.d.mts']) {
    await copyFile(join(packageDir, file), join(packageRoot, file))
  }
  return root
}

function typecheck(root, fileName, lib) {
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: false,
    types: [],
    lib
  }
  const program = ts.createProgram([join(root, fileName)], options)
  return ts.getPreEmitDiagnostics(program).map(diagnostic => ({
    code: diagnostic.code,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
    file: diagnostic.file ? basename(diagnostic.file.fileName) : undefined
  }))
}

test('TypeScript declarations resolve per sandbox entry without polluting browser views', async () => {
  const root = await createTempWorkspace()
  try {
    const files = {
      'logic.mts': `import type {} from '@bilimusic/plugin-platform/logic'
import type {} from '@bilimusic/plugin-platform/globals'

const encoder = new TextEncoder()
const bytes: Uint8Array = encoder.encode('a')
const into: {read: number; written: number} = encoder.encodeInto('a', bytes)
const controller = new AbortController()
const signal: AbortSignal = controller.signal
signal.addEventListener('abort', event => {
  const type: 'abort' = event.type
  const target: AbortSignal = event.target
  void type
  void target
}, {once: true})
signal.removeEventListener('abort', () => {})
controller.abort('reason')
const reason: unknown = signal.reason
const aborted: boolean = signal.aborted
signal.throwIfAborted()
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})
const fatal: boolean = decoder.fatal
const ignoreBOM: boolean = decoder.ignoreBOM
const encoding: 'utf-8' = decoder.encoding
const text: string = decoder.decode(bytes, {stream: false})
const emptyText: string = new TextDecoder().decode()
const fromBuffer: string = decoder.decode(new ArrayBuffer(0))
queueMicrotask(() => {})
const timerId: number = setTimeout((value: string, count: number) => {
  void value
  void count
}, 10, 'value', 1)
clearTimeout(timerId)
const checkRejectedStreaming = () => {
  // @ts-expect-error streaming decode is intentionally unavailable
  decoder.decode(bytes, {stream: true})
}
const checkInternalAbortHelper = () => {
  // @ts-expect-error AbortSignal.abort is an internal host helper, not a public declaration
  AbortSignal.abort(signal, 'reason')
}
void into
void reason
void aborted
void fatal
void ignoreBOM
void encoding
void text
void emptyText
void fromBuffer
void checkRejectedStreaming
void checkInternalAbortHelper
`,
      'standard.mts': `import type {} from '@bilimusic/plugin-platform/standard'
import type {} from '@bilimusic/plugin-platform/globals'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const text: string = decoder.decode(encoder.encode('ok'))
const controller = new AbortController()
controller.signal.throwIfAborted()
queueMicrotask(() => {})
const codecInto: CodecEncodeInto = {read: 1, written: 2}
const codecOptions: Partial<CodecTextDecodeOptions> = {fatal: true, ignoreBOM: false, stream: false}
const codecError: CodecError = 'unsupported_label'
const codecKind: CodecErrorKind = 'base64_invalid_length'
const base64Error: CodecBase64Error = 'invalid_padding'
void text
void codecInto
void codecOptions
void codecError
void codecKind
void base64Error
`,
      'triple-slash-logic.mts': `/// <reference types="@bilimusic/plugin-platform/logic" />
const encoder = new TextEncoder()
const encoded: Uint8Array = encoder.encode('a')
const timerId: number = setTimeout(() => {}, 1)
clearTimeout(timerId)
void encoded
`,
      'triple-slash-globals.mts': `/// <reference types="@bilimusic/plugin-platform/globals" />
const encoder = new TextEncoder()
const encoded: Uint8Array = encoder.encode('a')
void encoded
`,
      'standard-timers-probe.mts': `import type {} from '@bilimusic/plugin-platform/standard'
setTimeout(() => {}, 1)
`,
      'globals-timers-probe.mts': `import type {} from '@bilimusic/plugin-platform/globals'
setTimeout(() => {}, 1)
`,
      'no-import-probe.mts': `queueMicrotask(() => {})
`,
      'view.mts': `const element = document.createElement('div')
const timerId: number = window.setTimeout(() => {}, 1)
window.clearTimeout(timerId)
void fetch
void element
`
    }
    for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content)
    const esLib = ['lib.es2023.d.ts']
    const domLib = ['lib.es2023.d.ts', 'lib.dom.d.ts']

    for (const name of ['logic.mts', 'standard.mts', 'triple-slash-logic.mts', 'triple-slash-globals.mts']) {
      assert.deepEqual(typecheck(root, name, esLib), [], `${name} should typecheck without DOM`)
    }
    assert.deepEqual(typecheck(root, 'view.mts', domLib), [], 'custom WebView uses browser DOM globals without importing package types')

    for (const name of ['standard-timers-probe.mts', 'globals-timers-probe.mts']) {
      const diagnostics = typecheck(root, name, esLib)
      assert.ok(
        diagnostics.some(diagnostic => diagnostic.code === 2304 && diagnostic.message.includes('setTimeout')),
        `${name} must not expose timers: ${JSON.stringify(diagnostics)}`
      )
    }
    const noImportDiagnostics = typecheck(root, 'no-import-probe.mts', esLib)
    assert.ok(
      noImportDiagnostics.some(diagnostic => diagnostic.code === 2304 && diagnostic.message.includes('queueMicrotask')),
      `globals must not load without an explicit entry import: ${JSON.stringify(noImportDiagnostics)}`
    )
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})
