import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {installDom, removeDom} from './helpers/jsdom.mjs'
import {loadComponent} from './helpers/component-fixture.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {cleanup, fireEvent, render, within} = require('@testing-library/react')

const {StandardView} = await loadComponent('src/features/plugins/StandardView.tsx', {
  react: require('react'),
  './standardPages': {useStandardPages: () => [], isDetailHeader: () => false},
  './ContentList': {ContentList: () => null},
  '../../shared/ActionMenu': {ActionMenu: () => null},
  '../../shared/ListBackToTop': {ListBackToTop: () => null},
  '../../shared/ListSkeleton': {ListSkeleton: () => null},
  '../../shared/Artwork': {Artwork: () => null},
  '../../shared/icons': {
    ResourceIcon: ({owner, icon, size}) =>
      createElement('span', {
        'data-resource-icon': `${icon.kind}:${icon.id}`,
        'data-icon-owner': owner?.manifest?.id ?? '',
        'data-icon-size': size === undefined ? '' : String(size)
      })
  },
  '../../shared/useStickyState': {useStickyState: () => false},
  './standard.module.css': Object.fromEntries(
    [
      'page',
      'stack',
      'grid',
      'text',
      'expandable',
      'expandToggle',
      'field',
      'fieldLabel',
      'input',
      'tabs',
      'media',
      'cover',
      'status',
      'skeleton',
      'stickyHeader',
      'divider',
      'surface',
      'notice',
      'noticeStatus',
      'noticeIcon',
      'noticeBody',
      'noticeTitle',
      'noticeMessage',
      'noticeContent',
      'badge',
      'badgeIcon',
      'badgeLabel',
      'icon'
    ].map(name => [name, name])
  )
})

test.afterEach(cleanup)
test.after(() => removeDom(dom))

function page(models, rows, roots = [1]) {
  return {
    id: 1,
    owner: {manifest: {id: 'test.ui'}},
    declaration: {id: 'primitives', title: '基础组件', renderer: 'standard', registration: 'view'},
    inputKey: id => id,
    memory: {input: new Map()},
    status: () => ({loading: false, error: false}),
    event: async () => {},
    runtime: {
      tree: {
        roots,
        subscribe: () => () => {},
        row: id => rows[id],
        model: id => models[id]
      }
    }
  }
}

function treePage(models, rows, roots) {
  for (const [id, value] of Object.entries(models)) {
    rows[id] ??= {children: [], actions: {}}
    if (value.component === 'Text' && typeof value.props.value === 'string') {
      assert.ok(!rows[id].children.length)
    }
  }
  return page(models, rows, roots ?? [1])
}

