import {forwardedArgs, runCommand} from './run.mjs'

const task = process.argv[2]
const args = forwardedArgs()
if (task === 'init') runCommand('tauri ios init --ci --skip-targets-install && npm run ios:prepare', args)
else if (task === 'dev') runCommand('npm run build:plugin-sdk && npm run ios:prepare && tauri ios dev', args)
else if (task === 'build') runCommand('npm run build:plugin-sdk && node scripts/mobile-version.mjs ios && npm run ios:prepare && npm run tauri -- ios build --ci --target aarch64 --no-sign --archive-only && node scripts/ios-package.mjs', args)
else throw new Error(`Unknown iOS task: ${task}`)
