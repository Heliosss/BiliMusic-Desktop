import {forwardedArgs, runCommand} from './run.mjs'

const task = process.argv[2]
const args = forwardedArgs()
if (task === 'init') runCommand('tauri icon assets/android/icon.json --output src-tauri/.android-icons && tauri android init --ci --skip-targets-install && node scripts/android-prepare.mjs', args)
else if (task === 'dev') runCommand('npm run build:plugin-sdk && node scripts/android-prepare.mjs && npm run tauri -- android dev', args)
else if (task === 'build') runCommand('npm run build:plugin-sdk && node scripts/mobile-version.mjs android && node scripts/android-prepare.mjs && npm run tauri -- android build --apk --target aarch64', args)
else if (task === 'large-screen') runCommand('npm run build:plugin-sdk && node scripts/android-local.mjs large-screen', args)
else throw new Error(`Unknown Android task: ${task}`)
