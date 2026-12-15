import {rmSync} from 'node:fs'
import {join} from 'node:path'
import {root, runBin, runCommand} from './run.mjs'

const task = process.argv[2]
if (task === 'plugin-sdk') {
  rmSync(join(root, 'packages/plugin-sdk/dist'), {recursive: true, force: true})
  runBin('tsc', ['-p', 'packages/plugin-sdk/tsconfig.runtime.json'])
  runBin('tsc', ['-p', 'packages/plugin-sdk/tsconfig.json'])
} else if (task === 'plugin-tools') {
  runCommand('npm run build:plugin-sdk')
  rmSync(join(root, 'packages/plugin-tools/dist'), {recursive: true, force: true})
  runBin('tsc', ['-p', 'packages/plugin-tools/core/tsconfig.json'])
  runBin('tsc', ['-p', 'packages/plugin-tools/tsconfig.build.json'])
  runBin('tsc', ['-p', 'packages/plugin-tools/tsconfig.test.json'])
} else {
  throw new Error(`Unknown build task: ${task}`)
}
