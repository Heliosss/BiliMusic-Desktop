import test from 'node:test'
import assert from 'node:assert/strict'
import {element} from '@bilimusic/plugin-ui'
import {Badge, Button, Divider, Icon, Notice, Stack, Surface, Text, components} from '@bilimusic/plugin-ui/preact'
import {STANDARD_COMPONENTS} from '@bilimusic/plugin-sdk/contract'

const marker = Symbol.for('bilimusic.host-component')

test('named exports are the aggregate components with canonical metadata', () => {
  for (const [name, component] of Object.entries({Badge, Button, Divider, Icon, Notice, Stack, Surface, Text})) {
    assert.equal(component, components[name])
  }
  assert.deepEqual(Object.keys(components).sort(), Object.keys(STANDARD_COMPONENTS).sort())
  for (const [name, component] of Object.entries(components)) {
    assert.equal(component.displayName, name)
    assert.equal(component[marker], name)
  }
})

test('importing the package stays free of DOM side effects until a view is created', () => {
  assert.equal(typeof globalThis.document, 'undefined')
  const el = element('Button', {label: 'x'})
  assert.equal(typeof globalThis.document, 'object')
  assert.equal(el.localName, 'bm-button')
})
