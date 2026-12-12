import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {build} from 'esbuild'
const bundle = await build({entryPoints: ['src/shared/artworkQueue.ts'], write: false, bundle: true, format: 'esm', platform: 'node'})
const {createArtworkQueue} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const tick = () => new Promise(resolve => setImmediate(resolve))
test('host image policies permit the object URLs used by the artwork decoder', () => {
  for (const name of ['tauri', 'tauri.android', 'tauri.large-screen']) {
    const {app} = JSON.parse(readFileSync('src-tauri/' + name + '.conf.json', 'utf8'))
    const imagePolicy = app.security.csp.split(';').map(value => value.trim()).find(value => value.startsWith('img-src '))
    assert.ok(imagePolicy?.split(/\s+/).includes('blob:'), name)
  }
})

function setup() {
  const log = [],
    pending = [],
    images = [],
    released = []
  const queue = createArtworkQueue(async id => ({url: id, cost: 400, dispose: () => released.push(id)}))
  const submit = (name, visible = true, instance = 'session', revision = '1') =>
    queue.subscribe(
      {
        plugin: name[0],
        instance,
        identity: name,
        revision,
        size: 'thumbnail',
        signal: new AbortController().signal,
        check() {},
        read(signal) {
          log.push(name)
          return new Promise((resolve, reject) => {
            pending.push(() => resolve(name))
            signal.addEventListener('abort', () => reject(new Error('cancelled')), {once: true})
          })
        }
      },
      {
        visible,
        accept: (url, release) => images.push({url, release}),
        failure() {
          assert.fail('unexpected failure')
        }
      }
    )
  return {log, pending, images, released, queue, submit}
}
test('visible artwork precedes buffer, enforcing per plugin and host caps', async () => {
  const {log, pending, queue, submit} = setup()
  const stop = [submit('a0', false), ...['a1', 'a2', 'a3', 'a4', 'a5', 'b1', 'b2', 'b3', 'c1', 'c2'].map(id => submit(id))]
  await tick()
  assert.deepEqual(log, ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'c1'])
  assert.equal(queue.stats().active, 8)
  pending[0]()
  await tick()
  assert.equal(log.at(-1), 'a5')
  for (const cancel of stop) cancel()
  await tick()
  assert.equal(queue.stats().active, 0)
  assert.equal(queue.stats().waiting, 0)
})
test('same owner and revision share one request and keep the decoded image until the last subscriber leaves', async () => {
  const {log, pending, images, released, queue, submit} = setup()
  const detach = submit('a')
  submit('a')
  submit('a')
  await tick()
  detach()
  assert.deepEqual(log, ['a'])
  pending[0]()
  await tick()
  assert.equal(images.length, 2)
  assert.equal(queue.stats().bytes, 400)
  images[0].release()
  images[0].release()
  assert.deepEqual(released, [])
  images[1].release()
  assert.deepEqual(released, ['a'])
  assert.equal(queue.stats().bytes, 0)
})
test('new accounts and versions never join stale work, offscreen readers cancel even when completion races', async () => {
  const {log, pending, images, queue, submit} = setup()
  const old = submit('same'),
    current = submit('same', true, 'new'),
    updated = submit('same', true, 'new', '2')
  await tick()
  assert.equal(log.length, 3)
  pending[0]()
  old()
  current()
  updated()
  await tick()
  assert.deepEqual(images, [])
  assert.equal(queue.stats().aborted, 3)
})
test('closing a page returns all four slots even if the platform never settles the old reads', async () => {
  const pending = [],
    seen = []
  const queue = createArtworkQueue(async url => ({url, cost: 1, dispose() {}}))
  function open() {
    return Array.from({length: 4}, (_, i) =>
      queue.subscribe(
        {
          plugin: 'catalog',
          instance: 'session',
          revision: 'one',
          size: 'thumbnail',
          identity: String(i),
          signal: new AbortController().signal,
          check() {},
          read: () => new Promise(resolve => pending.push(resolve))
        },
        {
          visible: true,
          accept(url, release) {
            seen.push(url)
            release()
          },
          failure() {
            assert.fail('failed current request')
          }
        }
      )
    )
  }
  const old = open()
  await tick()
  for (const stop of old) stop()
  open()
  await tick()
  assert.equal(pending.length, 8)
  for (const done of pending.slice(0, 4)) done('stale')
  await tick()
  assert.equal(queue.stats().active, 4)
  assert.deepEqual(seen, [])
  for (const done of pending.slice(4)) done('current')
  await tick()
  assert.equal(seen.length, 4)
  assert.equal(queue.stats().active, 0)
  assert.equal(queue.stats().bytes, 0)
})
