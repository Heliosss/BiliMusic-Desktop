import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {createContext, runInContext} from 'node:vm'

const source = await readFile(new URL('../platform.js', import.meta.url), 'utf8')
const fixture = JSON.parse(await readFile(new URL('../fixtures/codec-conformance.json', import.meta.url), 'utf8'))

function platform() {
  const context = createContext({})
  runInContext(source, context)
  return context
}

function evaluate(context, expression) {
  return JSON.parse(runInContext(`JSON.stringify(${expression})`, context))
}

function execute(context, body) {
  return JSON.parse(runInContext(`JSON.stringify((() => { try { ${body} } catch (error) { return {ok: false, error: error?.name, message: String(error?.message ?? '')} } })())`, context))
}

const literal = value => JSON.stringify(value)
const fromUtf16 = units => units.map(unit => String.fromCharCode(unit)).join('')

const ERROR_MESSAGES = {
  unsupported_label: 'Only UTF-8 is available',
  stream_unsupported: 'Streaming text decoding is unavailable',
  invalid_utf8: 'Invalid UTF-8 input'
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function referenceBase64Encode(bytes) {
  const groups = []
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index]
    const b1 = bytes[index + 1]
    const b2 = bytes[index + 2]
    groups.push(ALPHABET[b0 >> 2])
    groups.push(ALPHABET[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)])
    groups.push(b1 === undefined ? '=' : ALPHABET[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)])
    groups.push(b2 === undefined ? '=' : ALPHABET[b2 & 63])
  }
  return groups.join('')
}

function base64Padding(text) {
  if (text.endsWith('==')) return 2
  if (text.endsWith('=')) return 1
  return 0
}

function decodeBase64Chunk(chunk) {
  let buffer = 0
  for (const character of chunk) buffer = (buffer << 6) | ALPHABET.indexOf(character)
  for (let missing = chunk.length; missing < 4; missing++) buffer <<= 6
  let outputBytes = 3
  if (chunk.length === 2) outputBytes = 1
  else if (chunk.length === 3) outputBytes = 2
  const bytes = []
  for (let offset = 0; offset < outputBytes; offset++) bytes.push((buffer >> (8 * (2 - offset))) & 0xff)
  return bytes
}

function referenceBase64Decode(text) {
  const invalid = errorKind => ({error: 'invalid_argument', errorKind})
  if (typeof text !== 'string') return invalid('invalid_argument')
  if (text.length % 4 !== 0) return invalid('base64_invalid_length')
  if (/[^A-Za-z0-9+/=]/.test(text)) return invalid('base64_invalid_character')
  const padding = base64Padding(text)
  const clean = padding ? text.slice(0, -padding) : text
  if (clean.includes('=')) return invalid('base64_invalid_padding')
  if (padding === 2 && (ALPHABET.indexOf(text[text.length - 3]) & 0x0f) !== 0) return invalid('base64_non_canonical_padding')
  if (padding === 1 && (ALPHABET.indexOf(text[text.length - 2]) & 0x03) !== 0) return invalid('base64_non_canonical_padding')
  const bytes = []
  for (let index = 0; index < clean.length; index += 4) bytes.push(...decodeBase64Chunk(clean.slice(index, index + 4)))
  return {bytes}
}

function assertFixtureEntry(entry) {
  assert.equal(typeof entry.id, 'string')
  assert.ok(entry.id.length > 0)
  if (entry.api.startsWith('TextEncoder')) {
    assert.ok(Array.isArray(entry.input.utf16), `${entry.id} has utf16 input`)
    for (const unit of entry.input.utf16) assert.ok(Number.isInteger(unit) && unit >= 0 && unit <= 0xffff, `${entry.id} has a UTF-16 code unit: ${unit}`)
  }
  if (entry.api === 'TextDecoder.decode' && entry.expected.utf16) {
    for (const unit of entry.expected.utf16) assert.ok(Number.isInteger(unit) && unit >= 0 && unit <= 0xffff, `${entry.id} has a UTF-16 code unit: ${unit}`)
  }
  if (entry.expected.error) {
    assert.equal(typeof entry.expected.errorKind, 'string')
    assert.equal(typeof entry.expected.error, 'string')
  }
}

test('shared conformance fixture is versioned and uses bounded UTF-16 code units', () => {
  assert.equal(fixture.version, 1)
  assert.equal(fixture.cases.length, 75)
  const apis = new Set(fixture.cases.map(entry => entry.api))
  assert.deepEqual([...apis].sort(), ['TextDecoder.decode', 'TextEncoder.encode', 'TextEncoder.encodeInto', 'base64.decode', 'base64.encode'])
  for (const entry of fixture.cases) assertFixtureEntry(entry)
})

