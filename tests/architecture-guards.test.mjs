import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, mkdir, readFile, rm, unlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {FORBIDDEN_DIRECTION_RULES, checkExternalStateWrites, checkForbiddenDirections, checkRuntimeCycles, createRuntimeGraph, formatArchitectureGuardReport, validateArchitectureExceptions, verifyArchitectureGuards} from '../scripts/architecture-guards.mjs'

const entryPoints = ['src/main.tsx', 'src/large-screen/main.tsx']

const baselineFiles = {
  'node_modules/zustand/package.json': `${JSON.stringify({name: 'zustand', version: '5.0.0', type: 'module', main: 'index.js', exports: './index.js'}, null, 2)}\n`,
  'node_modules/zustand/index.js': 'export const create = (...args) => () => () => ({})\n',
  'src/main.tsx': `import {installShell} from './app/shell'
import {Panel} from './features/settings/Panel'
import {modelValue} from './domain/model'
import {alpha} from './features/alpha/a'
import {TrackLyricsDialog} from './features/lyrics/TrackLyricsDialog'
import {lyricSearch} from './features/lyrics/lyricSearch'

export const main = () => installShell() + Panel() + modelValue + alpha() + TrackLyricsDialog() + lyricSearch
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

export const usePanelStore = create<PlayerState>()(() => ({error: null}))
`,
  'src/features/player/internal.ts': `import {usePanelStore} from './playerStore'

export const internalReset = () => usePanelStore.setState({error: null})
`,
  'src/features/settings/Panel.tsx': `import {usePanelStore} from '../player/playerStore'

export const Panel = () => null
export function clearError() {
  usePanelStore.setState({error: null})
}
`,
  'src/features/alpha/a.ts': `import {beta} from '../beta/b'

export const alpha = () => beta()
`,
  'src/features/beta/b.ts': `export const beta = () => 1
`,
  'src/features/lyrics/lyricSearch.ts': `export const lyricSearch = () => 1
`,
  'src/features/lyrics/TrackLyricsDialog.tsx': `import {lyricProviders} from '../plugins/lyricProviders'

export const TrackLyricsDialog = () => lyricProviders
`,
  'src/features/plugins/lyricProviders.ts': `export const lyricProviders = () => 1
`,
  'src/features/plugins/capabilitySelection.ts': `export const capabilitySelection = () => 1
`,
  'src/features/plugins/workspace.ts': `export const workspace = () => 1
`
}

