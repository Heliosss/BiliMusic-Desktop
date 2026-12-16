import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import test from 'node:test'

const repoRoot = resolve('.')

async function createTaskFixture(files) {
  const root = await mkdtemp(join(tmpdir(), 'package-scripts-'))
  for (const file of files) {
    const target = join(root, file)
    await mkdir(dirname(target), {recursive: true})
    await copyFile(join(repoRoot, file), target)
  }
  await symlink(join(repoRoot, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  return root
}

test('plugins:contracts keeps --check when invoked through the task wrapper', async () => {
  const root = await createTaskFixture([
    '.oxfmtrc.json',
    'scripts/plugins/contracts.mjs',
    'scripts/plugins/generate-contracts.mjs',
    'scripts/tasks/plugins.mjs',
    'scripts/tasks/run.mjs',
    'packages/plugin-sdk/src/sdk.mts',
    'packages/plugin-sdk/src/contract.mts',
    'packages/plugin-ui/src/registry.mts',
    'src-tauri/src/infrastructure/plugins/contracts_generated.rs',
    'tests/fixtures/ui-plugin/protocols.json',
    'docs/plugin-platform/PROTOCOLS.md'
  ])
  try {
    const registryPath = join(root, 'packages/plugin-ui/src/registry.mts')
    const stale = (await readFile(registryPath, 'utf8')) + '\n// stale fixture\n'
    await writeFile(registryPath, stale)
    const result = spawnSync(process.execPath, ['scripts/tasks/plugins.mjs', 'contracts', '--check'], {cwd: root, encoding: 'utf8'})
    assert.equal(result.status, 1, result.stderr || result.stdout)
    assert.match(result.stderr, /Stale contract output/)
    assert.equal(await readFile(registryPath, 'utf8'), stale, '--check must not rewrite stale outputs')
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})

test('plugins:revoke forwards --id, --version and quoted arguments through compound tasks', async () => {
  const root = await createTaskFixture(['scripts/tasks/plugins.mjs', 'scripts/tasks/run.mjs'])
  try {
    await writeFile(join(root, 'package.json'), JSON.stringify({private: true, scripts: {'build:plugin-tools': 'node stub-ok.mjs'}}) + '\n')
    await writeFile(join(root, 'stub-ok.mjs'), '')
    await mkdir(join(root, 'scripts/plugins'), {recursive: true})
    await writeFile(join(root, 'scripts/plugins/renew-mirrors.mjs'), "import {writeFileSync} from 'node:fs'\nwriteFileSync('argv.json', JSON.stringify(process.argv.slice(2)))\n")
    const forwarded = ['--id', 'demo.plugin', '--version', '1.2.3', '--label', 'two words']
    const result = spawnSync(process.execPath, ['scripts/tasks/plugins.mjs', 'revoke', ...forwarded], {cwd: root, encoding: 'utf8'})
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.deepEqual(JSON.parse(await readFile(join(root, 'argv.json'), 'utf8')), ['--local-signing', '--revoke', ...forwarded])
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})

test('default lint and security scripts forward flags to the final task', async () => {
  const root = await createTaskFixture(['scripts/tasks/run.mjs', 'scripts/tasks/lint.mjs', 'scripts/tasks/security.mjs'])
  try {
    const {
      scripts: {lint, security}
    } = JSON.parse(await readFile('package.json', 'utf8'))
    const scripts = {lint, security, 'build:plugin-sdk': 'node stub.mjs', 'security:audit': 'node stub.mjs', 'security:secrets': 'node scripts/eslint-warning-budget.mjs'}
    await writeFile(join(root, 'package.json'), JSON.stringify({private: true, scripts}))
    await writeFile(join(root, 'stub.mjs'), 'if (process.argv.length !== 2) process.exit(1)')
    await writeFile(join(root, 'scripts/eslint-warning-budget.mjs'), "import {writeFileSync} from 'node:fs'\nwriteFileSync('flags.json',JSON.stringify(process.argv.slice(2)))")
    for (const [task, flag] of [
      ['lint', '--update'],
      ['security', '--help']
    ]) {
      const result = spawnSync(process.execPath, [...scripts[task].split(' ').slice(1), flag], {cwd: root, encoding: 'utf8'})
      assert.equal(result.status, 0, result.stderr || result.stdout)
      assert.deepEqual(JSON.parse(await readFile(join(root, 'flags.json'), 'utf8')), [flag])
    }
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})
