import {runCommand} from './run.mjs'

const task = process.argv[2]
if (task === 'contracts') runCommand('node scripts/plugins/generate-contracts.mjs')
else if (task === 'permissions') runCommand('npm run build:plugin-sdk && node scripts/plugins/generate-permissions.mjs')
else if (task === 'limits') runCommand('node scripts/plugins/generate-limits.mjs')
else if (task === 'renew') runCommand('npm run build:plugin-tools && node scripts/plugins/renew-mirrors.mjs --local-signing --extend-lifetime')
else if (task === 'revoke') runCommand('npm run build:plugin-tools && node scripts/plugins/renew-mirrors.mjs --local-signing --revoke')
else throw new Error(`Unknown plugin task: ${task}`)
