import {runBin, runCommand} from './run.mjs'

const task = process.argv[2] ?? 'default'
if (task === 'default') runCommand('npm run build:plugin-sdk && node scripts/eslint-warning-budget.mjs')
else if (task === 'update-budget') runCommand('npm run build:plugin-sdk && node scripts/eslint-warning-budget.mjs --update')
else if (task === 'fix') {
  runCommand('npm run build:plugin-sdk')
  runBin('eslint', ['.', '--fix'])
} else {
  throw new Error(`Unknown lint task: ${task}`)
}