for (const [index, entry] of fixture.cases.entries()) {
  test(`${String(index + 1).padStart(2, '0')} ${entry.api} ${entry.id}`, () => {
    if (entry.api === 'TextEncoder.encode') {
      const context = platform()
      const result = execute(context, `const bytes = new TextEncoder().encode(${literal(fromUtf16(entry.input.utf16))}); return {ok: true, bytes: Array.from(bytes)}`)
      assert.equal(result.ok, true, result.message)
      assert.deepEqual(result.bytes, entry.expected.bytes)
      return
    }
    if (entry.api === 'TextEncoder.encodeInto') {
      const context = platform()
      const result = execute(context, `const destination = Uint8Array.from(${literal(entry.input.destination)}); const output = new TextEncoder().encodeInto(${literal(fromUtf16(entry.input.utf16))}, destination); return {ok: true, read: output.read, written: output.written, destination: Array.from(destination)}`)
      assert.equal(result.ok, true, result.message)
      assert.deepEqual({read: result.read, written: result.written, destination: result.destination}, entry.expected)
      return
    }
    if (entry.api === 'TextDecoder.decode') {
      const context = platform()
      const {label = 'utf-8', fatal = false, ignoreBOM = false, stream = false, viewOffset, viewLength, bytes} = entry.input
      context.fixtureOffset = viewOffset
      context.fixtureLength = viewLength
      const setup = viewOffset === undefined ? `const input = Uint8Array.from(${literal(bytes)});` : `const raw = Uint8Array.from(${literal(bytes)}); const input = new Uint8Array(raw.buffer, fixtureOffset, fixtureLength);`
      const decodeCall = stream ? 'decoder.decode(input, {stream: true})' : 'decoder.decode(input)'
      const result = execute(context, `${setup} const decoder = new TextDecoder(${literal(label)}, {fatal: ${Boolean(fatal)}, ignoreBOM: ${Boolean(ignoreBOM)}}); const output = ${decodeCall}; return {ok: true, utf16: Array.from({length: output.length}, (_, index) => output.charCodeAt(index))}`)
      if (entry.expected.error) {
        assert.equal(result.ok, false, `${entry.id} must throw`)
        assert.equal(result.error, entry.expected.error)
        assert.equal(result.message, ERROR_MESSAGES[entry.expected.errorKind])
      } else {
        assert.equal(result.ok, true, result.message)
        assert.deepEqual(result.utf16, entry.expected.utf16)
      }
      return
    }
    if (entry.api === 'base64.encode') {
      const text = referenceBase64Encode(entry.input.bytes)
      assert.equal(text, entry.expected.text)
      assert.equal(Buffer.from(entry.input.bytes).toString('base64'), text)
      return
    }
    if (entry.api === 'base64.decode') {
      const result = referenceBase64Decode(entry.input.text)
      if (entry.expected.error) {
        assert.deepEqual(result, entry.expected)
      } else {
        assert.deepEqual(result, entry.expected)
        assert.deepEqual([...Buffer.from(entry.input.text, 'base64')], entry.expected.bytes)
        assert.equal(Buffer.from(entry.expected.bytes).toString('base64'), entry.input.text)
      }
      return
    }
    assert.fail(`unexpected fixture api ${entry.api}`)
  })
}

test('platform script has no module loader or host bridge dependency', () => {
  assert.doesNotMatch(source, /\bimport\s*\(/)
  assert.doesNotMatch(source, /\brequire\s*\(/)
  assert.doesNotMatch(source, /__bilimusicRuntimeSend|createSdk|bootstrap/)
})

test('AbortController provides a default AbortError reason and throwIfAborted', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const controller = new AbortController()
      const signal = controller.signal
      const before = {aborted: signal.aborted, reasonUndefined: signal.reason === undefined}
      let beforeThrow = 'none'
      try { signal.throwIfAborted() } catch (error) { beforeThrow = String(error) }
      controller.abort()
      let afterThrowMatched = false
      try { signal.throwIfAborted() } catch (error) { afterThrowMatched = error === signal.reason }
      controller.abort('ignored')
      return {
        before,
        beforeThrow,
        afterThrowMatched,
        aborted: signal.aborted,
        reasonName: signal.reason.name,
        reasonMessage: signal.reason.message,
        reasonIsError: signal.reason instanceof Error
      }
    })()`
  )
  assert.deepEqual(result, {
    before: {aborted: false, reasonUndefined: true},
    beforeThrow: 'none',
    afterThrowMatched: true,
    aborted: true,
    reasonName: 'AbortError',
    reasonMessage: '操作已取消',
    reasonIsError: true
  })
})

test('AbortController preserves custom reasons and abort listener semantics', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const controller = new AbortController()
      const signal = controller.signal
      const events = []
      const reason = {code: 42}
      let firstThisMatches = false
      let ignoredOtherType = true
      let removedCalled = false
      const removed = () => { removedCalled = true }
      signal.addEventListener('abort', function (event) {
        firstThisMatches = this === signal
        events.push(['first', event.type, event.target === signal])
      }, {once: true})
      signal.addEventListener('abort', () => { events.push(['second']); throw new Error('listener failure') })
      signal.addEventListener('abort', () => { events.push(['third']) })
      signal.addEventListener('other', () => { events.push(['other']) })
      signal.addEventListener('abort', 'not-a-function')
      signal.removeEventListener('abort', removed)
      controller.abort(reason)
      controller.abort('later')
      const after = {aborted: signal.aborted, sameReason: signal.reason === reason, removedCalled}
      let thrownReason = null
      try { signal.throwIfAborted() } catch (error) { thrownReason = error }
      return {events, firstThisMatches, removedCalled, after, thrownReasonIsReason: thrownReason === reason}
    })()`
  )
  assert.equal(result.firstThisMatches, true)
  assert.equal(result.removedCalled, false)
  assert.deepEqual(result.after, {aborted: true, sameReason: true, removedCalled: false})
  assert.equal(result.thrownReasonIsReason, true)
  assert.deepEqual(result.events, [['first', 'abort', true], ['second'], ['third']])
})

