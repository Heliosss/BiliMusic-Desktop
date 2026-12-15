import {runCommand} from './run.mjs'

const task = process.argv[2]
if (task === 'init') runCommand('tauri icon assets/android/icon.json --output src-tauri/.android-icons && tauri android init --ci --skip-targets-install && node scripts/android-prepare.mjs')
else if (task === 'dev') runCommand('npm run build:plugin-sdk && node scripts/android-prepare.mjs && npm run tauri -- android dev')
else if (task === 'build') runCommand('npm run build:plugin-sdk && node scripts/mobile-version.mjs android && node scripts/android-prepare.mjs && npm run tauri -- android build --apk --target aarch64')
else if (task === 'large-screen') runCommand('npm run build:plugin-sdk && node scripts/android-local.mjs large-screen')
else throw new Error(`Unknown Android task: ${task}`)
