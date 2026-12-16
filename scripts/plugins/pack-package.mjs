// Pack one publishable workspace package with pnpm, validate the file list and
// print the tarball path and digest. Release publication uses the same tarball.
import {createHash} from 'node:crypto'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {packIssues} from './check-npm-pack.mjs'
import {packWorkspacePackage} from './package-manager.mjs'

const [packageKey, outArg, reportArg] = process.argv.slice(2)
if (!packageKey || !outArg) {
  console.error('usage: node scripts/plugins/pack-package.mjs <plugin-sdk|plugin-ui|plugin-tools> <out dir> [report.json]   Run from the repository root.')
  process.exit(2)
}
const out = resolve(outArg)
await mkdir(out, {recursive: true})
const pack = packWorkspacePackage(process.cwd(), packageKey, out)
const issues = packIssues(packageKey, pack.files)
if (issues.length) {
  console.error(issues.join('\n'))
  process.exit(1)
}
const sha256 = createHash('sha256')
  .update(await readFile(pack.path))
  .digest('hex')
const report = {name: pack.name, version: pack.version, path: pack.path, filename: pack.filename, sha256}
if (reportArg) await writeFile(resolve(reportArg), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report))
