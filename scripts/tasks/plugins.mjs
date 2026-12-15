import {forwardedArgs, runCommand} from './run.mjs'

const task = process.argv[2]
const args = forwardedArgs()
if (task === 'contracts') runCommand('node scripts/plugins/generate-contracts.mjs', args)
else if (task === 'permissions') runCommand('npm run build:plugin-sdk && node scripts/plugins/generate-permissions.mjs', args)
else if (task === 'limits') runCommand('node scripts/plugins/generate-limits.mjs', args)
else if (task === 'renew') runCommand('npm run build:plugin-tools && node scripts/plugins/renew-mirrors.mjs --local-signing --extend-lifetime', args)
else if (task === 'revoke') runCommand('npm run build:plugin-tools && node scripts/plugins/renew-mirrors.mjs --local-signing --revoke', args)
else throw new Error(`Unknown plugin task: ${task}`)
