import {runCommand} from './run.mjs'

const task = process.argv[2] ?? 'all'
if (task === 'audit') runCommand('npm run build:plugin-sdk && node scripts/security-audit.mjs')
else if (task === 'all') {
  runCommand('npm run security:audit')
  runCommand('npm run security:secrets')
} else throw new Error(`Unknown security task: ${task}`)
