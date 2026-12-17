import {forwardedArgs, runCommand} from './run.mjs'

const task = process.argv[2]
const args = forwardedArgs()
if (task === 'unit') runCommand('pnpm run build:plugin-tools && node --test tests/*.test.mjs', args)
else if (task === 'plugin-tools') runCommand('pnpm run build:plugin-tools && node --test packages/plugin-tools/*.test.mts', args)
else if (task === 'release') runCommand('node --test scripts/tests/test_release*.mjs', args)
else throw new Error(`Unknown test task: ${task}`)