const baselineExceptions = {
  directionExceptions: [],
  stateWriteExceptions: [
    {
      store: 'usePanelStore',
      file: 'src/features/settings/Panel.tsx',
      expression: 'usePanelStore.setState({error: null})',
      reason: 'fixture historical exception',
      targetMilestone: 'M3',
      targetTask: 'R07'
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
      exceptionMetadataViolations: 0,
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
      `import {usePanelStore} from '../features/player/playerStore'
export const modelValue = 1
export const usesPlayer = () => usePanelStore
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
      `import {usePanelStore as p} from '../player/playerStore'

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
    assert.equal(violation.store, 'usePanelStore')
    assert.equal(violation.file, file)
    assert.equal(violation.line, 6)
    assert.equal(violation.column, 3)
    assert.equal(violation.expression, 'alias.setState({error: null})')
    const report = formatArchitectureGuardReport(failed)
    assert.ok(report.includes(`${file}:6:3`), report)
    assert.match(report, /usePanelStore/)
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
      `import {usePanelStore as p} from '../player/playerStore'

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
        {store: 'usePanelStore', file, line: 6, column: 3, expression: 'write({error: null})'},
        {store: 'usePanelStore', file, line: 7, column: 3, expression: "p['setState']({error: null})"}
      ]
    )
    const report = formatArchitectureGuardReport(failed)
    assert.ok(report.includes(`${file}:6:3`), report)
    assert.ok(report.includes(`${file}:7:3`), report)
    assert.match(report, /usePanelStore/)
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
  usePanelStore.setState({error: null})
}
`
    await writeFile(target, directContent, 'utf8')
    const directLines = directContent.split('\n')
    const expectedDirectLine = directLines
      .map((line, index) => (line.includes('usePanelStore.setState') ? index + 1 : null))
      .filter(Boolean)
      .at(-1)
    const directFailed = await runGuards(root)
    assert.equal(directFailed.ok, false)
    assert.equal(directFailed.writeViolations.length, 1, formatArchitectureGuardReport(directFailed))
    const directViolation = directFailed.writeViolations[0]
    assert.equal(directViolation.store, 'usePanelStore')
    assert.equal(directViolation.file, file)
    assert.equal(directViolation.line, expectedDirectLine)
    assert.equal(directViolation.column, 3)
    assert.equal(directViolation.expression, 'usePanelStore.setState({error: null})')
    const directReport = formatArchitectureGuardReport(directFailed)
    assert.ok(directReport.includes(`${file}:${expectedDirectLine}:3`), directReport)
    assert.match(directReport, /usePanelStore/)

    const aliasContent = `${original}
const alias = usePanelStore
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
    assert.equal(aliasViolation.store, 'usePanelStore')
    assert.equal(aliasViolation.file, file)
    assert.equal(aliasViolation.line, expectedAliasLine)
    assert.equal(aliasViolation.column, 3)
    assert.equal(aliasViolation.expression, 'alias.setState({error: null})')
    const aliasReport = formatArchitectureGuardReport(aliasFailed)
    assert.ok(aliasReport.includes(`${file}:${expectedAliasLine}:3`), aliasReport)
    assert.match(aliasReport, /usePanelStore/)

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
          targetMilestone: 'M3',
          targetTask: 'R07'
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
          store: 'usePanelStore',
          file: 'src/features/settings/Panel.tsx',
          expression: 'usePanelStore.setState({removed: true})',
          reason: 'write already migrated',
          targetMilestone: 'M3',
          targetTask: 'R07'
        }
      ]
    })
    assert.equal(staleWrite.ok, false)
    assert.equal(staleWrite.writeViolations.length, 0)
    assert.equal(staleWrite.staleWriteExceptions.length, 1)
    assert.equal(staleWrite.staleWriteExceptions[0].store, 'usePanelStore')
    assert.equal(staleWrite.staleWriteExceptions[0].file, 'src/features/settings/Panel.tsx')
    assert.equal(staleWrite.staleWriteExceptions[0].expression, 'usePanelStore.setState({removed: true})')
    const writeReport = formatArchitectureGuardReport(staleWrite)
    assert.match(writeReport, /stale-write:usePanelStore/)
    assert.ok(writeReport.includes('usePanelStore.setState({removed: true})'))

    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})

test('forward-referenced alias used inside a closure fails with exact location, and removing it passes', async () => {
  await withFixture(async root => {
    const file = 'src/features/settings/ForwardClosure.ts'
    await writeFixtureFile(
      root,
      file,
      `import {usePanelStore as player} from '../player/playerStore'

const clear = () => target.setState({error: null})
const target = player
clear()
`
    )
    const failed = await runGuards(root)
    assert.equal(failed.ok, false)
    assert.equal(failed.writeViolations.length, 1, formatArchitectureGuardReport(failed))
    const [violation] = failed.writeViolations
    assert.equal(violation.store, 'usePanelStore')
    assert.equal(violation.file, file)
    assert.equal(violation.line, 3)
    assert.equal(violation.column, 21)
    assert.equal(violation.expression, 'target.setState({error: null})')
    const report = formatArchitectureGuardReport(failed)
    assert.ok(report.includes(`${file}:3:21`), report)
    assert.match(report, /usePanelStore/)
    await unlink(join(root, file))
    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})

test('multi-hop forward aliases and forward-referenced destructured setState fail with exact locations', async () => {
  await withFixture(async root => {
    const aliasFile = 'src/features/settings/ForwardAliasChain.ts'
    const destructureFile = 'src/features/settings/ForwardDestructure.ts'
    await writeFixtureFile(
      root,
      aliasFile,
      `import {usePanelStore as player} from '../player/playerStore'

const reset = () => finalTarget.setState({error: null})
const finalTarget = middle
const middle = alias
const alias = player
reset()
`
    )
    await writeFixtureFile(
      root,
      destructureFile,
      `import {usePanelStore as player} from '../player/playerStore'

const reset = () => write({error: null})
const {setState: write} = target
const target = player
reset()
`
    )
    const failed = await runGuards(root)
    assert.equal(failed.ok, false)
    assert.equal(failed.writeViolations.length, 2, formatArchitectureGuardReport(failed))
    assert.deepEqual(
      failed.writeViolations.map(violation => ({store: violation.store, file: violation.file, line: violation.line, column: violation.column, expression: violation.expression})),
      [
        {store: 'usePanelStore', file: aliasFile, line: 3, column: 21, expression: 'finalTarget.setState({error: null})'},
        {store: 'usePanelStore', file: destructureFile, line: 3, column: 21, expression: 'write({error: null})'}
      ]
    )
    const report = formatArchitectureGuardReport(failed)
    assert.ok(report.includes(`${aliasFile}:3:21`), report)
    assert.ok(report.includes(`${destructureFile}:3:21`), report)
    await unlink(join(root, aliasFile))
    await unlink(join(root, destructureFile))
    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})

test('lexically shadowed bindings from parameters, locals, destructuring, catch and blocks do not count as store writes', async () => {
  await withFixture(async root => {
    const file = 'src/features/settings/Shadowing.ts'
    await writeFixtureFile(
      root,
      file,
      `import {usePanelStore as player} from '../player/playerStore'

export function update(player: {setState: (value: {error: null}) => void}) {
  player.setState({error: null})
}

function updateLocal() {
  const player = {setState: (_value: {error: null}) => {}}
  player.setState({error: null})
}

function updateDestructured({player}: {player: {setState: (value: {error: null}) => void}}) {
  player.setState({error: null})
}

function updateCatch() {
  try {
    return 1
  } catch (player) {
    player.setState({error: null})
  }
}

function updateBlock() {
  {
    const player = {setState: (_value: {error: null}) => {}}
    player.setState({error: null})
  }
}
`
    )
    const passed = await runGuards(root)
    assert.equal(passed.ok, true, formatArchitectureGuardReport(passed))
    assert.equal(passed.writeViolations.length, 0)
    assert.equal(passed.staleWriteExceptions.length, 0)
    const writes = await checkExternalStateWrites(root, baselineExceptions)
    assert.equal(writes.violations.length, 0)
    assert.equal(writes.staleExceptions.length, 0)
    assert.equal(writes.writes.filter(write => write.file === file).length, 0, formatArchitectureGuardReport(passed))
  })
})

test('forward assignment to an uninitialized variable resolves aliases while non-matching destructured properties still shadow imports', async () => {
  await withFixture(async root => {
    const assignmentFile = 'src/features/settings/ForwardAssignment.ts'
    const shadowFile = 'src/features/settings/DestructuredShadow.ts'
    await writeFixtureFile(
      root,
      assignmentFile,
      `import {usePanelStore as player} from '../player/playerStore'

let target

const clear = () => target.setState({error: null})

target = player
clear()
`
    )
    await writeFixtureFile(
      root,
      shadowFile,
      `import {usePanelStore as player, usePanelStore as store} from '../player/playerStore'

function destructuredShadow() {
  const {player} = store
  player.setState({error: null})
}
`
    )
    const failed = await runGuards(root)
    assert.equal(failed.ok, false)
    assert.equal(failed.writeViolations.length, 1, formatArchitectureGuardReport(failed))
    const [violation] = failed.writeViolations
    assert.equal(violation.store, 'usePanelStore')
    assert.equal(violation.file, assignmentFile)
    assert.equal(violation.line, 5)
    assert.equal(violation.column, 21)
    assert.equal(violation.expression, 'target.setState({error: null})')
    const report = formatArchitectureGuardReport(failed)
    assert.ok(report.includes(`${assignmentFile}:5:21`), report)
    assert.ok(!report.includes(shadowFile), report)
    await unlink(join(root, assignmentFile))
    await unlink(join(root, shadowFile))
    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})

test('comments and legal imports preserve the baseline exception while forbidden imports fail immediately', async () => {
  await withFixture(async root => {
    const panelFile = 'src/features/settings/Panel.tsx'
    const panelPath = join(root, panelFile)
    const original = await readFile(panelPath, 'utf8')
    const shiftedContent = `// Reviewed comment line\n${original}`
    await writeFile(panelPath, shiftedContent, 'utf8')
    const shifted = await runGuards(root)
    assert.equal(shifted.ok, true, formatArchitectureGuardReport(shifted))
    assert.equal(shifted.writeViolations.length, 0)
    assert.equal(shifted.staleWriteExceptions.length, 0)
    const shiftedWrites = await checkExternalStateWrites(root, baselineExceptions)
    const panelWrite = shiftedWrites.writes.find(write => write.file === panelFile)
    assert.ok(panelWrite, formatArchitectureGuardReport(shifted))
    assert.equal(panelWrite.line, 6)

    const legalContent = `// Reviewed comment line\nimport {modelValue} from '../../domain/model'\n${original}export const panelModelValue = () => modelValue\n`
    await writeFile(panelPath, legalContent, 'utf8')
    const legal = await runGuards(root)
    assert.equal(legal.ok, true, formatArchitectureGuardReport(legal))
    assert.equal(legal.directionViolations.length, 0)
    assert.equal(legal.staleDirectionExceptions.length, 0)
    assert.equal(legal.writeViolations.length, 0)
    assert.equal(legal.staleWriteExceptions.length, 0)

    const forbiddenContent = `${legalContent}import {LargeDialog} from '../../large-screen/LargeDialog'\nexport const panelDialog = () => LargeDialog()\n`
    await writeFile(panelPath, forbiddenContent, 'utf8')
    const forbidden = await runGuards(root)
    assert.equal(forbidden.ok, false)
    assert.equal(forbidden.writeViolations.length, 0, formatArchitectureGuardReport(forbidden))
    assert.equal(forbidden.staleWriteExceptions.length, 0)
    const violation = forbidden.directionViolations.find(entry => entry.rule === 'features-no-shell' && entry.from === panelFile && entry.to === 'src/large-screen/LargeDialog.tsx')
    assert.ok(violation, formatArchitectureGuardReport(forbidden))
    const report = formatArchitectureGuardReport(forbidden)
    assert.ok(report.includes(`${panelFile} -> src/large-screen/LargeDialog.tsx`), report)
    assert.match(report, /features-no-shell/)

    await writeFile(panelPath, original, 'utf8')
    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
  })
})

