import {forwardedArgs, runCommand} from './run.mjs'

const task = process.argv[2] ?? 'all'
const args = forwardedArgs()
if (task === 'audit') runCommand('npm run build:plugin-sdk && node scripts/security-audit.mjs', args)
else if (task === 'all') {
  runCommand('npm run security:audit')
  runCommand('npm run security:secrets', args)
} else throw new Error(`Unknown security task: ${task}`)
