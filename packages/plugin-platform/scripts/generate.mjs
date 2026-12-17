import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, dirname, join, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createContext, runInContext} from 'node:vm'
import ts from 'typescript'

const scriptDir = dirname(fileURLToPath(import.meta.url))
export const packageDir = resolve(scriptDir, '..')
const rootDir = resolve(packageDir, '../..')
export const platformSourcePath = join(packageDir, 'src/platform.ts')
export const timersSourcePath = join(packageDir, 'src/timers.ts')
export const rustGlobalsPath = join(packageDir, 'src/generated/rust-globals.ts')
export const bootstrapPath = join(rootDir, 'src-tauri/src/plugin_runtime/bootstrap.mjs')
export const outputPaths = {
  platform: join(packageDir, 'platform.js'),
  globals: join(packageDir, 'globals.d.mts'),
  logic: join(packageDir, 'logic.d.mts'),
  standard: join(packageDir, 'standard.d.mts')
}

function formatDiagnostics(diagnostics) {
  return ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: fileName => fileName,
    getCurrentDirectory: () => process.cwd(),
    getNewLine: () => '\n'
  })
}

function compileTypeScript(sourcePath, {declarationOnly}) {
  const outDir = mkdtempSync(join(tmpdir(), 'plugin-platform-tsc-'))
  try {
    const options = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
      lib: ['lib.es2023.d.ts'],
      types: [],
      strict: true,
      alwaysStrict: false,
      declaration: true,
      emitDeclarationOnly: declarationOnly,
      outDir,
      rootDir: dirname(sourcePath),
      newLine: ts.NewLineKind.LineFeed,
      removeComments: false,
      stripInternal: true,
      noEmitOnError: true
    }
    const program = ts.createProgram([sourcePath], options)
    const result = program.emit()
    const diagnostics = [...ts.getPreEmitDiagnostics(program), ...result.diagnostics]
    if (diagnostics.length > 0) throw new Error(formatDiagnostics(diagnostics))
    const base = basename(sourcePath).replace(/\.[cm]?ts$/, '')
    return {
      js: declarationOnly ? null : readFileSync(join(outDir, `${base}.js`), 'utf8'),
      dts: readFileSync(join(outDir, `${base}.d.ts`), 'utf8')
    }
  } finally {
    rmSync(outDir, {recursive: true, force: true})
  }
}

function hasModifier(node, kind) {
  return Boolean(node.modifiers?.some(modifier => modifier.kind === kind))
}

const oxfmtBin = join(rootDir, 'node_modules', 'oxfmt', 'bin', 'oxfmt')

function formatGeneratedOutput(path, content) {
  if (!existsSync(oxfmtBin)) {
    throw new Error(`Missing oxfmt at ${relative(rootDir, oxfmtBin)}; run pnpm install before generating @bilimusic/plugin-platform`)
  }
  const result = spawnSync(process.execPath, [oxfmtBin, `--stdin-filepath=${path}`], {
    cwd: rootDir,
    input: content,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  })
  if (result.status !== 0) {
    throw new Error(`oxfmt failed for ${relative(rootDir, path)}: ${result.stderr || result.stdout}`)
  }
  return result.stdout
}

function indentLines(text, prefix) {
  return text
    .split('\n')
    .map(line => (line.length > 0 ? prefix + line : line))
    .join('\n')
}

export function collectJsDocComments(text) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text)
  const comments = []
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token !== ts.SyntaxKind.MultiLineCommentTrivia) continue
    const comment = scanner.getTokenText()
    if (comment.startsWith('/**')) comments.push(comment)
  }
  return comments
}