test('AbortSignal removeEventListener prevents later delivery', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const controller = new AbortController()
      const signal = controller.signal
      let called = false
      const listener = () => { called = true }
      signal.addEventListener('abort', listener)
      signal.removeEventListener('abort', listener)
      controller.abort()
      return {called, aborted: signal.aborted}
    })()`
  )
  assert.deepEqual(result, {called: false, aborted: true})
})

test('queueMicrotask rejects non-function callbacks synchronously', () => {
  const context = platform()
  const result = runInContext(
    `(() => {
      try {
        queueMicrotask(undefined)
        return 'no-error'
      } catch (error) {
        return error.name + ':' + (error instanceof TypeError)
      }
    })()`,
    context
  )
  assert.equal(result, 'TypeError:true')
})

test('queueMicrotask defers callbacks until after the current task', async () => {
  const context = platform()
  runInContext(
    `globalThis.__order = []
    queueMicrotask(() => {
      __order.push('called')
      Promise.resolve().then(() => __order.push('nested'))
    })
    __order.push('sync')`,
    context
  )
  assert.deepEqual(evaluate(context, '__order'), ['sync'])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(evaluate(context, '__order'), ['sync', 'called', 'nested'])
})

test('TextEncoder defaults, destination views and type checks match the runtime contract', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const encoder = new TextEncoder()
      const buffer = new ArrayBuffer(4)
      const view = new Uint8Array(buffer, 1, 2)
      const into = encoder.encodeInto('ab', view)
      let destinationError = null
      try { encoder.encodeInto('a', [0]) } catch (error) { destinationError = error.name }
      let clampedError = null
      try { encoder.encodeInto('a', new Uint8ClampedArray(2)) } catch (error) { clampedError = error.name }
      return {
        encoding: encoder.encoding,
        defaultEncode: Array.from(encoder.encode()),
        undefinedEncode: Array.from(encoder.encode(undefined)),
        into,
        buffer: Array.from(new Uint8Array(buffer)),
        destinationError,
        clampedError
      }
    })()`
  )
  assert.deepEqual(result, {
    encoding: 'utf-8',
    defaultEncode: [],
    undefinedEncode: [],
    into: {read: 2, written: 2},
    buffer: [0, 97, 98, 0],
    destinationError: 'TypeError',
    clampedError: 'TypeError'
  })
})

test('TextEncoder.encodeInto regression covers strings longer than 50 UTF-16 units', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const text = 'x'.repeat(51)
      const bytes = new Uint8Array(51)
      const into = new TextEncoder().encodeInto(text, bytes)
      return {into, decoded: new TextDecoder().decode(bytes)}
    })()`
  )
  assert.deepEqual(result, {into: {read: 51, written: 51}, decoded: 'x'.repeat(51)})
})

test('TextDecoder properties, defaults and ArrayBuffer inputs', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const decoder = new TextDecoder()
      const configured = new TextDecoder(' UTF8 ', {fatal: true, ignoreBOM: true})
      const bytes = new Uint8Array(new ArrayBuffer(2))
      bytes[0] = 97
      bytes[1] = 98
      const fromArrayBuffer = decoder.decode(bytes.buffer)
      const fromDataView = decoder.decode(new DataView(bytes.buffer))
      const fromView = decoder.decode(new Uint8Array(bytes.buffer, 1, 1))
      const fromArray = decoder.decode([97, 98])
      let streamFalse = decoder.decode(bytes, {stream: false})
      return {
        encoding: decoder.encoding,
        fatal: decoder.fatal,
        ignoreBOM: decoder.ignoreBOM,
        configured: {encoding: configured.encoding, fatal: configured.fatal, ignoreBOM: configured.ignoreBOM},
        defaultDecode: decoder.decode(),
        fromArrayBuffer,
        fromDataView,
        fromView,
        fromArray,
        streamFalse
      }
    })()`
  )
  assert.deepEqual(result, {
    encoding: 'utf-8',
    fatal: false,
    ignoreBOM: false,
    configured: {encoding: 'utf-8', fatal: true, ignoreBOM: true},
    defaultDecode: '',
    fromArrayBuffer: 'ab',
    fromDataView: 'ab',
    fromView: 'b',
    fromArray: 'ab',
    streamFalse: 'ab'
  })
})
