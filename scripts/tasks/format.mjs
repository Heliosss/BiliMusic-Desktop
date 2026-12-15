import {spawnSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {forwardedArgs, root} from './run.mjs'

const patterns = [
  'src/**/*.{ts,tsx}',
  'tests/**/*.mjs',
  'scripts/**/*.mjs',
  'packages/plugin-sdk/src/**/*.{ts,mts}',
  'packages/plugin-sdk/*.d.mts',
  'packages/plugin-sdk/permissions*.{mjs,mts}',
  'packages/plugin-tools/core/**/*.ts',
  'packages/plugin-tools/src/**/*.mts',
  'packages/plugin-tools/*.test.mts',
  'website/**/*.{mjs,js}',
  'public/**/*.js',
  'cloud-sync/**/*.mjs',
  '*.config.{js,mjs,ts}',
  '!src/services/{bindings,recognition}.gen.ts'
]
if (existsSync(join(root, 'packages/plugin-platform'))) {
  patterns.push('packages/plugin-platform/**/*.{ts,mts,mjs,js}', '!packages/plugin-platform/src/generated/*.ts')
}
const forwarded = forwardedArgs(2).filter(arg => arg !== '--check')
const args = [...(process.argv.includes('--check') ? ['--check'] : []), ...patterns, ...forwarded]
const result = spawnSync(process.execPath, [join(root, 'node_modules', 'oxfmt', 'bin', 'oxfmt'), ...args], {
  cwd: root,
  stdio: 'inherit'
})
process.exit(result.status ?? 1)