test('exception metadata validation rejects invalid milestones, mismatched tasks and completed milestones', async () => {
  const directionException = {
    rule: 'domain-no-upper-or-shared',
    from: 'src/domain/playbackQueue.ts',
    to: 'src/shared/randomUuid.ts',
    reason: 'scheduled migration',
    targetMilestone: 'M3',
    targetTask: 'R07'
  }
  assert.deepEqual(validateArchitectureExceptions({directionExceptions: [directionException], stateWriteExceptions: []}), [])

  const missingReason = validateArchitectureExceptions({directionExceptions: [{...directionException, reason: '   '}], stateWriteExceptions: []})
  assert.ok(
    missingReason.some(violation => violation.code === 'missing-reason'),
    JSON.stringify(missingReason)
  )

  const invalidMilestone = validateArchitectureExceptions({directionExceptions: [{...directionException, targetMilestone: 'M9'}], stateWriteExceptions: []})
  assert.ok(
    invalidMilestone.some(violation => violation.code === 'invalid-milestone' && violation.message.includes('M9')),
    JSON.stringify(invalidMilestone)
  )

  const invalidTask = validateArchitectureExceptions({directionExceptions: [{...directionException, targetTask: 'R19'}], stateWriteExceptions: []})
  assert.ok(
    invalidTask.some(violation => violation.code === 'invalid-task' && violation.message.includes('R19')),
    JSON.stringify(invalidTask)
  )

  const missingTask = validateArchitectureExceptions({directionExceptions: [{...directionException, targetTask: undefined}], stateWriteExceptions: []})
  assert.ok(
    missingTask.some(violation => violation.code === 'invalid-task'),
    JSON.stringify(missingTask)
  )

  const mismatched = validateArchitectureExceptions({directionExceptions: [{...directionException, targetMilestone: 'M4', targetTask: 'R07'}], stateWriteExceptions: []})
  assert.ok(
    mismatched.some(violation => violation.code === 'task-milestone-mismatch' && violation.message.includes('R07') && violation.message.includes('M4')),
    JSON.stringify(mismatched)
  )

  const completed = validateArchitectureExceptions({directionExceptions: [{...directionException, targetMilestone: 'M1', targetTask: 'R01'}], stateWriteExceptions: []})
  assert.ok(
    completed.some(violation => violation.code === 'completed-milestone' && violation.message.includes('M1')),
    JSON.stringify(completed)
  )

  const completedOverride = validateArchitectureExceptions({directionExceptions: [{...directionException, targetMilestone: 'M3', targetTask: 'R07'}], stateWriteExceptions: []}, {completedMilestones: ['M1', 'M3']})
  assert.ok(
    completedOverride.some(violation => violation.code === 'completed-milestone' && violation.message.includes('M3')),
    JSON.stringify(completedOverride)
  )

  const playerWrite = validateArchitectureExceptions({
    directionExceptions: [],
    stateWriteExceptions: [
      {
        store: 'usePlayerStore',
        file: 'src/features/settings/Panel.tsx',
        expression: 'usePlayerStore.setState({error: null})',
        reason: 'fixture',
        targetMilestone: 'M2',
        targetTask: 'R04'
      }
    ]
  })
  assert.ok(
    playerWrite.some(violation => violation.code === 'player-store-write' && violation.message.includes('usePlayerStore')),
    JSON.stringify(playerWrite)
  )

  await withFixture(async root => {
    const completedResult = await runGuards(root, {
      directionExceptions: [],
      stateWriteExceptions: [{...baselineExceptions.stateWriteExceptions[0], targetMilestone: 'M1', targetTask: 'R01'}]
    })
    assert.equal(completedResult.ok, false)
    assert.equal(completedResult.writeViolations.length, 0)
    assert.equal(completedResult.staleWriteExceptions.length, 0)
    assert.ok(completedResult.exceptionMetadataViolations.some(violation => violation.code === 'completed-milestone'))
    assert.equal(completedResult.summary.exceptionMetadataViolations, completedResult.exceptionMetadataViolations.length)
    const completedReport = formatArchitectureGuardReport(completedResult)
    assert.match(completedReport, /exception-metadata:completed-milestone/)
    assert.match(completedReport, /completed milestone M1/)

    const mismatchResult = await runGuards(root, {
      directionExceptions: [],
      stateWriteExceptions: [{...baselineExceptions.stateWriteExceptions[0], targetMilestone: 'M4', targetTask: 'R07'}]
    })
    assert.equal(mismatchResult.ok, false)
    assert.equal(mismatchResult.writeViolations.length, 0)
    assert.ok(mismatchResult.exceptionMetadataViolations.some(violation => violation.code === 'task-milestone-mismatch'))
    const mismatchReport = formatArchitectureGuardReport(mismatchResult)
    assert.match(mismatchReport, /exception-metadata:task-milestone-mismatch/)
    assert.match(mismatchReport, /R07.*M4/)
  })
})

