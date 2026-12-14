import assert from 'node:assert/strict'
import {readFileSync, mkdtempSync, cpSync, writeFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {test} from 'node:test'
import {compileMaterials, checkMaterialVersion, needsMaterialUpgrade, parseThemeDocument, validateThemeDocument, packageTheme} from '../packages/plugin-sdk/theme.mjs'
import {renderTheme, contrast} from '../packages/plugin-sdk/material-render.mjs'
import {buildProject} from '../packages/plugin-tools/dist/project.mjs'
import {readPluginArchive} from '../packages/plugin-tools/dist/archive.js'
import {selectorIssue} from '../scripts/ui/policy.mjs'
const source = name => readFileSync('docs/plugin-platform/examples/material' + (name ? '-' + name : '') + '.json', 'utf8')
const glass = parseThemeDocument(source('glass'))
test('legacy themes retain their declarations and minAppVersion', async () => {
  const root = 'plugins/desktop/bilimusic-examples.lantern'
  const {bytes, manifest} = await buildProject(root, {write: false})
  const {files} = readPluginArchive(bytes)
  for (const {entry} of manifest.contributes.themes) {
    const file = readFileSync(join(root, entry))
    assert.deepEqual(files.get(entry), file)
    const doc = parseThemeDocument(file.toString())
    assert.equal(needsMaterialUpgrade(doc), false)
    checkMaterialVersion(doc, manifest.minAppVersion)
    assert.equal(renderTheme(doc, 'light').parts, '')
  }
  const legacyGlass = readPluginArchive(readFileSync('plugins/packages/bilimusic-examples.cover-glass/1.0.0.bmplugin'))
  const legacyEntry = legacyGlass.manifest.contributes.themes[0].entry
  const legacyDoc = parseThemeDocument(legacyGlass.files.get(legacyEntry).toString())
  assert.equal(needsMaterialUpgrade(legacyDoc), false)
  checkMaterialVersion(legacyDoc, legacyGlass.manifest.minAppVersion)
  assert.equal(renderTheme(legacyDoc, 'light').parts, '')

  const upgraded = await buildProject('plugins/desktop/bilimusic-examples.cover-glass', {write: false})
  const upgradedEntry = upgraded.manifest.contributes.themes[0].entry
  const upgradedDoc = parseThemeDocument(readPluginArchive(upgraded.bytes).files.get(upgradedEntry).toString())
  assert.equal(upgraded.manifest.minAppVersion, '0.6.2')
  assert.equal(needsMaterialUpgrade(upgradedDoc), true)
  assert.equal(upgradedDoc.values, undefined)
  checkMaterialVersion(upgradedDoc, upgraded.manifest.minAppVersion)
  for (const mode of ['light', 'dark']) {
    const rendered = renderTheme(upgradedDoc, mode, 'standard')
    assert.match(rendered.parts, /surface-glass/)
    assert.match(rendered.parts, /chrome-glass chrome-refract/)
    for (const bg of rendered.material.surfaces) assert.ok(contrast(rendered.palette.textPrimary, bg) >= 4.5)
  }
})
test('unmodified four zone themes can opt into individual properties', () => {
  const legacy = parseThemeDocument(source())
  const doc = validateThemeDocument({...legacy, material: {...legacy.material, panel: {...legacy.material.panel, radius: 17}}})
  for (const mode of ['light', 'dark']) {
    const {tokens} = renderTheme(doc, mode).material
    assert.equal(tokens['--bm-surface-radius'], '17px')
    assert.equal(tokens['--bm-chrome-fill'], renderTheme(legacy, mode).material.tokens['--material-chrome-layer'])
  }
})
for (const name of ['glass', 'flat', 'paper', 'lens'])
  test(name + ' round trips modes, resources, state, and fallback', () => {
    const doc = parseThemeDocument(source(name))
    const packaged = parseThemeDocument(JSON.stringify(packageTheme(doc)))
    assert.equal(packaged.values, undefined)
    for (const mode of ['light', 'dark']) {
      assert.deepEqual(compileMaterials(packaged, mode), compileMaterials(doc, mode))
      for (const profile of ['standard', 'android', 'static', 'off']) {
        const a = renderTheme(doc, mode, profile)
        const b = renderTheme(packaged, mode, profile)
        assert.deepEqual(a.material.tokens, b.material.tokens)
        assert.doesNotMatch(JSON.stringify(a.material.tokens), /url\(|NaN|undefined|\$/)
        for (const bg of a.material.surfaces) assert.ok(contrast(a.palette.textPrimary, bg) >= 4.5)
        if (profile === 'android') assert.equal(a.material.tokens['--material-chrome-filter'], 'none')
        if (profile === 'static') assert.doesNotMatch(JSON.stringify(a.material.tokens), /blur\(/)
        if (profile === 'off') assert.deepEqual(a.material.tokens, {})
      }
    }
  })
test('shared recipe variants and dock shading are resolved once, with Android fallback', () => {
  const a = renderTheme(glass, 'light', 'android')
  assert.match(a.material.tokens['--bm-chrome-fill'], /linear-gradient\(180deg/)
  assert.equal(a.material.tokens['--bm-chrome-filter'], 'none')
  assert.equal(a.material.tokens['--bm-overlay-filter'], 'blur(22px)')
  assert.match(a.material.tokens['--bm-surface-shadow'], /^inset 0 0 0 1px/)
  assert.equal(compileMaterials(glass, 'dark').surface.stroke.alpha, 0.14)
  const only = validateThemeDocument({bindings: {control: {dark: {radius: 2}}}})
  assert.equal(renderTheme(only, 'light').parts, '')
})
test('reject invalid fields, references, modes, geometry, and resource budgets', () => {
  const invalid = [
    {material: {panel: null}},
    {material: {panel: {opacity: 0.3, position: 'fixed'}}},
    {bindings: {'row.selected': {radius: 5}}},
    {bindings: {'chrome.header': {blur: 21}}},
    {bindings: {'.hero': {radius: 1}}},
    {recipes: {loop: {dark: {use: 'loop'}}}},
    {values: {a: '$b', b: '$a'}},
    {values: {x: 'url(https://invalid)'}},
    {bindings: {control: 'unknown'}},
    {recipes: {constructor: {opacity: 1}}},
    {bindings: {row: {fill: [{type: 'solid', color: 'var(--base)'}]}}},
    {
      bindings: {
        row: {
          fill: [
            {
              type: 'linear',
              stops: [
                {at: 1, color: 'accent'},
                {at: 0, color: 'surface'}
              ]
            }
          ]
        }
      }
    },
    {bindings: {row: {shadow: [{x: 100, y: 0, blur: 9, color: 'accent'}]}}},
    {bindings: {row: {radius: Infinity}}},
    {bindings: {row: {dark: {opacity: -1}}}},
    {values: Object.fromEntries(Array.from({length: 65}, (_, i) => ['x' + i, 1]))},
    {
      recipes: {large: {fill: Array(3).fill({type: 'linear', stops: Array.from({length: 8}, (_, i) => ({at: i / 7, color: 'surface'}))})}},
      bindings: Object.fromEntries(['surface', 'row', 'canvas', 'control', 'chrome', 'overlay', 'chrome.header', 'chrome.sidebar', 'chrome.playback', 'chrome.navigation', 'row.selected'].map(k => [k, 'large']))
    }
  ]
  for (const doc of invalid) assert.throws(() => validateThemeDocument(doc), /Invalid plugin theme/)
  assert.throws(() => parseThemeDocument('{"light":{},"\\u006cight":{}}'), /duplicate/)
  assert.throws(() => parseThemeDocument(' '.repeat(16385)), /size/)
})
test('packaging gates only enhanced declarations and compiles references', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bm-theme-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  cpSync('plugins/desktop/bilimusic-examples.cover-glass', root, {recursive: true})
  const path = join(root, 'manifest.json'),
    manifest = JSON.parse(readFileSync(path))
  const entry = manifest.contributes.themes[0].entry
  manifest.minAppVersion = '0.6.0'
  writeFileSync(path, JSON.stringify(manifest))
  writeFileSync(join(root, entry), source('glass'))
  await assert.rejects(buildProject(root, {write: false}), /0\.6\.2/)
  manifest.minAppVersion = '0.6.2'
  writeFileSync(path, JSON.stringify(manifest))
  const {bytes} = await buildProject(root, {write: false})
  const doc = parseThemeDocument(readPluginArchive(bytes).files.get(entry).toString())
  assert.equal(doc.values, undefined)
  assert.deepEqual(compileMaterials(doc, 'dark'), compileMaterials(glass, 'dark'))
})
test('only the scoped host stylesheet can paint generic roles', () => {
  const rule = ':root[data-theme-paint] [data-material-role="row"]'
  assert.equal(selectorIssue('src/styles/material-roles.css', rule), undefined)
  assert.equal(selectorIssue('src/styles/other.css', rule), 'global-selector')
  assert.equal(selectorIssue('src/styles/material-roles.css', 'button'), 'global-selector')
})

test('glass roles inherit validated fields, with no plugin-supplied displacement filter', () => {
  const doc = parseThemeDocument(source('lens'))
  const plan = compileMaterials(doc, 'dark')
  assert.equal(plan['surface.featured'].radius, 26)
  assert.equal(plan['surface.card'].radius, 16)
  assert.deepEqual(plan['surface.group'].stroke, plan.surface.stroke)
  assert.deepEqual(plan['surface.tile'].glass, plan.surface.glass)
  for (const glass of [{rim: 2}, {rim: 0.5, refraction: 'url(foo)'}, {rim: 0.5, svg: 'x'}]) assert.throws(() => validateThemeDocument({bindings: {chrome: {glass}}}))
  assert.throws(() => validateThemeDocument({bindings: {'surface.card': {glass: {rim: 1, refraction: true}}}}))
  assert.throws(() => validateThemeDocument({bindings: {'surface.pressed': {radius: 12}}}))
  for (const mode of ['light', 'dark']) {
    const live = renderTheme(doc, mode, 'android')
    assert.match(live.parts, /chrome-glass chrome-refract/)
    assert.equal(live.material.tokens['--bm-glass-filter'], 'blur(8px) saturate(1.45)')
    assert.match(live.material.tokens['--bm-surface-featured-rim'], /linear-gradient/)
    assert.equal(live.material.tokens['--bm-surface-featured-filter'], undefined)
    for (const profile of ['static', 'off']) assert.doesNotMatch(renderTheme(doc, mode, profile).parts, /glass|refract/)
  }
})
test('corrected cover stops are used once for glass guard and ordinary panel opacity', () => {
  const doc = shade => validateThemeDocument({light: {background: '#ffffff'}, material: {background: {source: 'nowPlaying', shade: [0.7, shade, 0.64]}, panel: {opacity: 0.45}}, bindings: {chrome: {fill: [{type: 'solid', color: 'surface', alpha: 0.18}]}}})
  const a = renderTheme(doc(0.46), 'light').material.tokens
  const b = renderTheme(doc(0.59), 'light').material.tokens
  assert.equal(a['--material-veil'], b['--material-veil'])
  assert.equal(a['--bm-chrome-fill'], b['--bm-chrome-fill'])
  assert.equal(a['--material-panel'], 'rgba(255, 255, 255, 0.45)')
})
test('playing controls keep shared coordinates until a child overrides the fill', () => {
  const doc = parseThemeDocument(source('lens'))
  const withChild = spec => renderTheme({...doc, bindings: {...doc.bindings, 'chrome.playback': spec}}, 'dark', 'android')
  assert.match(withChild({blur: 4}).parts, /chrome-continuous/)
  assert.doesNotMatch(withChild({opacity: 0.9}).parts, /chrome-continuous|chrome-glass/)
})
