import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, mkdir, readFile, rm, unlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {checkExternalStateWrites, checkForbiddenDirections, checkRuntimeCycles, createRuntimeGraph, formatArchitectureGuardReport, verifyArchitectureGuards} from '../scripts/architecture-guards.mjs'

const entryPoints = ['src/main.tsx', 'src/large-screen/main.tsx']

const baselineFiles = {
  'node_modules/zustand/package.json': `${JSON.stringify({name: 'zustand', version: '5.0.0', type: 'module', main: 'index.js', exports: './index.js'}, null, 2)}\n`,
  'node_modules/zustand/index.js': 'export const create = (...args) => () => () => ({})\n',
  'src/main.tsx': `import {installShell} from './app/shell'
import {Panel} from './features/settings/Panel'
import {modelValue} from './domain/model'
import {alpha} from './features/alpha/a'

export const main = () => installShell() + Panel() + modelValue + alpha()
`,
  'src/large-screen/main.tsx': `import {LargeDialog} from './LargeDialog'

export const largeScreen = () => LargeDialog()
`,
  'src/large-screen/LargeDialog.tsx': `export const LargeDialog = () => null
`,
  'src/app/shell.ts': `import {Panel} from '../features/settings/Panel'

export const installShell = () => Panel()
`,
  'src/domain/model.ts': `export const modelValue = 1
`,
  'src/features/player/playerStore.ts': `import {create} from 'zustand'

type PlayerState = {error: string | null}

export const usePlayerStore = create<PlayerState>()(() => ({error: null}))
`,
  'src/features/player/internal.ts': `import {usePlayerStore} from './playerStore'

export const internalReset = () => usePlayerStore.setState({error: null})
`,
  'src/features/settings/Panel.tsx': `import {usePlayerStore} from '../player/playerStore'

export const Panel = () => null
export function clearError() {
  usePlayerStore.setState({error: null})
}
`,
  'src/features/alpha/a.ts': `import {beta} from '../beta/b'

export const alpha = () => beta()
`,
  'src/features/beta/b.ts': `export const beta = () => 1
`
}

const baselineExceptions = {
  directionExceptions: [],
  stateWriteExceptions: [
    {
      store: 'usePlayerStore',
      file: 'src/features/settings/Panel.tsx',
      expression: 'usePlayerStore.setState({error: null})',
      reason: 'fixture historical exception',
      targetMilestone: 'M2'
    }
  ]
}

async function writeFixtureFile(root, file, content) {
  const target = join(root, file)
  await mkdir(dirname(target), {recursive: true})
  await writeFile(target, content, 'utf8')
}

async function withFixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'bilimusic-architecture-guards-'))
  try {
    for (const [file, content] of Object.entries(baselineFiles)) await writeFixtureFile(root, file, content)
    await run(root)
  } finally {
    await rm(root, {recursive: true, force: true})
  }
}

function runGuards(root, exceptions = baselineExceptions) {
  return verifyArchitectureGuards({rootDir: root, entryPoints, exceptions})
}

test('clean isolated baseline passes direction, cycle and state write checks', async () => {
  await withFixture(async root => {
    const result = await runGuards(root)
    assert.equal(result.ok, true, formatArchitectureGuardReport(result))
    assert.deepEqual(result.summary, {
      directionViolations: 0,
      staleDirectionExceptions: 0,
      cycleViolations: 0,
      writeViolations: 0,
      staleWriteExceptions: 0,
      totalViolations: 0
    })
    const graph = await createRuntimeGraph(entryPoints, root)
    assert.equal(checkForbiddenDirections(graph, baselineExceptions).violations.length, 0)
    assert.equal(checkForbiddenDirections(graph, baselineExceptions).staleExceptions.length, 0)
    assert.equal(checkRuntimeCycles(graph).length, 0)
    const writes = await checkExternalStateWrites(root, baselineExceptions)
    assert.equal(writes.violations.length, 0)
    assert.equal(writes.staleExceptions.length, 0)
  })
})

