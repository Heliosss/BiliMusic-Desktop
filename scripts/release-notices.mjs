import {readFile, readdir, writeFile, mkdir} from 'node:fs/promises'
import {dirname, resolve} from 'node:path'
import {execFileSync} from 'node:child_process'
import {runPnpm} from './plugins/package-manager.mjs'

// Run from the repository root after pnpm install. No credentials or local source paths are exported.
const [target, output = 'THIRD_PARTY_LICENSES.json', manifest = 'src-tauri/Cargo.toml'] = process.argv.slice(2)
if (!target) throw new Error('Usage: node scripts/release-notices.mjs <rust-target> [output.json]')
async function texts(directory) {
  const files = []
  for (const name of (await readdir(directory)).filter(name => /^(LICEN[CS]E|COPYING|NOTICE)/i.test(name))) {
    try {
      files.push({name, content: await readFile(resolve(directory, name), 'utf8')})
    } catch {
      /* Directories are not license text files. */
    }
  }
  return files
}
const cargoPackages = new Map()
for (const rustTarget of target.split(',')) {
  const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--manifest-path', manifest, '--filter-platform', rustTarget, '--format-version', '1'], {maxBuffer: 32 * 1024 * 1024}))
  for (const item of metadata.packages) cargoPackages.set(item.id, item)
}
const packages = []
packages.push({
  name: 'navidrome-lyrics-plugin QRC decoder',
  version: '4b78b89bd53ddf78dfb15769379347a37cd23e92',
  ecosystem: 'vendored',
  license: 'MIT',
  repository: 'https://github.com/J0R6IT0/navidrome-lyrics-plugin',
  licenseFiles: [{name: 'qrc-codec-MIT.txt', content: await readFile('licenses/qrc-codec-MIT.txt', 'utf8')}]
})
for (const item of cargoPackages.values()) packages.push({name: item.name, version: item.version, ecosystem: 'cargo', license: item.license || 'NOASSERTION', repository: item.repository, licenseFiles: await texts(dirname(item.manifest_path))})
const licenses = JSON.parse(runPnpm(process.cwd(), ['licenses', 'list', '--json', '--long']))
const npmPackages = []
for (const group of Object.values(licenses)) {
  for (const item of group) {
    for (const path of item.paths) {
      const directory = resolve(path)
      let installed
      try {
        installed = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'))
      } catch {
        continue
      }
      npmPackages.push({
        name: installed.name || item.name,
        version: installed.version || item.versions[0],
        ecosystem: 'npm',
        license: installed.license || item.license || 'NOASSERTION',
        licenseFiles: await texts(directory)
      })
    }
  }
}
for (const entry of await readdir('packages', {withFileTypes: true})) {
  if (!entry.isDirectory()) continue
  const directory = resolve('packages', entry.name)
  let installed
  try {
    installed = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'))
  } catch {
    continue
  }
  npmPackages.push({name: installed.name, version: installed.version, ecosystem: 'npm', license: installed.license || 'NOASSERTION', licenseFiles: await texts(directory)})
}
npmPackages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
packages.push(...npmPackages)
await mkdir(dirname(resolve(output)), {recursive: true})
await writeFile(output, JSON.stringify({project: 'BiliMusic', version: JSON.parse(await readFile('package.json')).version, target, sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(), generatedAt: new Date().toISOString(), packages}, null, 2))
console.log(`Wrote ${packages.length} dependency declarations to ${output}`)
