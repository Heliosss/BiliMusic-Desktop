import {forwardedArgs, runCommand} from './run.mjs'

const task = process.argv[2]
const args = forwardedArgs()
if (task === 'build') runCommand('pnpm run build:plugin-sdk && node scripts/ohos.mjs build', args)
else throw new Error(`Unknown OHOS task: ${task}`)
