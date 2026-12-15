import {runCommand} from './run.mjs'

const task = process.argv[2]
if (task === 'unit') runCommand('npm run build:plugin-tools && node --test tests/*.test.mjs')
else if (task === 'plugin-tools') runCommand('npm run build:plugin-tools && node --test packages/plugin-tools/*.test.mts')
else if (task === 'release') runCommand('node --test scripts/tests/test_release*.mjs')
else throw new Error(`Unknown test task: ${task}`)
