import {strict as assert} from 'node:assert'
import test from 'node:test'
import {needsNative} from '../scripts/ci-build-scope.mjs'

test('only known documentation and lint-only diffs skip native builds', () => {
  assert.equal(needsNative(['docs/changes/236.json', 'docs/DEVELOPMENT.md', 'eslint.config.js', 'scripts/eslint-warning-budget.json']), false)
  assert.equal(needsNative([]), true)
  for (const path of ['src/app.ts', 'src-tauri/Cargo.lock', 'native/ios-player/a.swift', 'packages/plugin-platform/platform.js', 'docs/plugin-platform/m5-compat-lock.json', 'scripts/tasks/frontend.mjs', '.github/workflows/build.yml', 'unknown']) {
    assert.equal(needsNative(['README.md', path]), true, path)
  }
})
