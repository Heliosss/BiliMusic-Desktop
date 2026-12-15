import {runCommand} from './run.mjs'

const task = process.argv[2]
if (task === 'build') runCommand('npm run build:plugin-sdk && node scripts/ohos.mjs build')
else throw new Error(`Unknown OHOS task: ${task}`)