test('Stack, Grid and Text semantic props map to layout and accessibility attributes', () => {
  const models = {
    1: {component: 'Stack', props: {direction: 'column', gap: 'large', padding: 'small', align: 'stretch', justify: 'center', wrap: true, grow: true}},
    2: {component: 'Grid', props: {columns: 3, gap: 'medium', align: 'center'}},
    3: {component: 'Grid', props: {minColumnWidth: 180, gap: 'small', align: 'end'}},
    4: {component: 'Text', props: {value: '标题', tone: 'primary', variant: 'title', weight: 'semibold', align: 'center', headingLevel: 2}},
    5: {component: 'Text', props: {value: '单行摘要', tone: 'secondary', variant: 'caption', weight: 'medium', align: 'end', lines: 2, nowrap: true}},
    6: {component: 'Text', props: {value: '12月17日', variant: 'display', semantic: 'time', accessibleLabel: '2026年12月17日 星期四'}},
    7: {component: 'Text', props: {value: '每日推荐', variant: 'eyebrow', tone: 'accent'}},
    8: {component: 'Text', props: {value: '日期标题', variant: 'display', headingLevel: 2}}
  }
  const rows = {
    1: {children: [4, 5, 6, 7, 8, 2, 3], actions: {}},
    2: {children: [], actions: {}},
    3: {children: [], actions: {}},
    4: {children: [], actions: {}},
    5: {children: [], actions: {}},
    6: {children: [], actions: {}},
    7: {children: [], actions: {}},
    8: {children: [], actions: {}}
  }
  const view = render(createElement(StandardView, {page: treePage(models, rows)}))
  const stack = view.container.querySelector('.stack')
  assert.equal(stack.getAttribute('data-direction'), 'column')
  assert.equal(stack.getAttribute('data-gap'), 'large')
  assert.equal(stack.getAttribute('data-padding'), 'small')
  assert.equal(stack.getAttribute('data-align'), 'stretch')
  assert.equal(stack.getAttribute('data-justify'), 'center')
  assert.equal(stack.getAttribute('data-wrap'), 'wrap')
  assert.equal(stack.getAttribute('data-grow'), 'true')

  const [fixed, fluid] = [...view.container.querySelectorAll('.grid')]
  assert.equal(fixed.getAttribute('data-gap'), 'medium')
  assert.equal(fixed.getAttribute('data-align'), 'center')
  assert.equal(fixed.style.getPropertyValue('--columns'), '3')
  assert.equal(fixed.hasAttribute('data-min-column'), false)
  assert.equal(fluid.getAttribute('data-gap'), 'small')
  assert.equal(fluid.getAttribute('data-align'), 'end')
  assert.equal(fluid.style.getPropertyValue('--min-column'), '180px')
  assert.equal(fluid.style.getPropertyValue('--columns'), '')

  const heading = view.container.querySelector('h2')
  assert.ok(heading)
  assert.equal(heading.textContent, '标题')
  assert.match(heading.className, /\btext\b/)
  assert.equal(heading.getAttribute('data-tone'), 'primary')
  assert.equal(heading.getAttribute('data-variant'), 'title')
  assert.equal(heading.getAttribute('data-weight'), 'semibold')
  assert.equal(heading.getAttribute('data-align'), 'center')
  assert.equal(heading.getAttribute('data-heading-level'), '2')

  const truncated = view.getByText('单行摘要')
  assert.equal(truncated.tagName, 'SPAN')
  assert.equal(truncated.getAttribute('data-tone'), 'secondary')
  assert.equal(truncated.getAttribute('data-variant'), 'caption')
  assert.equal(truncated.getAttribute('data-weight'), 'medium')
  assert.equal(truncated.getAttribute('data-align'), 'end')
  assert.equal(truncated.getAttribute('data-nowrap'), 'true')
  assert.equal(truncated.style.getPropertyValue('--standard-lines'), '2')
  assert.equal(truncated.closest('.expandable'), null)
  assert.equal(within(view.container).queryByRole('button'), null)

  const time = view.getByText('12月17日')
  assert.equal(time.tagName, 'TIME')
  assert.equal(time.getAttribute('data-variant'), 'display')
  assert.equal(time.getAttribute('data-semantic'), 'time')
  assert.equal(time.getAttribute('aria-label'), '2026年12月17日 星期四')

  const eyebrow = view.getByText('每日推荐')
  assert.equal(eyebrow.tagName, 'SPAN')
  assert.equal(eyebrow.getAttribute('data-variant'), 'eyebrow')
  assert.equal(eyebrow.getAttribute('data-tone'), 'accent')

  const displayHeading = view.getByText('日期标题')
  assert.equal(displayHeading.tagName, 'H2')
  assert.equal(displayHeading.getAttribute('data-variant'), 'display')
  assert.equal(displayHeading.getAttribute('data-heading-level'), '2')
})

test('Text variant rules precede heading-level defaults so explicit variants win the cascade', async () => {
  const styles = await readFile(new URL('../src/features/plugins/standard.module.css', import.meta.url), 'utf8')
  const headingBase = styles.indexOf('.text[data-heading-level] {')
  const display = styles.indexOf(".text[data-variant='display'] {")
  const title = styles.indexOf(".text[data-variant='title'] {")
  assert.ok(headingBase >= 0 && display > headingBase && title > headingBase)
  assert.ok(styles.includes(".text[data-heading-level='2']:not([data-variant])"))
})