function normalizeJsDocComment(comment) {
  return comment
    .replace(/^\/\*\*/, '')
    .replace(/\*\/$/, '')
    .replace(/^[ \t]*\*?[ \t]?/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function hasJsDocComment(sourceFile, node) {
  return (ts.getLeadingCommentRanges(sourceFile.text, node.getFullStart()) ?? []).some(range => sourceFile.text.startsWith('/**', range.pos))
}

function requireJsDoc(filePath, sourceFile, node, description) {
  if (!hasJsDocComment(sourceFile, node)) throw new Error(`${filePath}: generated public ${description} must preserve its source JSDoc comment`)
}

function isGlobalAugmentation(statement) {
  return ts.isModuleDeclaration(statement) && ts.isIdentifier(statement.name) && statement.name.text === 'global'
}

function globalAugmentationStatements(sourceFile) {
  const statements = []
  for (const statement of sourceFile.statements) {
    if (!isGlobalAugmentation(statement) || !statement.body || !ts.isModuleBlock(statement.body)) continue
    statements.push(...statement.body.statements)
  }
  return statements
}

function isPublicClassMember(member) {
  if (member.name && ts.isPrivateIdentifier(member.name)) return false
  if (ts.isConstructorDeclaration(member)) return member.parameters.length > 0
  return ts.isPropertyDeclaration(member) || ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)
}

function validateClassDocumentation(filePath, sourceFile, declaration) {
  const className = declaration.name?.text ?? '<anonymous>'
  requireJsDoc(filePath, sourceFile, declaration, `class ${className}`)
  for (const member of declaration.members) {
    if (!isPublicClassMember(member)) continue
    const memberName = member.name ? member.name.getText(sourceFile) : 'constructor'
    requireJsDoc(filePath, sourceFile, member, `class member ${className}.${memberName}`)
  }
}

function validatePublicDeclaration(filePath, sourceFile, declaration) {
  if (ts.isClassDeclaration(declaration)) {
    validateClassDocumentation(filePath, sourceFile, declaration)
  } else if (ts.isFunctionDeclaration(declaration)) {
    requireJsDoc(filePath, sourceFile, declaration, `function ${declaration.name?.text ?? '<anonymous>'}`)
  } else if (ts.isInterfaceDeclaration(declaration)) {
    requireJsDoc(filePath, sourceFile, declaration, `interface ${declaration.name.text}`)
  } else if (ts.isTypeAliasDeclaration(declaration)) {
    requireJsDoc(filePath, sourceFile, declaration, `type ${declaration.name.text}`)
  }
}

function validateSourceDocumentation(sources, outputDocs) {
  for (const source of sources) {
    for (const comment of collectJsDocComments(source.text)) {
      if (/@internal\b/.test(comment)) continue
      const normalized = normalizeJsDocComment(comment)
      if (normalized && !outputDocs.has(normalized)) {
        throw new Error(`${source.label}: source JSDoc comment is missing from generated declarations:\n${comment}`)
      }
    }
  }
}

export function validateGeneratedDocumentation({sources, outputs}) {
  const outputDocs = new Set()
  for (const [filePath, text] of Object.entries(outputs)) {
    if (!/\.d\.[cm]?ts$/.test(filePath)) continue
    for (const comment of collectJsDocComments(text)) outputDocs.add(normalizeJsDocComment(comment))
    const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    for (const declaration of globalAugmentationStatements(sourceFile)) validatePublicDeclaration(filePath, sourceFile, declaration)
  }
  validateSourceDocumentation(sources, outputDocs)
}

function declarationText(sourceFile, statement, {stripExport}) {
  const source = sourceFile.text
  const comments = []
  for (const range of ts.getLeadingCommentRanges(source, statement.getFullStart()) ?? []) {
    if (!source.startsWith('/**', range.pos)) continue
    comments.push(source.slice(range.pos, range.end).trimEnd())
  }
  const start = statement.getStart(sourceFile)
  const body = source.slice(start, statement.getEnd())
  const removals = []
  for (const modifier of statement.modifiers ?? []) {
    const removable = modifier.kind === ts.SyntaxKind.DeclareKeyword || (stripExport && modifier.kind === ts.SyntaxKind.ExportKeyword)
    if (removable) removals.push([modifier.getStart(sourceFile) - start, modifier.getEnd() - start])
  }
  removals.sort((left, right) => right[0] - left[0])
  let text = body
  for (const [removeStart, removeEnd] of removals) text = text.slice(0, removeStart) + text.slice(removeEnd)
  text = text.replace(/^\t+/gm, tabs => '  '.repeat(tabs.length))
  text = text.replace(/^[ \t]+/, '')
  return [...comments, text].join('\n')
}

export function collectGeneratedDeclarations(dtsText, label) {
  const sourceFile = ts.createSourceFile(`${label}.d.ts`, dtsText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const declarations = []
  for (const statement of sourceFile.statements) {
    if (ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) {
      const name = statement.name?.text
      if (!name) throw new Error(`${label}: generated declaration is missing a name`)
      declarations.push({
        name,
        kind: ts.isClassDeclaration(statement) ? 'class' : 'function',
        text: declarationText(sourceFile, statement, {stripExport: false})
      })
    } else if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      throw new Error(`${label}: top-level type helper '${statement.name.text}' leaked into generated declarations; inline it or make it a global binding`)
    } else {
      throw new Error(`${label}: unexpected generated statement '${statement.getText(sourceFile).slice(0, 80)}'`)
    }
  }
  return declarations
}

export function collectRustTypeDeclarations(text) {
  const sourceFile = ts.createSourceFile('rust-globals.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const declarations = []
  for (const statement of sourceFile.statements) {
    if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) throw new Error(`rust-globals.ts: ${statement.name.text} must be exported`)
      if (hasModifier(statement, ts.SyntaxKind.DeclareKeyword)) throw new Error(`rust-globals.ts: ${statement.name.text} must be a normal type declaration`)
      declarations.push({
        name: statement.name.text,
        kind: 'type',
        text: declarationText(sourceFile, statement, {stripExport: true})
      })
    } else if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement) || ts.isExportAssignment(statement)) {
      throw new Error(`rust-globals.ts must be self-contained type declarations without import/export statements: ${statement.getText(sourceFile).slice(0, 80)}`)
    } else {
      throw new Error(`rust-globals.ts must contain only exported type declarations (no runtime values): ${statement.getText(sourceFile).slice(0, 80)}`)
    }
  }
  if (declarations.length === 0) throw new Error('rust-globals.ts has no exported type declarations')
  const names = new Set()
  for (const declaration of declarations) {
    if (names.has(declaration.name)) throw new Error(`rust-globals.ts declares '${declaration.name}' more than once`)
    names.add(declaration.name)
  }
  return declarations
}

