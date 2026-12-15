import {forwardedArgs, runBin, runCommand} from './run.mjs'

const task = process.argv[2]
const args = forwardedArgs()
if (task === 'cpd') runBin('jscpd', ['src', 'tests', 'scripts', 'website', 'cloud-sync', 'src-tauri/src', 'native', ...args])
else if (task === 'rust-lint') runCommand('cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings', args)
else if (task === 'rust-deps') runCommand('cargo deny --manifest-path src-tauri/Cargo.toml check', args)
else throw new Error(`Unknown quality task: ${task}`)