test('expandable Text exposes a native toggle with car focus key and expanded state', () => {
  const scrollOwner = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight') ? HTMLElement.prototype : Element.prototype
  const clientOwner = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight') ? HTMLElement.prototype : Element.prototype
  const scroll = Object.getOwnPropertyDescriptor(scrollOwner, 'scrollHeight')
  const client = Object.getOwnPropertyDescriptor(clientOwner, 'clientHeight')
  Object.defineProperty(scrollOwner, 'scrollHeight', {
    configurable: true,
    get() {
      return this.classList?.contains('text') ? 90 : 0
    }
  })
  Object.defineProperty(clientOwner, 'clientHeight', {
    configurable: true,
    get() {
      return this.classList?.contains('text') ? 40 : 0
    }
  })
  try {
    const view = render(
      createElement(StandardView, {
        page: treePage({1: {component: 'Text', props: {value: '长文本', lines: 2}}}, {1: {children: [], actions: {}}}, [1])
      })
    )
    const toggle = within(view.container).getByRole('button', {name: '展开'})
    assert.equal(toggle.getAttribute('data-focus'), 'standard-1-expand')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    toggle.focus()
    assert.equal(document.activeElement, toggle)
    fireEvent.click(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(toggle.textContent, '收起')
    fireEvent.click(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  } finally {
    if (scroll) Object.defineProperty(scrollOwner, 'scrollHeight', scroll)
    else delete scrollOwner.scrollHeight
    if (client) Object.defineProperty(clientOwner, 'clientHeight', client)
    else delete clientOwner.clientHeight
  }
})

test('Divider and Surface render semantic separators and material surfaces', () => {
  const models = {
    1: {component: 'Stack', props: {direction: 'column', gap: 'medium'}},
    2: {component: 'Divider', props: {orientation: 'vertical'}},
    3: {component: 'Divider', props: {}},
    4: {component: 'Surface', props: {variant: 'card', padding: 'small'}},
    5: {component: 'Text', props: {value: '卡片内容'}},
    6: {component: 'Surface', props: {variant: 'plain'}},
    7: {component: 'Surface', props: {variant: 'featured'}},
    8: {component: 'Surface', props: {variant: 'group', padding: 'none'}},
    9: {component: 'Surface', props: {variant: 'inset'}},
    10: {component: 'Surface', props: {variant: 'accent'}}
  }
  const rows = {
    1: {children: [2, 3, 4, 6, 7, 8, 9, 10], actions: {}},
    2: {children: [], actions: {}},
    3: {children: [], actions: {}},
    4: {children: [5], actions: {}},
    5: {children: [], actions: {}},
    6: {children: [], actions: {}},
    7: {children: [], actions: {}},
    8: {children: [], actions: {}},
    9: {children: [], actions: {}},
    10: {children: [], actions: {}}
  }
  const view = render(createElement(StandardView, {page: treePage(models, rows)}))
  const separators = view.getAllByRole('separator')
  assert.equal(separators.length, 2)
  assert.equal(separators[0].getAttribute('aria-orientation'), 'vertical')
  assert.equal(separators[0].getAttribute('data-orientation'), 'vertical')
  assert.match(separators[0].className, /\bdivider\b/)
  assert.equal(separators[1].getAttribute('aria-orientation'), 'horizontal')
  assert.equal(separators[1].getAttribute('data-orientation'), 'horizontal')
  for (const separator of separators) assert.equal(separator.children.length, 0)

  const surfaces = [...view.container.querySelectorAll('.surface')]
  assert.equal(surfaces.length, 6)
  const [card, plain, featured, group, inset, accent] = surfaces
  assert.equal(card.getAttribute('data-variant'), 'card')
  assert.equal(card.getAttribute('data-padding'), 'small')
  assert.equal(card.getAttribute('data-material-role'), 'surface')
  assert.equal(card.getAttribute('data-surface'), 'card')
  assert.match(card.textContent, /卡片内容/)

  assert.equal(plain.getAttribute('data-variant'), 'plain')
  assert.equal(plain.getAttribute('data-padding'), null)
  assert.equal(plain.getAttribute('data-material-role'), null)
  assert.equal(plain.getAttribute('data-surface'), null)

  assert.equal(featured.getAttribute('data-variant'), 'featured')
  assert.equal(featured.getAttribute('data-padding'), 'medium')
  assert.equal(featured.getAttribute('data-material-role'), 'surface')
  assert.equal(featured.getAttribute('data-surface'), 'featured')

  assert.equal(group.getAttribute('data-variant'), 'group')
  assert.equal(group.getAttribute('data-padding'), 'none')
  assert.equal(group.getAttribute('data-material-role'), 'surface')
  assert.equal(group.getAttribute('data-surface'), 'group')

  assert.equal(inset.getAttribute('data-variant'), 'inset')
  assert.equal(inset.getAttribute('data-padding'), 'medium')
  assert.equal(inset.getAttribute('data-material-role'), null)

  assert.equal(accent.getAttribute('data-variant'), 'accent')
  assert.equal(accent.getAttribute('data-padding'), 'medium')
  assert.equal(accent.getAttribute('data-material-role'), null)
})

test('Notice renders a status region with tone, default host icons and optional content', () => {
  const models = {
    1: {component: 'Stack', props: {direction: 'column', gap: 'medium'}},
    2: {component: 'Notice', props: {tone: 'info', title: '信息', message: '检查更新'}},
    3: {component: 'Notice', props: {tone: 'success', title: '完成'}},
    4: {component: 'Notice', props: {tone: 'warning', message: '空间不足', icon: {kind: 'plugin', id: 'mark'}}},
    5: {component: 'Notice', props: {tone: 'error', title: '失败', message: '稍后重试'}},
    6: {component: 'Notice', props: {tone: 'info', title: '说明'}},
    7: {component: 'Text', props: {value: '附加说明'}},
    8: {component: 'Button', props: {label: '重试'}}
  }
  const rows = {
    1: {children: [2, 3, 4, 5, 6], actions: {}},
    2: {children: [], actions: {}},
    3: {children: [], actions: {}},
    4: {children: [], actions: {}},
    5: {children: [], actions: {}},
    6: {children: [7, 8], actions: {}},
    8: {children: [], actions: {}}
  }
  const events = []
  const testPage = treePage(models, rows)
  testPage.event = async (...args) => events.push(args)
  const view = render(createElement(StandardView, {page: testPage}))
  const notices = [...view.container.querySelectorAll('.notice')]
  assert.equal(notices.length, 5)
  for (const notice of notices) {
    assert.equal(notice.getAttribute('role'), null)
    assert.equal(notice.querySelectorAll('[role="status"]').length, 1)
  }
  assert.deepEqual(
    notices.map(notice => notice.getAttribute('data-tone')),
    ['info', 'success', 'warning', 'error', 'info']
  )
  assert.equal(notices[0].querySelector('[data-resource-icon]').getAttribute('data-resource-icon'), 'host:info')
  assert.equal(notices[0].querySelector('[data-resource-icon]').getAttribute('data-icon-size'), '18')
  assert.equal(notices[0].querySelector('.noticeIcon').getAttribute('aria-hidden'), 'true')
  assert.equal(notices[0].querySelector('.noticeTitle').textContent, '信息')
  assert.equal(notices[0].querySelector('.noticeMessage').textContent, '检查更新')

  assert.equal(notices[1].querySelector('[data-resource-icon]').getAttribute('data-resource-icon'), 'host:circle-check')
  assert.equal(notices[1].querySelector('.noticeMessage'), null)

  const custom = notices[2].querySelector('[data-resource-icon]')
  assert.equal(custom.getAttribute('data-resource-icon'), 'plugin:mark')
  assert.equal(custom.getAttribute('data-icon-owner'), 'test.ui')

  assert.equal(notices[3].querySelector('[data-resource-icon]').getAttribute('data-resource-icon'), 'host:circle-alert')
  const contentNotice = notices[4]
  const status = contentNotice.querySelector('.noticeStatus')
  assert.equal(status.getAttribute('role'), 'status')
  assert.equal(status.querySelector('.noticeTitle').textContent, '说明')
  assert.equal(status.querySelector('.noticeContent'), null)
  assert.equal(status.querySelector('button'), null)
  const content = contentNotice.querySelector('.noticeContent')
  assert.equal(content.parentElement, contentNotice)
  assert.equal(content.textContent, '附加说明重试')
  assert.equal(content.closest('[role="status"]'), null)
  const retry = within(contentNotice).getByRole('button', {name: '重试'})
  assert.equal(retry.getAttribute('data-focus'), 'standard-8')
  retry.focus()
  assert.equal(document.activeElement, retry)
  fireEvent.click(retry)
  assert.deepEqual(events, [[8, 'press', undefined]])
})

test('Badge and Icon keep labels accessible and mark decorative icons', () => {
  const models = {
    1: {component: 'Stack', props: {direction: 'row', gap: 'small'}},
    2: {component: 'Badge', props: {label: '精选', tone: 'success', variant: 'solid', icon: {kind: 'host', id: 'play'}}},
    3: {component: 'Badge', props: {label: '默认'}},
    4: {component: 'Icon', props: {icon: {kind: 'host', id: 'info'}, label: '说明', size: 'large', tone: 'secondary'}},
    5: {component: 'Icon', props: {icon: {kind: 'host', id: 'play'}, size: 'small'}},
    6: {component: 'Icon', props: {icon: {kind: 'plugin', id: 'mark'}}}
  }
  const rows = {
    1: {children: [2, 3, 4, 5, 6], actions: {}},
    2: {children: [], actions: {}},
    3: {children: [], actions: {}},
    4: {children: [], actions: {}},
    5: {children: [], actions: {}},
    6: {children: [], actions: {}}
  }
  const view = render(createElement(StandardView, {page: treePage(models, rows)}))
  const badges = [...view.container.querySelectorAll('.badge')]
  assert.equal(badges.length, 2)
  assert.equal(badges[0].getAttribute('data-tone'), 'success')
  assert.equal(badges[0].getAttribute('data-variant'), 'solid')
  assert.equal(badges[0].querySelector('.badgeLabel').textContent, '精选')
  assert.equal(badges[0].querySelector('.badgeIcon').getAttribute('aria-hidden'), 'true')
  const badgeIcon = badges[0].querySelector('[data-resource-icon]')
  assert.equal(badgeIcon.getAttribute('data-resource-icon'), 'host:play')
  assert.equal(badgeIcon.getAttribute('data-icon-size'), '14')
  assert.equal(badges[1].getAttribute('data-tone'), 'neutral')
  assert.equal(badges[1].getAttribute('data-variant'), 'soft')
  assert.equal(badges[1].querySelector('[data-resource-icon]'), null)

  const icons = [...view.container.querySelectorAll('.icon')]
  assert.equal(icons.length, 3)
  assert.equal(icons[0].getAttribute('role'), 'img')
  assert.equal(icons[0].getAttribute('aria-label'), '说明')
  assert.equal(icons[0].getAttribute('aria-hidden'), null)
  assert.equal(icons[0].getAttribute('data-size'), 'large')
  assert.equal(icons[0].getAttribute('data-tone'), 'secondary')
  assert.equal(icons[0].querySelector('[data-resource-icon]').getAttribute('data-icon-size'), '24')

  assert.equal(icons[1].getAttribute('role'), null)
  assert.equal(icons[1].getAttribute('aria-hidden'), 'true')
  assert.equal(icons[1].getAttribute('data-size'), 'small')
  assert.equal(icons[1].querySelector('[data-resource-icon]').getAttribute('data-icon-size'), '16')

  assert.equal(icons[2].getAttribute('aria-hidden'), 'true')
  assert.equal(icons[2].getAttribute('data-size'), 'medium')
  assert.equal(icons[2].querySelector('[data-resource-icon]').getAttribute('data-resource-icon'), 'plugin:mark')
  assert.equal(icons[2].querySelector('[data-resource-icon]').getAttribute('data-icon-owner'), 'test.ui')
  assert.equal(icons[2].querySelector('[data-resource-icon]').getAttribute('data-icon-size'), '20')
})