export function discoverRuntimeGlobals(runtimeJs) {
  const baseline = createContext({})
  const before = new Set(Object.getOwnPropertyNames(runInContext('globalThis', baseline)))
  const context = createContext({})
  runInContext(runtimeJs, context)
  return Object.getOwnPropertyNames(runInContext('globalThis', context))
    .filter(name => !before.has(name))
    .sort()
}

function isObjectMethodCall(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false
  const receiver = node.expression.expression
  return ts.isIdentifier(receiver) && receiver.text === 'Object'
}

export function discoverBootstrapGlobals(sourceText) {
  const sourceFile = ts.createSourceFile('bootstrap.mjs', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const names = new Set()
  const isGlobalThis = node => ts.isIdentifier(node) && node.text === 'globalThis'
  const collectObjectLiteral = node => {
    if (!ts.isObjectLiteralExpression(node)) return
    for (const property of node.properties) {
      const propertyName = property.name
      if (!propertyName) continue
      if (ts.isIdentifier(propertyName) || ts.isStringLiteral(propertyName)) names.add(propertyName.text)
    }
  }
  const collectCall = node => {
    if (!isObjectMethodCall(node)) return
    const method = node.expression.name.text
    const target = node.arguments[0]
    if (!target || !isGlobalThis(target)) return
    if (method === 'defineProperties' || method === 'assign') {
      for (const argument of node.arguments.slice(1)) collectObjectLiteral(argument)
    } else if (method === 'defineProperty') {
      const key = node.arguments[1]
      if (key && ts.isStringLiteral(key)) names.add(key.text)
    }
  }
  const visit = node => {
    collectCall(node)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && isGlobalThis(node.left.expression)) {
      names.add(node.left.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return [...names].sort()
}

function assertSameNames(label, actual, expected) {
  const difference = [...new Set([...actual, ...expected])].filter(name => !actual.includes(name) || !expected.includes(name)).sort()
  if (difference.length > 0) throw new Error(`${label} mismatch: ${difference.join(', ')}`)
}

function entryHeader(entry, description) {
  return [
    '// @generated by packages/plugin-platform/scripts/generate.mjs; do not edit.',
    `// Entry: @bilimusic/plugin-platform/${entry} - ${description}`,
    `// Import on demand: import type {} from '@bilimusic/plugin-platform/${entry}'`,
    `// or add: /// <reference types="@bilimusic/plugin-platform/${entry}" />`,
    '// Custom WebView pages use DOM globals and must not include this entry.'
  ].join('\n')
}

function renderGlobalsEntry(declarations) {
  const body = declarations.map(declaration => indentLines(declaration.text, '  ')).join('\n\n')
  return `${entryHeader('globals', 'shared logic/standard sandbox globals plus Rust/Specta generated API types')}\n\ndeclare global {\n${body}\n}\n\nexport {}\n`
}

function renderReferencedEntry(entry, description, declarations) {
  const reference = '/// <reference path="./globals.d.mts" />\n'
  if (declarations.length === 0) return `${entryHeader(entry, description)}\n\n${reference}\nexport {}\n`
  const body = declarations.map(declaration => indentLines(declaration.text, '  ')).join('\n\n')
  return `${entryHeader(entry, description)}\n\n${reference}\ndeclare global {\n${body}\n}\n\nexport {}\n`
}

function assertNoDuplicateDeclarations(declarationGroups) {
  const seenNames = new Map()
  for (const declaration of declarationGroups.flat()) {
    if (seenNames.has(declaration.name)) {
      throw new Error(`Duplicate declaration '${declaration.name}' in ${seenNames.get(declaration.name)} and ${declaration.kind}`)
    }
    seenNames.set(declaration.name, declaration.kind)
  }
}

function validateDeclarations({platformDeclarations, timerDeclarations, rustDeclarations, runtimeGlobals, bootstrapGlobals}) {
  assertSameNames('platform.ts declarations vs runtime globals', platformDeclarations.map(item => item.name).sort(), runtimeGlobals)
  assertSameNames('src/timers.ts declarations vs bootstrap globals', timerDeclarations.map(item => item.name).sort(), bootstrapGlobals)
  assertNoDuplicateDeclarations([platformDeclarations, timerDeclarations, rustDeclarations])
}

export function generateOutputs({platformSource = platformSourcePath, timersSource = timersSourcePath, rustGlobals = rustGlobalsPath, bootstrap = bootstrapPath} = {}) {
  const platform = compileTypeScript(platformSource, {declarationOnly: false})
  const timers = compileTypeScript(timersSource, {declarationOnly: true})
  if (!existsSync(rustGlobals)) {
    const relativeGlobals = relative(rootDir, rustGlobals)
    throw new Error(`Missing generated Rust/Specta types at ${relativeGlobals}. Run the Rust exporter before building @bilimusic/plugin-platform.`)
  }
  const platformDeclarations = collectGeneratedDeclarations(platform.dts, 'platform')
  const timerDeclarations = collectGeneratedDeclarations(timers.dts, 'timers')
  const rustDeclarations = collectRustTypeDeclarations(readFileSync(rustGlobals, 'utf8'))

  const runtimeGlobals = discoverRuntimeGlobals(`(() => {\n${indentLines(platform.js.trimEnd(), '  ')}\n})()`)
  const bootstrapGlobals = discoverBootstrapGlobals(readFileSync(bootstrap, 'utf8'))
  validateDeclarations({platformDeclarations, timerDeclarations, rustDeclarations, runtimeGlobals, bootstrapGlobals})

  const runtimeJs = `// @generated from packages/plugin-platform/src/platform.ts by packages/plugin-platform/scripts/generate.mjs; do not edit.\n\n(() => {\n${indentLines(platform.js.trimEnd(), '  ')}\n})()\n`
  const sharedDeclarations = [...platformDeclarations, ...rustDeclarations]
  const outputs = {
    [outputPaths.platform]: runtimeJs,
    [outputPaths.globals]: renderGlobalsEntry(sharedDeclarations),
    [outputPaths.standard]: renderReferencedEntry('standard', 'standard page sandbox globals without logic timers', []),
    [outputPaths.logic]: renderReferencedEntry('logic', 'logic entry sandbox globals with host-bootstrap timers', timerDeclarations)
  }
  const formattedOutputs = Object.fromEntries(Object.entries(outputs).map(([path, content]) => [path, formatGeneratedOutput(path, content)]))
  validateGeneratedDocumentation({
    sources: [
      {label: relative(rootDir, platformSource), text: readFileSync(platformSource, 'utf8')},
      {label: relative(rootDir, timersSource), text: readFileSync(timersSource, 'utf8')},
      {label: relative(rootDir, rustGlobals), text: readFileSync(rustGlobals, 'utf8')}
    ],
    outputs: formattedOutputs
  })
  return {outputs: formattedOutputs, runtimeGlobals, bootstrapGlobals, platformDeclarations, timerDeclarations, rustDeclarations}
}

function main() {
  const check = process.argv.includes('--check')
  const unknown = process.argv.slice(2).filter(argument => argument !== '--check')
  if (unknown.length > 0) throw new Error(`Unknown arguments: ${unknown.join(' ')}`)
  const {outputs} = generateOutputs()
  const stale = []
  for (const [path, content] of Object.entries(outputs)) {
    if (check) {
      if (!existsSync(path) || readFileSync(path, 'utf8') !== content) stale.push(relative(rootDir, path))
    } else {
      mkdirSync(dirname(path), {recursive: true})
      writeFileSync(path, content)
    }
  }
  if (stale.length > 0) {
    const staleList = stale.map(path => `  ${path}`).join('\n')
    console.error(`Generated @bilimusic/plugin-platform files are stale:\n${staleList}\nRun: pnpm --filter @bilimusic/plugin-platform run build`)
    process.exitCode = 1
    return
  }
  console.log(check ? 'Plugin platform generated files are up to date.' : 'Generated @bilimusic/plugin-platform files.')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
