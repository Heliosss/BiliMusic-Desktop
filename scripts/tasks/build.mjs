import {rmSync} from 'node:fs'
import {join} from 'node:path'
import {forwardedArgs, root, runBin, runCommand} from './run.mjs'

const task = process.argv[2]
const args = forwardedArgs()
if (task === 'plugin-sdk') {
  rmSync(join(root, 'packages/plugin-sdk/dist'), {recursive: true, force: true})
  runBin('tsc', ['-p', 'packages/plugin-sdk/tsconfig.runtime.json'])
  runBin('tsc', ['-p', 'packages/plugin-sdk/tsconfig.json', ...args])
} else if (task === 'plugin-tools') {
  runCommand('pnpm run build:plugin-sdk')
  rmSync(join(root, 'packages/plugin-tools/dist'), {recursive: true, force: true})
  runBin('tsc', ['-p', 'packages/plugin-tools/core/tsconfig.json'])
  runBin('tsc', ['-p', 'packages/plugin-tools/tsconfig.build.json'])
  runBin('tsc', ['-p', 'packages/plugin-tools/tsconfig.test.json', ...args])
} else {
  throw new Error(`Unknown build task: ${task}`)
}
