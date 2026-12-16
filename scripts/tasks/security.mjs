import {forwardedArgs, runCommand} from './run.mjs'

const task = process.argv[2]
const args = forwardedArgs()
if (task === 'audit') runCommand('pnpm run build:plugin-sdk && node scripts/security-audit.mjs', args)
else if (task === 'all') {
  runCommand('pnpm run security:audit')
  runCommand('pnpm run security:secrets', args)
} else throw new Error(`Unknown security task: ${task}`)
