import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {parseArgs} from 'node:util'
import {fileURLToPath} from 'node:url'
import {verifyTemplates} from './verify-templates.mjs'
import {packIssues} from './check-npm-pack.mjs'
import {packWorkspacePackage, runNpm} from './package-manager.mjs'

const {values} = parseArgs({options: {help: {type: 'boolean'}, out: {type: 'string'}, offline: {type: 'boolean'}, toolchain: {type: 'string'}, market: {type: 'string'}, native: {type: 'boolean'}, desktop: {type: 'boolean'}}})
if (values.help) {
  console.log('pnpm run test:plugin-integration [--out <artifacts dir> --offline --toolchain <packed tools> --market <registry checkout> --native --desktop]   Pack SDK, UI and CLI and run an independent author project. --desktop runs an isolated signed package and local WAV in the desktop WebView. No publication.')
  process.exit(0)
}
const root = fileURLToPath(new URL('../../', import.meta.url))
const out = resolve(values.out ?? 'artifacts/ui-plugin/packages')
await mkdir(out, {recursive: true})
const packs = []
for (const key of ['plugin-sdk', 'plugin-ui', 'plugin-tools']) {
  const pack = packWorkspacePackage(root, key, out)
  const issues = packIssues(key, pack.files)
  if (issues.length) throw Error(issues.join('\n'))
  const sha256 = createHash('sha256')
    .update(await readFile(pack.path))
    .digest('hex')
  packs.push({name: pack.name, version: pack.version, path: pack.path, sha256})
}
const project = await mkdtemp(join(tmpdir(), 'bilimusic-independent-'))
try {
  const deps = Object.fromEntries(packs.map(pack => [pack.name, 'file:' + pack.path]))
  const {devDependencies} = JSON.parse(await readFile(join(root, 'packages/plugin-ui/package.json'), 'utf8'))
  await writeFile(join(project, 'package.json'), JSON.stringify({private: true, type: 'module', dependencies: {...deps, preact: devDependencies.preact}}))
  runNpm(project, ['install', '--ignore-scripts', '--no-fund', '--no-audit', values.offline ? '--offline' : '--prefer-offline'])
  const module = name => join(project, 'node_modules', '@bilimusic', name)
  for (const key of ['plugin-sdk', 'plugin-ui', 'plugin-tools']) {
    if ((await realpath(module(key))) !== join(await realpath(project), 'node_modules', '@bilimusic', key)) throw Error('Linked source: ' + key)
  }
  for (const name of ['sdk', 'contract', 'permissions', 'limits', 'theme', 'materials', 'material-render', 'view', 'webview']) {
    const file = name + '.mjs'
    const runtime = await readFile(join(module('plugin-sdk'), file))
    const embedded = await readFile(join(module('plugin-tools'), '.packed/plugin-sdk', file))
    if (!runtime.equals(embedded)) throw Error('Embedded SDK differs: ' + file)
  }
  await copyFile(join(root, 'tests/fixtures/ui-plugin/author-types.mts'), join(project, 'author-types.mts'))
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--strict', '--noEmit', '--module', 'NodeNext', '--target', 'ES2022', 'author-types.mts'], {cwd: project, stdio: 'inherit'})
  await copyFile(join(root, 'tests/fixtures/ui-plugin/protocols.json'), join(project, 'protocols.json'))
  await copyFile(join(root, 'website/public/plugins.html'), join(project, 'plugins.html'))
  await copyFile(join(root, 'docs/plugin-platform/DEVELOPER.md'), join(project, 'DEVELOPER.md'))
  await copyFile(join(root, 'scripts/plugins/author-examples.mjs'), join(project, 'author-examples.mjs'))
  await copyFile(join(root, 'scripts/plugins/independent-author.mjs'), join(project, 'run.mjs'))
  const child = execFileSync(process.execPath, ['run.mjs'], {cwd: project, encoding: 'utf8', env: {...process.env, NODE_PATH: ''}})
  const report = {packs, project: JSON.parse(child)}
  if (values.toolchain || values.market || values.native) report.toolchain = await verifyTemplates(values, packs, out)
  if (values.desktop) {
    execFileSync(process.execPath, ['scripts/plugins/native-acceptance/runner.mjs', '--queue'], {cwd: root, stdio: 'inherit'})
    report.desktop = process.platform
  }
  await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report))
} finally {
  await rm(project, {recursive: true, force: true})
}
