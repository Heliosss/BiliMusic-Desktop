import {runBin, runCommand} from './run.mjs'

const task = process.argv[2]
if (task === 'cpd') runBin('jscpd', ['src', 'tests', 'scripts', 'website', 'cloud-sync', 'src-tauri/src', 'native'])
else if (task === 'rust-lint') runCommand('cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings')
else if (task === 'rust-deps') runCommand('cargo deny --manifest-path src-tauri/Cargo.toml check')
else throw new Error(`Unknown quality task: ${task}`)
