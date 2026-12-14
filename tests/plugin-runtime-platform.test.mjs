import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {createContext, runInContext} from 'node:vm'

const source = await readFile('src-tauri/src/plugin_runtime/platform.js', 'utf8')

function platform() {
  const context = createContext({})
  runInContext(source, context)
  return context
}

function evaluate(context, expression) {
  return JSON.parse(runInContext(`JSON.stringify(${expression})`, context))
}

test('plugin platform TextEncoder.encodeInto writes UTF-8 for the whole destination', () => {
  const context = platform()
  assert.deepEqual(evaluate(context, `(() => { const bytes = new Uint8Array(6); return {result: new TextEncoder().encodeInto('a🐈b', bytes), bytes: [...bytes]} })()`), {result: {read: 4, written: 6}, bytes: [97, 240, 159, 144, 136, 98]})
})

test('plugin platform TextEncoder.encodeInto stops before splitting a surrogate pair', () => {
  const context = platform()
  assert.deepEqual(evaluate(context, `(() => { const bytes = new Uint8Array(4); return {result: new TextEncoder().encodeInto('a🐈', bytes), bytes: [...bytes]} })()`), {result: {read: 1, written: 1}, bytes: [97, 0, 0, 0]})
})

test('plugin platform TextEncoder.encodeInto replaces lone surrogates and counts UTF-16 units', () => {
  const context = platform()
  assert.deepEqual(evaluate(context, `(() => { const bytes = new Uint8Array(4); return {result: new TextEncoder().encodeInto('\\ud800x', bytes), bytes: [...bytes]} })()`), {result: {read: 2, written: 4}, bytes: [239, 191, 189, 120]})
})

test('plugin platform TextEncoder.encodeInto covers strings longer than 50 UTF-16 units', () => {
  const context = platform()
  assert.deepEqual(
    evaluate(
      context,
      `(() => {
        const text = 'x'.repeat(51)
        const bytes = new Uint8Array(51)
        const result = new TextEncoder().encodeInto(text, bytes)
        return {result, decoded: new TextDecoder().decode(bytes)}
      })()`
    ),
    {result: {read: 51, written: 51}, decoded: 'x'.repeat(51)}
  )
})

test('plugin platform TextEncoder.encodeInto rejects a non-Uint8Array destination', () => {
  const context = platform()
  assert.throws(() => runInContext(`new TextEncoder().encodeInto('a', [0])`, context), /TypeError/)
})
