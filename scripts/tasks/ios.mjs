import {forwardedArgs, runCommand} from './run.mjs'

const task = process.argv[2]
const args = forwardedArgs()
if (task === 'init') runCommand('tauri ios init --ci --skip-targets-install && pnpm run ios:prepare', args)
else if (task === 'dev') runCommand('pnpm run build:plugin-sdk && pnpm run ios:prepare && tauri ios dev', args)
else if (task === 'build') runCommand('pnpm run build:plugin-sdk && node scripts/mobile-version.mjs ios && pnpm run ios:prepare && pnpm run tauri ios build --ci --target aarch64 --no-sign --archive-only && node scripts/ios-package.mjs', args)
else throw new Error(`Unknown iOS task: ${task}`)