test('lyrics modules cannot import plugin internals except the exact TrackLyricsDialog adapter edge', async () => {
  await withFixture(async root => {
    const allowed = 'src/features/lyrics/TrackLyricsDialog.tsx -> src/features/plugins/lyricProviders.ts'
    const rule = FORBIDDEN_DIRECTION_RULES.find(entry => entry.rule === 'lyrics-no-plugin-internals')
    assert.ok(rule)
    assert.equal(Object.isFrozen(rule), true)
    assert.equal(Object.isFrozen(rule.allowedEdges), true)
    assert.deepEqual(rule.allowedEdges, [allowed])

    const lyricSearch = join(root, 'src/features/lyrics/lyricSearch.ts')
    const originalSearch = await readFile(lyricSearch, 'utf8')
    await writeFile(lyricSearch, `import {capabilitySelection} from '../plugins/capabilitySelection'\nexport const lyricSearch = capabilitySelection\n`, 'utf8')
    const failed = await runGuards(root)
    assert.equal(failed.ok, false)
    const violation = failed.directionViolations.find(entry => entry.rule === 'lyrics-no-plugin-internals' && entry.from === 'src/features/lyrics/lyricSearch.ts' && entry.to === 'src/features/plugins/capabilitySelection.ts')
    assert.ok(violation, formatArchitectureGuardReport(failed))
    assert.equal(failed.summary.staleDirectionExceptions, 0)
    assert.equal(failed.summary.exceptionMetadataViolations, 0)
    const report = formatArchitectureGuardReport(failed)
    assert.match(report, /lyrics-no-plugin-internals/)
    assert.match(report, /src\/features\/lyrics\/lyricSearch\.ts -> src\/features\/plugins\/capabilitySelection\.ts/)
    await writeFile(lyricSearch, originalSearch, 'utf8')
    const restored = await runGuards(root)
    assert.equal(restored.ok, true, formatArchitectureGuardReport(restored))
    assert.equal(restored.summary.directionViolations, 0)

    const dialog = join(root, 'src/features/lyrics/TrackLyricsDialog.tsx')
    const originalDialog = await readFile(dialog, 'utf8')
    await writeFile(
      dialog,
      `${originalDialog}
import {workspace} from '../plugins/workspace'
export const usesWorkspace = () => workspace
`,
      'utf8'
    )
    const failedDialog = await runGuards(root)
    assert.equal(failedDialog.ok, false)
    const workspaceViolation = failedDialog.directionViolations.find(entry => entry.rule === 'lyrics-no-plugin-internals' && entry.from === 'src/features/lyrics/TrackLyricsDialog.tsx' && entry.to === 'src/features/plugins/workspace.ts')
    assert.ok(workspaceViolation, formatArchitectureGuardReport(failedDialog))
    assert.equal(
      failedDialog.directionViolations.some(entry => entry.to === 'src/features/plugins/lyricProviders.ts'),
      false
    )
    await writeFile(dialog, originalDialog, 'utf8')
    const restoredDialog = await runGuards(root)
    assert.equal(restoredDialog.ok, true, formatArchitectureGuardReport(restoredDialog))

    const helper = join(root, 'src/features/lyrics/helper.ts')
    await writeFile(helper, `import {lyricProviders} from '../plugins/lyricProviders'\nexport const helper = lyricProviders\n`, 'utf8')
    await writeFile(lyricSearch, `import {helper} from './helper'\nexport const lyricSearch = helper\n`, 'utf8')
    const failedHelper = await runGuards(root)
    assert.equal(failedHelper.ok, false)
    const helperViolation = failedHelper.directionViolations.find(entry => entry.rule === 'lyrics-no-plugin-internals' && entry.from === 'src/features/lyrics/helper.ts' && entry.to === 'src/features/plugins/lyricProviders.ts')
    assert.ok(helperViolation, formatArchitectureGuardReport(failedHelper))
    await unlink(helper)
    await writeFile(lyricSearch, originalSearch, 'utf8')
    const finalRestored = await runGuards(root)
    assert.equal(finalRestored.ok, true, formatArchitectureGuardReport(finalRestored))
  })
})
