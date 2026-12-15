import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {dirname, relative, resolve} from 'node:path'
import test from 'node:test'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const {window} = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {url: 'http://localhost', pretendToBeVisual: true})
window.matchMedia = () => ({media: '', matches: true, addEventListener() {}, removeEventListener() {}})
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'KeyboardEvent', 'localStorage']) {
  Object.defineProperty(globalThis, name, {value: window[name], configurable: true})
}
for (const name of ['getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, name, {value: window[name].bind(window), configurable: true})
}
window.HTMLElement.prototype.getClientRects = () => [{}]

const {
  outputFiles: [output]
} = await build({
  stdin: {
    contents: `
      export {SharedDialog, SharedDialogProvider} from './src/shared/SharedDialog'
      export {renderLargeSharedDialog} from './src/large-screen/largeSharedDialog'
      export {installOverlayBack, dispatchBack} from './src/shared/overlayStack'
    `,
    resolveDir: process.cwd(),
    loader: 'tsx'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  loader: {'.css': 'empty'},
  define: {'import.meta.env': '{}'},
  external: ['react', 'react-dom', 'react/jsx-runtime']
})
const compiled = {exports: {}}
new Function('module', 'exports', 'require', output.text)(compiled, compiled.exports, require)
const {SharedDialog, SharedDialogProvider, renderLargeSharedDialog, installOverlayBack, dispatchBack} = compiled.exports
installOverlayBack()

const {createElement, useEffect, useState} = require('react')
const {cleanup, fireEvent, render} = require('@testing-library/react')

test.afterEach(cleanup)
test.after(() => window.close())

function Harness({renderer, closeState, onClosed}) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const handle = event => {
      if (!event.defaultPrevented && event.key === 'Escape' && dispatchBack()) event.preventDefault()
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [])
  const content = createElement(
    'div',
    null,
    createElement('button', {type: 'button', 'data-testid': 'trigger', onClick: () => setOpen(true)}, '打开'),
    open
      ? createElement(
          SharedDialog,
          {
            title: '共享对话框',
            className: 'test-dialog',
            canClose: () => closeState.allow,
            onClose: () => {
              setOpen(false)
              onClosed()
            },
            scrollLayout: {label: '可滚动内容', footer: createElement('button', {type: 'button'}, '确定'), footerClassName: 'test-footer'}
          },
          createElement('p', null, '对话框正文')
        )
      : null
  )
  return renderer ? createElement(SharedDialogProvider, {renderer}, content) : content
}

function mount(renderer) {
  const closeState = {allow: true}
  const closed = []
  const view = render(createElement(Harness, {renderer, closeState, onClosed: () => closed.push(true)}))
  const trigger = view.getByTestId('trigger')
  trigger.focus()
  fireEvent.click(trigger)
  return {view, trigger, closeState, closed}
}

test('SharedDialog defaults to CollectionDialog with scroll layout, canClose and focus restoration', () => {
  const {view, trigger, closeState, closed} = mount()
  const dialog = view.getByRole('dialog', {name: '共享对话框'})
  assert.ok(dialog.classList.contains('collection-dialog'))
  assert.ok(!dialog.classList.contains('large-dialog'))
  assert.match(dialog.className, /test-dialog/)
  const region = view.getByRole('region', {name: '可滚动内容'})
  assert.ok(region.classList.contains('dialog-scroll-body'))
  assert.match(region.textContent, /对话框正文/)
  const footer = dialog.querySelector('.dialog-scroll-footer')
  assert.ok(footer)
  assert.equal(footer.textContent, '确定')

  const closeButton = view.getByRole('button', {name: '关闭'})
  closeState.allow = false
  fireEvent.click(closeButton)
  assert.ok(view.getByRole('dialog', {name: '共享对话框'}))
  assert.equal(closed.length, 0)

  closeState.allow = true
  fireEvent.click(closeButton)
  assert.equal(view.queryByRole('dialog'), null)
  assert.equal(closed.length, 1)
  assert.equal(document.activeElement, trigger)
})

test('SharedDialogProvider renders the large-screen dialog with scroll layout and canClose', () => {
  const {view, trigger, closeState, closed} = mount(renderLargeSharedDialog)
  const dialog = view.getByRole('dialog', {name: '共享对话框'})
  assert.ok(dialog.classList.contains('large-dialog'))
  assert.ok(!dialog.classList.contains('collection-dialog'))
  assert.match(dialog.className, /test-dialog/)
  const region = view.getByRole('region', {name: '可滚动内容'})
  assert.ok(region.classList.contains('dialog-scroll-body'))
  assert.match(region.textContent, /对话框正文/)
  const footer = dialog.querySelector('footer')
  assert.equal(footer.className, 'dialog-scroll-footer test-footer')
  assert.equal(footer.textContent, '确定')

  const closeButton = view.getByRole('button', {name: '关闭共享对话框'})
  closeState.allow = false
  fireEvent.click(closeButton)
  assert.ok(view.getByRole('dialog', {name: '共享对话框'}))
  assert.equal(closed.length, 0)

  closeState.allow = true
  fireEvent.click(closeButton)
  assert.equal(view.queryByRole('dialog'), null)
  assert.equal(closed.length, 1)
  assert.equal(document.activeElement, trigger)
})

test('large-screen shared dialog closes on Escape and restores trigger focus', () => {
  const {view, trigger, closed} = mount(renderLargeSharedDialog)
  assert.ok(view.getByRole('dialog', {name: '共享对话框'}).classList.contains('large-dialog'))
  fireEvent.keyDown(window, {key: 'Escape'})
  assert.equal(view.queryByRole('dialog'), null)
  assert.equal(closed.length, 1)
  assert.equal(document.activeElement, trigger)
})

const settingsDialogs = ['src/features/settings/DiagnosticsSettings.tsx', 'src/features/settings/FeedbackSettings.tsx', 'src/features/settings/LocalDataSettings.tsx', 'src/features/settings/PluginDetails.tsx', 'src/features/settings/UpdateSettings.tsx']

function importedTargets(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const targets = []
  const check = specifier => {
    if (!specifier || !ts.isStringLiteralLike(specifier)) return
    const name = specifier.text
    if (!name.startsWith('.')) {
      targets.push(name)
      return
    }
    targets.push(relative(process.cwd(), resolve(dirname(file), name)).replaceAll('\\', '/'))
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) check(node.moduleSpecifier)
    if (ts.isExternalModuleReference(node)) check(node.expression)
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) check(node.argument.literal)
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')) check(node.arguments[0])
    ts.forEachChild(node, visit)
  }
  visit(source)
  return targets
}

test('settings dialogs do not import large-screen modules and SharedDialog stays shared', async () => {
  for (const file of settingsDialogs) {
    const targets = importedTargets(file, await readFile(file, 'utf8'))
    const forbidden = targets.filter(target => target.startsWith('src/large-screen/'))
    assert.deepEqual(forbidden, [], `${file} still imports ${forbidden.join(', ')}`)
  }
  const shared = importedTargets('src/shared/SharedDialog.tsx', await readFile('src/shared/SharedDialog.tsx', 'utf8'))
  for (const target of shared) assert.doesNotMatch(target, /^src\/(?:large-screen|features|app)\//)
  const app = await readFile('src/large-screen/LargeScreenApp.tsx', 'utf8')
  assert.match(app, /<SharedDialogProvider renderer=\{renderLargeSharedDialog\}>/)
  assert.ok(app.indexOf('<SharedDialogProvider') < app.indexOf('<FeedbackProvider'))
})
