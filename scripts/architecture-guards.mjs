import {buildRuntimeGraph, ENTRY_POINTS} from './architecture-baseline.mjs'
import {readdir, readFile} from 'node:fs/promises'
import {dirname, isAbsolute, join, posix, relative, resolve} from 'node:path'
import ts from 'typescript'

const COMPARE = (left, right) => {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}
const toPosix = value => value.replaceAll('\\', '/')

const DIRECTION_RULES = [
  {rule: 'domain-no-upper-or-shared', from: 'src/domain/', to: ['src/services/', 'src/features/', 'src/runtime/', 'src/app/', 'src/large-screen/', 'src/shared/']},
  {rule: 'shared-no-feature-or-shell', from: 'src/shared/', to: ['src/features/', 'src/runtime/', 'src/app/', 'src/large-screen/']},
  {rule: 'services-no-feature-or-shell', from: 'src/services/', to: ['src/features/', 'src/runtime/', 'src/app/', 'src/large-screen/']},
  {rule: 'features-no-shell', from: 'src/features/', to: ['src/runtime/', 'src/app/', 'src/large-screen/']},
  {
    rule: 'lyrics-no-plugin-internals',
    from: 'src/features/lyrics/',
    to: ['src/features/plugins/'],
    allowedEdges: ['src/features/lyrics/TrackLyricsDialog.tsx -> src/features/plugins/lyricProviders.ts']
  },
  {rule: 'runtime-no-shell', from: 'src/runtime/', to: ['src/app/', 'src/large-screen/']},
  {rule: 'app-no-large-screen', from: 'src/app/', to: ['src/large-screen/']},
  {rule: 'large-screen-no-app', from: 'src/large-screen/', to: ['src/app/']}
]

export const FORBIDDEN_DIRECTION_RULES = Object.freeze(
  DIRECTION_RULES.map(entry =>
    Object.freeze({
      rule: entry.rule,
      from: entry.from,
      to: Object.freeze([...entry.to]),
      allowedEdges: Object.freeze([...(entry.allowedEdges ?? [])])
    })
  )
)

