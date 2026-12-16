import {execFileSync} from 'node:child_process'
import {appendFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

// Changes outside this short list (including deleted and renamed sources) need
// native checks and installers. Unknown history and manual runs always run all.
export function needsNative(files) {
  return files.length === 0 || files.some(file => !/^(?:docs\/changes\/[\w.-]+\.json|docs\/[\w./-]+\.md|README\.md|CHANGELOG\.md|eslint\.config\.js|scripts\/eslint-warning-budget\.json)$/.test(file))
}

function changedFiles(base) {
  if (!/^[a-f0-9]{40}$/.test(base)) return []
  try {
    return execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'], {encoding: 'utf8'}).split('\0').filter(Boolean)
  } catch {
    return []
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const heavy = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' || needsNative(changedFiles(process.env.BASE))
  appendFileSync(process.env.GITHUB_OUTPUT, 'heavy=' + heavy + '\n')
}