test('new reverse imports fail with rule and endpoints, and restoring passes', async () => {
  await withFixture(async root => {
    const panelFile = join(root, 'src/features/settings/Panel.tsx')
    const modelFile = join(root, 'src/domain/model.ts')
    const originalPanel = await readFile(panelFile, 'utf8')
    const originalModel = await readFile(modelFile, 'utf8')
    await writeFile(
      panelFile,
      `${originalPanel}
import {LargeDialog} from '../../large-screen/LargeDialog'
export const usesDialog = () => LargeDialog()
`,
      'utf8'
    )
    await writeFile(
      modelFile,
      `import {usePlayerStore} from '../features/player/playerStore'
export const modelValue = 1
export const usesPlayer = () => usePlayerStore
`,
      'utf8'
    )
    const failed = await runGuards(root)
    assert.equal(failed.ok, false)
    const featureViolation = failed.directionViolations.find(violation => violation.rule === 'features-no-shell' && violation.from === 'src/features/settings/Panel.tsx' && violation.to === 'src/large-screen/LargeDialog.tsx')
    assert.ok(featureViolation, formatArchitectureGuardReport(failed))
    const domainViolation = failed.directionViolations.find(violation => violation.rule === 'domain-no-upper-or-shared' && violation.from === 'src/domain/model.ts' && violation.to === 'src/features/player/playerStore.ts')
    assert.ok(domainViolation, formatArchitectureGuardReport(failed))
    const report = formatArchitectureGuardReport(failed)
    assert.match(report, /src\/features\/settings\/Panel\.tsx -> src\/large-screen\/LargeDialog\.tsx/)
    assert.match(report, /features-no-shell/)
    assert.match(report, /src\/domain\/model\.ts -> src\/features\/player\/playerStore\.ts/)
    assert.match(report, /domain-no-upper-or-shared/)
    await writeFile(panelFile, originalPanel, 'utf8')
    await writeFile(modelFile, originalModel, 'utf8')
    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})

test('aliased cross-module store writes fail with precise location and store name, and removing them passes', async () => {
  await withFixture(async root => {
    const file = 'src/features/settings/AliasWriter.ts'
    await writeFixtureFile(
      root,
      file,
      `import {usePlayerStore as p} from '../player/playerStore'

const alias = p

export function reset() {
  alias.setState({error: null})
}
`
    )
    const failed = await runGuards(root)
    assert.equal(failed.ok, false)
    assert.equal(failed.writeViolations.length, 1, formatArchitectureGuardReport(failed))
    const [violation] = failed.writeViolations
    assert.equal(violation.store, 'usePlayerStore')
    assert.equal(violation.file, file)
    assert.equal(violation.line, 6)
    assert.equal(violation.column, 3)
    assert.equal(violation.expression, 'alias.setState({error: null})')
    const report = formatArchitectureGuardReport(failed)
    assert.ok(report.includes(`${file}:6:3`), report)
    assert.match(report, /usePlayerStore/)
    await unlink(join(root, file))
    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})

test('destructured and computed cross-module store writes fail with precise locations, and removing them passes', async () => {
  await withFixture(async root => {
    const file = 'src/features/settings/DestructureWriter.ts'
    await writeFixtureFile(
      root,
      file,
      `import {usePlayerStore as p} from '../player/playerStore'

const {setState: write} = p

export function reset() {
  write({error: null})
  p['setState']({error: null})
}
`
    )
    const failed = await runGuards(root)
    assert.equal(failed.ok, false)
    assert.equal(failed.writeViolations.length, 2, formatArchitectureGuardReport(failed))
    assert.deepEqual(
      failed.writeViolations.map(violation => ({store: violation.store, file: violation.file, line: violation.line, column: violation.column, expression: violation.expression})),
      [
        {store: 'usePlayerStore', file, line: 6, column: 3, expression: 'write({error: null})'},
        {store: 'usePlayerStore', file, line: 7, column: 3, expression: "p['setState']({error: null})"}
      ]
    )
    const report = formatArchitectureGuardReport(failed)
    assert.ok(report.includes(`${file}:6:3`), report)
    assert.ok(report.includes(`${file}:7:3`), report)
    assert.match(report, /usePlayerStore/)
    await unlink(join(root, file))
    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})

test('a second write in a file with a historical exception exceeds its quota and restoring passes', async () => {
  await withFixture(async root => {
    const file = 'src/features/settings/Panel.tsx'
    const target = join(root, file)
    const original = await readFile(target, 'utf8')
    const directContent = `${original}
export function extraReset() {
  usePlayerStore.setState({error: null})
}
`
    await writeFile(target, directContent, 'utf8')
    const directLines = directContent.split('\n')
    const expectedDirectLine = directLines
      .map((line, index) => (line.includes('usePlayerStore.setState') ? index + 1 : null))
      .filter(Boolean)
      .at(-1)
    const directFailed = await runGuards(root)
    assert.equal(directFailed.ok, false)
    assert.equal(directFailed.writeViolations.length, 1, formatArchitectureGuardReport(directFailed))
    const directViolation = directFailed.writeViolations[0]
    assert.equal(directViolation.store, 'usePlayerStore')
    assert.equal(directViolation.file, file)
    assert.equal(directViolation.line, expectedDirectLine)
    assert.equal(directViolation.column, 3)
    assert.equal(directViolation.expression, 'usePlayerStore.setState({error: null})')
    const directReport = formatArchitectureGuardReport(directFailed)
    assert.ok(directReport.includes(`${file}:${expectedDirectLine}:3`), directReport)
    assert.match(directReport, /usePlayerStore/)

    const aliasContent = `${original}
const alias = usePlayerStore
export function extraAliasReset() {
  alias.setState({error: null})
}
`
    await writeFile(target, aliasContent, 'utf8')
    const aliasLines = aliasContent.split('\n')
    const expectedAliasLine = aliasLines.findIndex(line => line.includes('alias.setState')) + 1
    const aliasFailed = await runGuards(root)
    assert.equal(aliasFailed.ok, false)
    assert.equal(aliasFailed.writeViolations.length, 1, formatArchitectureGuardReport(aliasFailed))
    const aliasViolation = aliasFailed.writeViolations[0]
    assert.equal(aliasViolation.store, 'usePlayerStore')
    assert.equal(aliasViolation.file, file)
    assert.equal(aliasViolation.line, expectedAliasLine)
    assert.equal(aliasViolation.column, 3)
    assert.equal(aliasViolation.expression, 'alias.setState({error: null})')
    const aliasReport = formatArchitectureGuardReport(aliasFailed)
    assert.ok(aliasReport.includes(`${file}:${expectedAliasLine}:3`), aliasReport)
    assert.match(aliasReport, /usePlayerStore/)

    await writeFile(target, original, 'utf8')
    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})

test('a new runtime cycle fails with its path, and removing the cycle edge passes', async () => {
  await withFixture(async root => {
    const file = join(root, 'src/features/beta/b.ts')
    const original = await readFile(file, 'utf8')
    await writeFile(
      file,
      `import {alpha} from '../alpha/a'

export const beta = () => alpha()
`,
      'utf8'
    )
    const failed = await runGuards(root)
    assert.equal(failed.ok, false)
    assert.ok(failed.cycleViolations.length >= 1, formatArchitectureGuardReport(failed))
    const expectedPath = 'src/features/alpha/a.ts -> src/features/beta/b.ts -> src/features/alpha/a.ts'
    assert.ok(
      failed.cycleViolations.some(violation => violation.path === expectedPath),
      formatArchitectureGuardReport(failed)
    )
    const report = formatArchitectureGuardReport(failed)
    assert.ok(report.includes(expectedPath), report)
    await writeFile(file, original, 'utf8')
    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})

test('stale direction and state write exceptions fail until removed', async () => {
  await withFixture(async root => {
    const staleDirection = await runGuards(root, {
      directionExceptions: [
        {
          rule: 'features-no-shell',
          from: 'src/features/settings/Panel.tsx',
          to: 'src/large-screen/LargeDialog.tsx',
          reason: 'dependency already removed',
          targetMilestone: 'M1'
        }
      ],
      stateWriteExceptions: baselineExceptions.stateWriteExceptions
    })
    assert.equal(staleDirection.ok, false)
    assert.equal(staleDirection.directionViolations.length, 0)
    assert.equal(staleDirection.staleDirectionExceptions.length, 1)
    assert.equal(staleDirection.staleDirectionExceptions[0].from, 'src/features/settings/Panel.tsx')
    assert.equal(staleDirection.staleDirectionExceptions[0].to, 'src/large-screen/LargeDialog.tsx')
    const directionReport = formatArchitectureGuardReport(staleDirection)
    assert.match(directionReport, /stale-direction/)
    assert.match(directionReport, /src\/features\/settings\/Panel\.tsx -> src\/large-screen\/LargeDialog\.tsx/)

    const staleWrite = await runGuards(root, {
      directionExceptions: [],
      stateWriteExceptions: [
        ...baselineExceptions.stateWriteExceptions,
        {
          store: 'usePlayerStore',
          file: 'src/features/settings/Panel.tsx',
          expression: 'usePlayerStore.setState({removed: true})',
          reason: 'write already migrated',
          targetMilestone: 'M2'
        }
      ]
    })
    assert.equal(staleWrite.ok, false)
    assert.equal(staleWrite.writeViolations.length, 0)
    assert.equal(staleWrite.staleWriteExceptions.length, 1)
    assert.equal(staleWrite.staleWriteExceptions[0].store, 'usePlayerStore')
    assert.equal(staleWrite.staleWriteExceptions[0].file, 'src/features/settings/Panel.tsx')
    assert.equal(staleWrite.staleWriteExceptions[0].expression, 'usePlayerStore.setState({removed: true})')
    const writeReport = formatArchitectureGuardReport(staleWrite)
    assert.match(writeReport, /stale-write:usePlayerStore/)
    assert.ok(writeReport.includes('usePlayerStore.setState({removed: true})'))

    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})