function repositoryPath(rootDir, value) {
  const raw = String(value)
  if (isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('..')) {
    return toPosix(relative(rootDir, resolve(rootDir, raw)))
  }
  return toPosix(raw).replace(/^\.\//, '')
}

function collectGraphFiles(metafile, rootDir) {
  const files = new Set()
  for (const rawFile of Object.keys(metafile.inputs)) {
    const file = repositoryPath(rootDir, rawFile)
    if (file.startsWith('src/') && /\.(?:ts|tsx)$/.test(file)) files.add(file)
  }
  return files
}

function collectGraphEdges(metafile, rootDir, files) {
  const edges = new Map()
  for (const [rawFile, input] of Object.entries(metafile.inputs)) {
    const from = repositoryPath(rootDir, rawFile)
    if (!files.has(from)) continue
    for (const dependency of input.imports) {
      if (dependency.external) continue
      const to = repositoryPath(rootDir, dependency.path)
      if (!files.has(to)) continue
      const key = `${from}\u0000${to}\u0000${dependency.kind}`
      if (!edges.has(key)) edges.set(key, {from, to, kind: dependency.kind})
    }
  }
  return edges
}

function compareEdges(left, right) {
  return COMPARE(left.from, right.from) || COMPARE(left.to, right.to) || COMPARE(left.kind, right.kind)
}

function graphFromMetafile(metafile, rootDir) {
  const files = collectGraphFiles(metafile, rootDir)
  const edges = collectGraphEdges(metafile, rootDir, files)
  return {
    files: [...files].sort(COMPARE),
    edges: [...edges.values()].sort(compareEdges)
  }
}

function normalizeGraph(graph, rootDir = process.cwd()) {
  if (graph && Array.isArray(graph.files) && Array.isArray(graph.edges)) {
    const files = graph.files.map(file => toPosix(String(file))).sort(COMPARE)
    const seen = new Map()
    for (const edge of graph.edges) {
      const from = toPosix(String(edge.from))
      const to = toPosix(String(edge.to))
      const kind = edge.kind ?? 'import-statement'
      const key = `${from}\u0000${to}\u0000${kind}`
      if (!seen.has(key)) seen.set(key, {from, to, kind})
    }
    return {files, edges: [...seen.values()].sort((left, right) => COMPARE(left.from, right.from) || COMPARE(left.to, right.to) || COMPARE(left.kind, right.kind))}
  }
  if (graph?.metafile?.inputs) return graphFromMetafile(graph.metafile, resolve(rootDir))
  if (graph?.inputs) return graphFromMetafile(graph, resolve(rootDir))
  throw new TypeError('checkRuntimeGraph expects a normalized graph, an esbuild result or a metafile')
}

export async function createRuntimeGraph(entryPoints, rootDir = process.cwd()) {
  const absoluteRoot = resolve(rootDir)
  const result = await buildRuntimeGraph(entryPoints, absoluteRoot)
  return graphFromMetafile(result.metafile, absoluteRoot)
}

function directionExceptionsList(exceptions) {
  if (Array.isArray(exceptions)) return exceptions
  return Array.isArray(exceptions?.directionExceptions) ? exceptions.directionExceptions : []
}

function ruleMatches(rule, edge) {
  return edge.from.startsWith(rule.from) && rule.to.some(prefix => edge.to.startsWith(prefix))
}

function allowedEdgeMatches(rule, edge) {
  return (rule.allowedEdges ?? []).some(allowed => allowed === `${edge.from} -> ${edge.to}`)
}

function matchDirectionRule(edge) {
  return DIRECTION_RULES.find(rule => ruleMatches(rule, edge)) ?? null
}

function directionExceptionKey(exception) {
  return `${exception?.rule}\u0000${exception?.from}\u0000${exception?.to}`
}

export function checkForbiddenDirections(graph, exceptions = []) {
  const normalized = normalizeGraph(graph)
  const list = directionExceptionsList(exceptions)
  const remaining = new Map()
  for (const exception of list) {
    const key = directionExceptionKey(exception)
    remaining.set(key, (remaining.get(key) ?? 0) + 1)
  }
  const violations = []
  const seenEdges = new Set()
  for (const edge of normalized.edges) {
    const rule = matchDirectionRule(edge)
    if (!rule) continue
    if (allowedEdgeMatches(rule, edge)) continue
    const key = `${rule.rule}\u0000${edge.from}\u0000${edge.to}`
    if (seenEdges.has(key)) continue
    seenEdges.add(key)
    const exceptionKey = directionExceptionKey({rule: rule.rule, from: edge.from, to: edge.to})
    const count = remaining.get(exceptionKey) ?? 0
    if (count > 0) {
      remaining.set(exceptionKey, count - 1)
      continue
    }
    violations.push({
      rule: rule.rule,
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      message: `Forbidden runtime dependency (${rule.rule}): ${edge.from} -> ${edge.to}`
    })
  }
  const staleExceptions = []
  for (const exception of list) {
    const key = directionExceptionKey(exception)
    const count = remaining.get(key) ?? 0
    if (count > 0) {
      remaining.set(key, count - 1)
      staleExceptions.push({
        rule: String(exception?.rule ?? ''),
        from: String(exception?.from ?? ''),
        to: String(exception?.to ?? ''),
        reason: exception?.reason ?? '',
        targetMilestone: exception?.targetMilestone ?? '',
        message: `Stale direction exception (${exception?.rule}): ${exception?.from} -> ${exception?.to} is no longer present in the runtime graph`
      })
    }
  }
  violations.sort((left, right) => COMPARE(left.from, right.from) || COMPARE(left.to, right.to) || COMPARE(left.rule, right.rule))
  staleExceptions.sort((left, right) => COMPARE(left.from, right.from) || COMPARE(left.to, right.to) || COMPARE(left.rule, right.rule))
  return {violations, staleExceptions}
}

function canonicalCycle(cycle) {
  let start = 0
  for (let index = 1; index < cycle.length; index++) {
    if (COMPARE(cycle[index], cycle[start]) < 0) start = index
  }
  return [...cycle.slice(start), ...cycle.slice(0, start)]
}

export function checkRuntimeCycles(graph) {
  const normalized = normalizeGraph(graph)
  const adjacency = new Map(normalized.files.map(file => [file, new Set()]))
  for (const edge of normalized.edges) {
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set())
    adjacency.get(edge.from).add(edge.to)
  }
  const sortedAdjacency = new Map([...adjacency.entries()].map(([file, targets]) => [file, [...targets].sort(COMPARE)]))
  const colors = new Map()
  const stack = []
  const stackIndex = new Map()
  const cycles = new Map()
  function visit(node) {
    colors.set(node, 'gray')
    stackIndex.set(node, stack.length)
    stack.push(node)
    for (const target of sortedAdjacency.get(node) ?? []) {
      const color = colors.get(target)
      if (!color) {
        visit(target)
      } else if (color === 'gray') {
        const start = stackIndex.get(target)
        const cycle = canonicalCycle(stack.slice(start))
        const closed = [...cycle, cycle[0]]
        const key = closed.join('\u0000')
        if (!cycles.has(key)) cycles.set(key, {cycle, path: closed.join(' -> ')})
      }
    }
    stack.pop()
    stackIndex.delete(node)
    colors.set(node, 'black')
  }
  const nodes = [...new Set([...normalized.files, ...sortedAdjacency.keys()])].sort(COMPARE)
  for (const node of nodes) {
    if (!colors.has(node)) visit(node)
  }
  return [...cycles.values()].map(entry => ({...entry, message: `Runtime import cycle: ${entry.path}`})).sort((left, right) => COMPARE(left.path, right.path))
}

function compareText(left, right) {
  return COMPARE(left, right)
}

async function sourceFiles(rootDir) {
  const files = []
  async function walk(directory) {
    let entries
    try {
      entries = await readdir(directory, {withFileTypes: true})
    } catch {
      return
    }
    for (const entry of entries) {
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(absolute)
      } else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        files.push(repositoryPath(rootDir, absolute))
      }
    }
  }
  await walk(join(rootDir, 'src'))
  return files.sort(compareText)
}

async function parseSources(rootDir) {
  const files = await sourceFiles(rootDir)
  return Promise.all(
    files.map(async path => {
      const text = await readFile(join(rootDir, path), 'utf8')
      const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
      return {path, text, source: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind)}
    })
  )
}

function collectZustandNamedImports(bindings, names) {
  if (!ts.isNamedImports(bindings)) return
  for (const element of bindings.elements) {
    const imported = element.propertyName ? element.propertyName.text : element.name.text
    if (imported === 'create') names.add(element.name.text)
  }
}

function zustandCreateBindings(source) {
  const names = new Set()
  const namespaces = new Set()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    if (statement.moduleSpecifier.text !== 'zustand') continue
    const clause = statement.importClause
    if (!clause) continue
    if (clause.name) names.add(clause.name.text)
    const bindings = clause.namedBindings
    if (!bindings) continue
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
    else collectZustandNamedImports(bindings, names)
  }
  return {names, namespaces}
}

function isCreateFactory(expression, createBindings) {
  if (ts.isIdentifier(expression)) return createBindings.names.has(expression.text)
  if (ts.isPropertyAccessExpression(expression) && expression.name.text === 'create') {
    return ts.isIdentifier(expression.expression) && createBindings.namespaces.has(expression.expression.text)
  }
  return false
}

function isCreateCall(node, createBindings) {
  if (!ts.isCallExpression(node)) return false
  if (isCreateFactory(node.expression, createBindings)) return true
  return ts.isCallExpression(node.expression) && isCreateFactory(node.expression.expression, createBindings)
}

function resolveModulePath(fromFile, specifier, fileSet) {
  if (!specifier) return null
  let target = specifier
  if (target.startsWith('@/')) target = `src/${target.slice(2)}`
  if (target.startsWith('.')) {
    target = posix.normalize(posix.join(dirname(fromFile), target))
  } else if (!target.startsWith('src/')) {
    return null
  }
  target = target.replace(/^\.\//, '')
  const candidates = [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`, `${target}/index.tsx`]
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate
  }
  return null
}

function discoverDirectStores(source, createBindings) {
  const directStores = new Map()
  if (!createBindings.names.size && !createBindings.namespaces.size) return directStores
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isCreateCall(node.initializer, createBindings)) {
      directStores.set(node.name.text, node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return directStores
}

function collectExportedVariableStores(statement, directStores, directExports) {
  const exported = statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false
  if (!exported) return
  for (const declaration of statement.declarationList.declarations) {
    if (ts.isIdentifier(declaration.name) && directStores.has(declaration.name.text)) {
      directExports.set(declaration.name.text, {kind: 'store', store: directStores.get(declaration.name.text)})
    }
  }
}

function collectExportAssignment(statement, directStores, directExports) {
  if (statement.isExportEquals) return
  if (ts.isIdentifier(statement.expression) && directStores.has(statement.expression.text)) {
    directExports.set('default', {kind: 'store', store: directStores.get(statement.expression.text)})
  }
}

function collectNamedExportDeclaration(elements, moduleSpecifier, exportDecls) {
  for (const element of elements) {
    const exported = element.name.text
    const local = element.propertyName ? element.propertyName.text : element.name.text
    if (moduleSpecifier) exportDecls.push({kind: 'reexport', exported, imported: local, specifier: moduleSpecifier})
    else exportDecls.push({kind: 'local', exported, local})
  }
}

function collectExportDeclaration(statement, exportDecls) {
  const moduleSpecifier = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null
  if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
    collectNamedExportDeclaration(statement.exportClause.elements, moduleSpecifier, exportDecls)
    return
  }
  if (!moduleSpecifier) return
  if (statement.exportClause && ts.isNamespaceExport(statement.exportClause)) {
    exportDecls.push({kind: 'namespace-reexport', exported: statement.exportClause.name.text, specifier: moduleSpecifier})
    return
  }
  exportDecls.push({kind: 'star', specifier: moduleSpecifier})
}

function collectImportDeclaration(statement, importDecls) {
  const specifier = statement.moduleSpecifier.text
  if (specifier === 'zustand') return
  const clause = statement.importClause
  if (!clause) return
  if (clause.name) importDecls.push({kind: 'default', local: clause.name.text, specifier})
  const bindings = clause.namedBindings
  if (!bindings) return
  if (ts.isNamespaceImport(bindings)) {
    importDecls.push({kind: 'namespace', local: bindings.name.text, specifier})
    return
  }
  if (!ts.isNamedImports(bindings)) return
  for (const element of bindings.elements) {
    const imported = element.propertyName ? element.propertyName.text : element.name.text
    importDecls.push({kind: 'named', local: element.name.text, imported, specifier})
  }
}

function collectModuleInfo(entry) {
  const {path, source} = entry
  const createBindings = zustandCreateBindings(source)
  const directStores = discoverDirectStores(source, createBindings)
  const directExports = new Map()
  const exportDecls = []
  const importDecls = []
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) collectExportedVariableStores(statement, directStores, directExports)
    else if (ts.isExportAssignment(statement)) collectExportAssignment(statement, directStores, directExports)
    else if (ts.isExportDeclaration(statement)) collectExportDeclaration(statement, exportDecls)
    else if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) collectImportDeclaration(statement, importDecls)
  }
  return {path, source, directStores, directExports, exportDecls, importDecls}
}

function namedImportStore(module, localName, exportsByFile, fileSet) {
  if (module.directStores.has(localName)) return module.directStores.get(localName)
  const importDecl = module.importDecls.find(decl => decl.kind === 'named' && decl.local === localName)
  if (!importDecl) return null
  const target = resolveModulePath(module.path, importDecl.specifier, fileSet)
  if (!target) return null
  const exported = exportsByFile.get(target)?.get(importDecl.imported)
  return exported?.kind === 'store' ? exported.store : null
}

function copyStarExports(exportsMap, targetExports) {
  let changed = false
  for (const [name, exported] of targetExports) {
    if (name === 'default' || exportsMap.has(name)) continue
    exportsMap.set(name, exported)
    changed = true
  }
  return changed
}

function applyTargetExport(decl, exportsMap, targetPath, targetExports) {
  if (decl.kind === 'reexport') {
    if (exportsMap.has(decl.exported)) return false
    const exported = targetExports.get(decl.imported)
    if (!exported) return false
    exportsMap.set(decl.exported, exported)
    return true
  }
  if (decl.kind === 'star') return copyStarExports(exportsMap, targetExports)
  if (decl.kind !== 'namespace-reexport' || exportsMap.has(decl.exported)) return false
  exportsMap.set(decl.exported, {kind: 'namespace', target: targetPath})
  return true
}

function applyExportDecl(module, decl, exportsByFile, fileSet) {
  const exportsMap = exportsByFile.get(module.path)
  if (decl.kind === 'local') {
    if (exportsMap.has(decl.exported)) return false
    const store = namedImportStore(module, decl.local, exportsByFile, fileSet)
    if (!store) return false
    exportsMap.set(decl.exported, {kind: 'store', store})
    return true
  }
  const targetPath = resolveModulePath(module.path, decl.specifier, fileSet)
  const targetExports = targetPath ? exportsByFile.get(targetPath) : null
  if (!targetPath || !targetExports) return false
  return applyTargetExport(decl, exportsMap, targetPath, targetExports)
}

function applyModuleExports(module, exportsByFile, fileSet) {
  let changed = false
  for (const decl of module.exportDecls) {
    if (applyExportDecl(module, decl, exportsByFile, fileSet)) changed = true
  }
  return changed
}

function buildModuleExports(modules, fileSet) {
  const exportsByFile = new Map(modules.map(module => [module.path, new Map(module.directExports)]))
  let changed = true
  while (changed) {
    changed = false
    for (const module of modules) {
      if (applyModuleExports(module, exportsByFile, fileSet)) changed = true
    }
  }
  return exportsByFile
}

function createImportBindings(module, exportsByFile, fileSet) {
  const bindings = new Map()
  for (const decl of module.importDecls) {
    const target = resolveModulePath(module.path, decl.specifier, fileSet)
    if (decl.kind === 'namespace') {
      bindings.set(decl.local, {kind: 'namespace', target})
      continue
    }
    if (!target) continue
    const exported = decl.kind === 'default' ? exportsByFile.get(target)?.get('default') : exportsByFile.get(target)?.get(decl.imported)
    if (exported?.kind === 'store') bindings.set(decl.local, {kind: 'store', store: exported.store})
  }
  return bindings
}

function createScope(parent = null, functionScope = false) {
  return {parent, bindings: new Map(), functionScope}
}

function lookupBinding(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) return current.bindings.get(name)
  }
  return null
}

function enclosingFunctionScope(scope) {
  for (let current = scope; current; current = current.parent) {
    if (current.functionScope) return current
  }
  return scope
}

function declareShadow(scope, name, assignable = false) {
  const existing = scope.bindings.get(name)
  if (existing) {
    if (existing.kind === 'shadow' && assignable) existing.assignable = true
    return existing
  }
  const binding = {kind: 'shadow', assignable}
  scope.bindings.set(name, binding)
  return binding
}

function unwrapExpression(node) {
  let current = node
  while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isTypeAssertionExpression(current) || ts.isNonNullExpression(current) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(current)))) {
    current = current.expression
  }
  return current
}

function propertyNameOf(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node)) {
    const argument = unwrapExpression(node.argumentExpression)
    if (argument && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))) return argument.text
  }
  return null
}

function isSetStateAccess(node) {
  return propertyNameOf(node) === 'setState'
}

function normalizeExpression(text) {
  return text.replace(/\s+/g, ' ').trim()
}

function resolveStore(node, scope, exportsByFile) {
  const current = unwrapExpression(node)
  if (!current) return null
  if (ts.isIdentifier(current)) {
    const binding = lookupBinding(scope, current.text)
    return binding?.kind === 'store' ? binding.store : null
  }
  if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    const name = propertyNameOf(current)
    if (!name) return null
    const namespace = resolveNamespace(current.expression, scope)
    if (!namespace || !namespace.target) return null
    const exported = exportsByFile.get(namespace.target)?.get(name)
    return exported?.kind === 'store' ? exported.store : null
  }
  return null
}

function resolveNamespace(node, scope) {
  const current = unwrapExpression(node)
  if (!current) return null
  if (ts.isIdentifier(current)) {
    const binding = lookupBinding(scope, current.text)
    if (binding?.kind === 'namespace') return binding
  }
  return null
}

function resolveMethod(node, scope, exportsByFile) {
  const current = unwrapExpression(node)
  if (!current) return null
  if (ts.isIdentifier(current)) {
    const binding = lookupBinding(scope, current.text)
    return binding?.kind === 'method' ? binding.store : null
  }
  if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    if (!isSetStateAccess(current)) return null
    return resolveStore(current.expression, scope, exportsByFile)
  }
  return null
}

function resolveInitializerBinding(node, scope, exportsByFile) {
  const current = unwrapExpression(node)
  if (!current) return null
  const namespace = resolveNamespace(current, scope)
  if (namespace) return namespace
  const methodStore = resolveMethod(current, scope, exportsByFile)
  if (methodStore) return {kind: 'method', store: methodStore}
  const store = resolveStore(current, scope, exportsByFile)
  if (store) return {kind: 'store', store}
  return null
}

function stateWriteExceptionsList(exceptions) {
  if (Array.isArray(exceptions)) return exceptions
  return Array.isArray(exceptions?.stateWriteExceptions) ? exceptions.stateWriteExceptions : []
}

const MILESTONE_TASKS = Object.freeze({
  M1: Object.freeze(['R01', 'R02', 'R03']),
  M2: Object.freeze(['R04', 'R05', 'R06']),
  M3: Object.freeze(['R07', 'R08', 'R09', 'R10']),
  M4: Object.freeze(['R11', 'R12', 'R13', 'R14']),
  M5: Object.freeze(['R15', 'R16', 'R17', 'R18'])
})
const VALID_MILESTONES = Object.freeze(Object.keys(MILESTONE_TASKS))
const VALID_TASKS = new Set(Object.values(MILESTONE_TASKS).flat())

function exceptionLabel(kind, exception) {
  if (kind === 'direction') return `${exception?.rule ?? ''}: ${exception?.from ?? ''} -> ${exception?.to ?? ''}`
  return `${exception?.store ?? ''}: ${exception?.file ?? ''} ${normalizeExpression(String(exception?.expression ?? ''))}`
}

function exceptionViolation(base, code, message) {
  return {...base, code, message}
}

function validateExceptionMetadata(kind, exception, completed) {
  const label = exceptionLabel(kind, exception)
  const reason = typeof exception?.reason === 'string' ? exception.reason.trim() : ''
  const targetMilestone = typeof exception?.targetMilestone === 'string' ? exception.targetMilestone : ''
  const targetTask = typeof exception?.targetTask === 'string' ? exception.targetTask : ''
  const base = {kind, exception, label, reason, targetMilestone, targetTask}
  const violations = []
  if (!reason) {
    violations.push(exceptionViolation(base, 'missing-reason', `Architecture exception (${kind}) ${label} must record a non-empty reason`))
  }
  const milestoneValid = VALID_MILESTONES.includes(targetMilestone)
  if (!milestoneValid) {
    violations.push(exceptionViolation(base, 'invalid-milestone', `Architecture exception (${kind}) ${label} has invalid targetMilestone "${targetMilestone}"; expected one of ${VALID_MILESTONES.join(', ')}`))
  }
  const taskValid = /^R\d{2}$/.test(targetTask) && VALID_TASKS.has(targetTask)
  if (!taskValid) {
    violations.push(exceptionViolation(base, 'invalid-task', `Architecture exception (${kind}) ${label} has invalid targetTask "${targetTask}"; expected R01–R18`))
  } else if (milestoneValid && !MILESTONE_TASKS[targetMilestone].includes(targetTask)) {
    violations.push(exceptionViolation(base, 'task-milestone-mismatch', `Architecture exception (${kind}) ${label} targets ${targetTask}, which does not belong to ${targetMilestone} (${MILESTONE_TASKS[targetMilestone].join(', ')})`))
  }
  if (milestoneValid && completed.has(targetMilestone)) {
    violations.push(exceptionViolation(base, 'completed-milestone', `Architecture exception (${kind}) ${label} targets completed milestone ${targetMilestone}; migrate it or retarget a future milestone`))
  }
  if (kind === 'stateWrite' && exception?.store === 'usePlayerStore' && milestoneValid && targetMilestone !== 'M1') {
    violations.push(exceptionViolation(base, 'player-store-write', `Architecture exception (stateWrite) ${label} must not leave external usePlayerStore writes in ${targetMilestone} or later; R04 removed them`))
  }
  return violations
}

export function validateArchitectureExceptions(exceptions = {}, {completedMilestones = ['M1']} = {}) {
  const completed = new Set(completedMilestones)
  const entries = [...directionExceptionsList(exceptions).map(exception => ({kind: 'direction', exception})), ...stateWriteExceptionsList(exceptions).map(exception => ({kind: 'stateWrite', exception}))]
  return entries.flatMap(({kind, exception}) => validateExceptionMetadata(kind, exception, completed))
}

function bindingPropertyKey(element) {
  const keyNode = element.propertyName ?? element.name
  if (ts.isIdentifier(keyNode) || ts.isStringLiteral(keyNode) || ts.isNoSubstitutionTemplateLiteral(keyNode)) return keyNode.text
  return null
}

function collectBindingIdentifiers(name, identifiers = []) {
  if (ts.isIdentifier(name)) {
    identifiers.push(name)
    return identifiers
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) collectBindingIdentifiers(element.name, identifiers)
    }
  }
  return identifiers
}

function registerBindingName(scope, name, assignable = false) {
  for (const identifier of collectBindingIdentifiers(name)) declareShadow(scope, identifier.text, assignable)
}

const MAX_BINDING_ITERATIONS = 16

function applyResolvedBinding(binding, resolved) {
  if (!binding || binding.kind !== 'shadow' || !resolved) return false
  if (resolved.kind === 'store') {
    binding.kind = 'store'
    binding.store = resolved.store
    return true
  }
  if (resolved.kind === 'method') {
    binding.kind = 'method'
    binding.store = resolved.store
    return true
  }
  if (resolved.kind === 'namespace') {
    binding.kind = 'namespace'
    binding.target = resolved.target
    return true
  }
  return false
}

function resolveBindTask(task, exportsByFile) {
  const binding = task.kind === 'assign' ? lookupBinding(task.scope, task.name) : task.binding
  if (!binding || (task.kind === 'assign' && !binding.assignable)) return false
  const resolved = resolveInitializerBinding(task.initializer, task.scope, exportsByFile)
  return applyResolvedBinding(binding, resolved)
}

function resolveDestructureTask(task, exportsByFile) {
  const initializerBinding = resolveInitializerBinding(task.initializer, task.scope, exportsByFile)
  if (!initializerBinding) return false
  let changed = false
  for (const entry of task.entries) {
    if (entry.binding.kind !== 'shadow') continue
    if (initializerBinding.kind === 'store' && entry.key === 'setState') {
      if (applyResolvedBinding(entry.binding, {kind: 'method', store: initializerBinding.store})) changed = true
      continue
    }
    if (initializerBinding.kind !== 'namespace' || !initializerBinding.target) continue
    const exported = exportsByFile.get(initializerBinding.target)?.get(entry.key)
    if (exported?.kind === 'store' && applyResolvedBinding(entry.binding, {kind: 'store', store: exported.store})) changed = true
  }
  return changed
}

function applyBindingTask(task, exportsByFile) {
  if (task.kind === 'destructure') return resolveDestructureTask(task, exportsByFile)
  return resolveBindTask(task, exportsByFile)
}

function resolveBindingTasks(tasks, exportsByFile) {
  for (let iteration = 0; iteration < MAX_BINDING_ITERATIONS; iteration++) {
    let changed = false
    for (const task of tasks) {
      if (applyBindingTask(task, exportsByFile)) changed = true
    }
    if (!changed) break
  }
}

function visitBindingNameExpressions(name, scope, build) {
  if (!ts.isObjectBindingPattern(name) && !ts.isArrayBindingPattern(name)) return
  for (const element of name.elements) {
    if (!ts.isBindingElement(element)) continue
    if (element.propertyName && ts.isComputedPropertyName(element.propertyName)) build(element.propertyName.expression, scope)
    if (element.initializer) build(element.initializer, scope)
    visitBindingNameExpressions(element.name, scope, build)
  }
}

function collectPatternDefaultTasks(pattern, targetScope, resolveScope, tasks) {
  if (!ts.isObjectBindingPattern(pattern) && !ts.isArrayBindingPattern(pattern)) return
  for (const element of pattern.elements) {
    if (!ts.isBindingElement(element)) continue
    if (element.initializer && ts.isIdentifier(element.name)) {
      const binding = targetScope.bindings.get(element.name.text)
      if (binding) tasks.push({kind: 'bind', binding, scope: resolveScope, initializer: element.initializer})
    }
    collectPatternDefaultTasks(element.name, targetScope, resolveScope, tasks)
  }
}

function collectDestructureEntries(pattern, targetScope) {
  if (!ts.isObjectBindingPattern(pattern)) return []
  const entries = []
  for (const element of pattern.elements) {
    if (!ts.isBindingElement(element) || !ts.isIdentifier(element.name)) continue
    const key = bindingPropertyKey(element)
    if (!key) continue
    const binding = targetScope.bindings.get(element.name.text)
    if (binding) entries.push({key, binding})
  }
  return entries
}

function recordPatternInitializerTask(name, targetScope, resolveScope, initializer, tasks) {
  if (ts.isIdentifier(name)) {
    const binding = targetScope.bindings.get(name.text)
    if (binding) tasks.push({kind: 'bind', binding, scope: resolveScope, initializer})
    return
  }
  if (!ts.isObjectBindingPattern(name)) return
  const entries = collectDestructureEntries(name, targetScope)
  if (entries.length) tasks.push({kind: 'destructure', entries, scope: resolveScope, initializer})
}

function buildVariableDeclarations(list, scope, context) {
  const blockScoped = (list.flags & ts.NodeFlags.BlockScoped) !== 0
  const targetScope = blockScoped ? scope : enclosingFunctionScope(scope)
  for (const declaration of list.declarations) {
    const assignable = !declaration.initializer && ts.isIdentifier(declaration.name)
    registerBindingName(targetScope, declaration.name, assignable)
    collectPatternDefaultTasks(declaration.name, targetScope, scope, context.tasks)
    visitBindingNameExpressions(declaration.name, scope, context.build)
    if (!declaration.initializer) continue
    recordPatternInitializerTask(declaration.name, targetScope, scope, declaration.initializer, context.tasks)
    context.build(declaration.initializer, scope)
  }
}

function isThisParameter(parameter) {
  return ts.isIdentifier(parameter.name) && parameter.name.text === 'this'
}

function buildParameters(node, functionScope, context) {
  const parameters = node.parameters ?? []
  for (const parameter of parameters) {
    if (!isThisParameter(parameter)) registerBindingName(functionScope, parameter.name, false)
  }
  for (const parameter of parameters) {
    const thisParameter = isThisParameter(parameter)
    if (!thisParameter) collectPatternDefaultTasks(parameter.name, functionScope, functionScope, context.tasks)
    if (parameter.initializer && !thisParameter) recordPatternInitializerTask(parameter.name, functionScope, functionScope, parameter.initializer, context.tasks)
    if (parameter.initializer) context.build(parameter.initializer, functionScope)
    if (!thisParameter) visitBindingNameExpressions(parameter.name, functionScope, context.build)
  }
}

function buildFunctionLike(node, scope, context) {
  const functionScope = createScope(scope, true)
  context.scopes.set(node, functionScope)
  if (ts.isFunctionDeclaration(node) && node.name) declareShadow(scope, node.name.text, false)
  else if (ts.isFunctionExpression(node) && node.name) declareShadow(functionScope, node.name.text, false)
  buildParameters(node, functionScope, context)
  if (node.body) context.build(node.body, functionScope)
}

function buildClass(node, scope, context) {
  if (ts.isClassExpression(node)) {
    const classScope = createScope(scope)
    context.scopes.set(node, classScope)
    if (node.name) declareShadow(classScope, node.name.text, false)
    node.forEachChild(child => context.build(child, classScope))
    return
  }
  if (node.name) declareShadow(scope, node.name.text, false)
  node.forEachChild(child => context.build(child, scope))
}

function buildCatchClause(node, scope, context) {
  const catchScope = createScope(scope)
  context.scopes.set(node, catchScope)
  if (node.variableDeclaration) {
    registerBindingName(catchScope, node.variableDeclaration.name, false)
    visitBindingNameExpressions(node.variableDeclaration.name, catchScope, context.build)
  }
  if (node.block) context.build(node.block, catchScope)
}

function buildScopedBlock(node, scope, context) {
  const blockScope = createScope(scope)
  context.scopes.set(node, blockScope)
  node.forEachChild(child => context.build(child, blockScope))
}

function buildLoop(node, scope, context) {
  const loopScope = createScope(scope)
  context.scopes.set(node, loopScope)
  node.forEachChild(child => context.build(child, loopScope))
}

function recordAssignmentTask(node, scope, context) {
  if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isIdentifier(node.left)) return
  context.tasks.push({kind: 'assign', name: node.left.text, scope, initializer: node.right})
}

function isScopedBlock(node) {
  return ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)
}

function isLoopStatement(node) {
  return ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)
}

function buildNode(node, scope, context) {
  if (!node) return
  if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return
  if (ts.isFunctionLike(node)) return buildFunctionLike(node, scope, context)
  if (isScopedBlock(node)) return buildScopedBlock(node, scope, context)
  if (ts.isCatchClause(node)) return buildCatchClause(node, scope, context)
  if (isLoopStatement(node)) return buildLoop(node, scope, context)
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) return buildClass(node, scope, context)
  if (ts.isVariableStatement(node)) return buildVariableDeclarations(node.declarationList, scope, context)
  if (ts.isVariableDeclarationList(node)) return buildVariableDeclarations(node, scope, context)
  if (ts.isEnumDeclaration(node)) {
    declareShadow(scope, node.name.text, false)
    node.forEachChild(child => context.build(child, scope))
    return
  }
  if (ts.isAssignmentExpression(node)) {
    recordAssignmentTask(node, scope, context)
    node.forEachChild(child => context.build(child, scope))
    return
  }
  node.forEachChild(child => context.build(child, scope))
}

function buildScopeTree(module, exportsByFile, fileSet) {
  const rootScope = createScope(null, true)
  for (const [name, binding] of createImportBindings(module, exportsByFile, fileSet)) rootScope.bindings.set(name, binding)
  const scopes = new WeakMap()
  const tasks = []
  const context = {
    scopes,
    tasks,
    build: (node, scope) => buildNode(node, scope, context)
  }
  scopes.set(module.source, rootScope)
  context.build(module.source, rootScope)
  resolveBindingTasks(tasks, exportsByFile)
  return {rootScope, scopes}
}

function inspectModuleWrites(source, rootScope, scopes, exportsByFile, record) {
  function visit(node, scope) {
    if (!node) return
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return
    const currentScope = scopes.get(node) ?? scope
    if (ts.isCallExpression(node)) {
      const store = resolveMethod(node.expression, currentScope, exportsByFile)
      if (store) record(store, node)
    }
    node.forEachChild(child => visit(child, currentScope))
  }
  visit(source, rootScope)
}

function scanExternalWrites(modules, exportsByFile, fileSet, storeOwners) {
  const writes = []
  for (const module of modules) {
    const {path, source} = module
    const fileDirectory = dirname(path)
    const {rootScope, scopes} = buildScopeTree(module, exportsByFile, fileSet)
    function record(store, node) {
      const ownerDir = storeOwners.get(store)
      if (!ownerDir) return
      const external = !(fileDirectory === ownerDir || fileDirectory.startsWith(`${ownerDir}/`))
      if (!external) return
      const position = node.getStart(source)
      const point = source.getLineAndCharacterOfPosition(position)
      writes.push({
        store,
        file: path,
        line: point.line + 1,
        column: point.character + 1,
        expression: normalizeExpression(node.getText(source)),
        ownerDir
      })
    }
    inspectModuleWrites(source, rootScope, scopes, exportsByFile, record)
  }
  return writes.sort((left, right) => compareText(left.file, right.file) || left.line - right.line || left.column - right.column || compareText(left.store, right.store))
}

function stateWriteExceptionKey(exception) {
  return `${exception?.store}\u0000${exception?.file}\u0000${normalizeExpression(String(exception?.expression ?? ''))}`
}

export async function checkExternalStateWrites(rootDir, exceptions = []) {
  const absoluteRoot = resolve(rootDir)
  const sources = await parseSources(absoluteRoot)
  const fileSet = new Set(sources.map(entry => entry.path))
  const modules = sources.map(collectModuleInfo)
  const exportsByFile = buildModuleExports(modules, fileSet)
  const storeOwners = new Map()
  for (const module of modules) {
    const ownerDir = dirname(module.path)
    for (const store of module.directStores.values()) {
      if (!storeOwners.has(store)) storeOwners.set(store, ownerDir)
    }
  }
  const writes = scanExternalWrites(modules, exportsByFile, fileSet, storeOwners)
  const list = stateWriteExceptionsList(exceptions)
  const remaining = new Map()
  for (const exception of list) {
    const key = stateWriteExceptionKey(exception)
    remaining.set(key, (remaining.get(key) ?? 0) + 1)
  }
  const violations = []
  for (const write of writes) {
    const key = stateWriteExceptionKey(write)
    const count = remaining.get(key) ?? 0
    if (count > 0) {
      remaining.set(key, count - 1)
      continue
    }
    violations.push({
      ...write,
      message: `Unapproved direct write to ${write.store} from ${write.file}:${write.line}:${write.column}: ${write.expression}`
    })
  }
  const staleExceptions = []
  for (const exception of list) {
    const key = stateWriteExceptionKey(exception)
    const count = remaining.get(key) ?? 0
    if (count > 0) {
      remaining.set(key, count - 1)
      staleExceptions.push({
        store: String(exception?.store ?? ''),
        file: String(exception?.file ?? ''),
        expression: normalizeExpression(String(exception?.expression ?? '')),
        reason: exception?.reason ?? '',
        targetMilestone: exception?.targetMilestone ?? '',
        message: `Stale state write exception (${exception?.store}): ${exception?.file} ${exception?.expression} is no longer present`
      })
    }
  }
  staleExceptions.sort((left, right) => compareText(left.file, right.file) || compareText(left.store, right.store) || compareText(left.expression, right.expression))
  return {violations, staleExceptions, writes}
}

function normalizeEntryPoints(entryPoints) {
  if (!entryPoints) return [ENTRY_POINTS.normal, ENTRY_POINTS.largeScreen]
  if (typeof entryPoints === 'string') return [entryPoints]
  if (Array.isArray(entryPoints)) return [...entryPoints]
  return Object.values(entryPoints)
}

export async function verifyArchitectureGuards({rootDir = process.cwd(), entryPoints, exceptions = {}, completedMilestones = ['M1']} = {}) {
  const absoluteRoot = resolve(rootDir)
  const entries = normalizeEntryPoints(entryPoints)
  const graph = await createRuntimeGraph(entries, absoluteRoot)
  const direction = checkForbiddenDirections(graph, exceptions)
  const cycleViolations = checkRuntimeCycles(graph)
  const writes = await checkExternalStateWrites(absoluteRoot, exceptions)
  const exceptionMetadataViolations = validateArchitectureExceptions(exceptions, {completedMilestones})
  const result = {
    ok: direction.violations.length === 0 && direction.staleExceptions.length === 0 && cycleViolations.length === 0 && writes.violations.length === 0 && writes.staleExceptions.length === 0 && exceptionMetadataViolations.length === 0,
    directionViolations: direction.violations,
    staleDirectionExceptions: direction.staleExceptions,
    cycleViolations,
    writeViolations: writes.violations,
    staleWriteExceptions: writes.staleExceptions,
    exceptionMetadataViolations,
    summary: {
      directionViolations: direction.violations.length,
      staleDirectionExceptions: direction.staleExceptions.length,
      cycleViolations: cycleViolations.length,
      writeViolations: writes.violations.length,
      staleWriteExceptions: writes.staleExceptions.length,
      exceptionMetadataViolations: exceptionMetadataViolations.length,
      totalViolations: direction.violations.length + direction.staleExceptions.length + cycleViolations.length + writes.violations.length + writes.staleExceptions.length + exceptionMetadataViolations.length
    }
  }
  return result
}

function formatGuardLine(head, detail) {
  if (!detail) return head
  return `${head} — ${detail}`
}

function formatCycleViolation(violation) {
  const path = typeof violation === 'string' ? violation : violation.path
  const message = typeof violation === 'string' ? '' : violation.message
  const detail = message && !message.includes(path) ? message : ''
  return formatGuardLine(`- [cycle] ${path}`, detail)
}

export function formatArchitectureGuardReport(result) {
  if (result.ok) return 'Architecture guards passed: no forbidden directions, runtime cycles, unapproved state writes or stale exceptions.'
  const lines = ['Architecture guards failed:']
  for (const violation of result.directionViolations ?? []) {
    lines.push(formatGuardLine(`- [direction:${violation.rule}] ${violation.from} -> ${violation.to}`, violation.message))
  }
  for (const exception of result.staleDirectionExceptions ?? []) {
    lines.push(formatGuardLine(`- [stale-direction:${exception.rule}] ${exception.from} -> ${exception.to}`, exception.message))
  }
  for (const violation of result.cycleViolations ?? []) {
    lines.push(formatCycleViolation(violation))
  }
  for (const violation of result.writeViolations ?? []) {
    lines.push(formatGuardLine(`- [write:${violation.store}] ${violation.file}:${violation.line}:${violation.column} ${violation.expression}`, violation.message))
  }
  for (const exception of result.staleWriteExceptions ?? []) {
    lines.push(formatGuardLine(`- [stale-write:${exception.store}] ${exception.file} ${exception.expression}`, exception.message))
  }
  for (const violation of result.exceptionMetadataViolations ?? []) {
    lines.push(formatGuardLine(`- [exception-metadata:${violation.code}]`, violation.message))
  }
  return lines.join('\n')
}
