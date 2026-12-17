import {Activity, memo, useCallback, useSyncExternalStore, useRef, useLayoutEffect, useState, type CSSProperties, type ReactNode} from 'react'
import {ActionMenu} from '../../shared/ActionMenu'
import {ListBackToTop} from '../../shared/ListBackToTop'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {Artwork} from '../../shared/Artwork'
import {ResourceIcon} from '../../shared/icons'
import {useStickyState} from '../../shared/useStickyState'
import {isDetailHeader, useStandardPages, type StandardPage} from './standardPages'
import {ContentList} from './ContentList'
import type {IconReference, StandardNode} from '../../../packages/plugin-sdk/sdk.mjs'
import css from './standard.module.css'

type PropsOf<C extends StandardNode['component']> = Extract<StandardNode, {component: C}>['props']

type TextModel = PropsOf<'Text'>
type TextViewAttributes = {
  className: string
  'data-tone'?: NonNullable<TextModel['tone']>
  'data-variant'?: NonNullable<TextModel['variant']>
  'data-weight'?: NonNullable<TextModel['weight']>
  'data-align'?: NonNullable<TextModel['align']>
  'data-nowrap'?: boolean
  'data-heading-level'?: number
  'data-semantic'?: NonNullable<TextModel['semantic']>
  'aria-label'?: string
  'data-expanded'?: boolean
}
type TextTag = 'time' | 'h2' | 'h3' | 'h4' | 'span'
function textTag(model: Pick<TextModel, 'semantic' | 'headingLevel'>): TextTag {
  if (model.semantic === 'time') return 'time'
  switch (model.headingLevel) {
    case 2:
      return 'h2'
    case 3:
      return 'h3'
    case 4:
      return 'h4'
    default:
      return 'span'
  }
}
function textAttributes(model: Omit<TextModel, 'value' | 'lines'>, expanded?: boolean): TextViewAttributes {
  return {
    className: css.text,
    'data-tone': model.tone,
    'data-variant': model.variant,
    'data-weight': model.weight,
    'data-align': model.align,
    'data-nowrap': model.nowrap || undefined,
    'data-heading-level': model.headingLevel,
    'data-semantic': model.semantic,
    'aria-label': model.accessibleLabel,
    'data-expanded': expanded || undefined
  }
}
function useTextOverflow(ref: {current: HTMLElement | null}, collapsible: boolean, expanded: boolean, value: string, lines: number | undefined) {
  const [overflow, setOverflow] = useState(false)
  useLayoutEffect(() => {
    const node = ref.current
    if (!collapsible || !node) {
      setOverflow(false)
      return
    }
    const measure = () => {
      if (expanded) return
      setOverflow(node.scrollHeight > node.clientHeight + 2)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [collapsible, expanded, lines, ref, value])
  return overflow
}
function TextView({tag, attributes, style, value, textRef}: Readonly<{tag: TextTag; attributes: TextViewAttributes; style: CSSProperties; value: string; textRef?: (node: HTMLElement | null) => void}>) {
  switch (tag) {
    case 'h2':
      return (
        <h2 ref={textRef} {...attributes} style={style}>
          {value}
        </h2>
      )
    case 'h3':
      return (
        <h3 ref={textRef} {...attributes} style={style}>
          {value}
        </h3>
      )
    case 'h4':
      return (
        <h4 ref={textRef} {...attributes} style={style}>
          {value}
        </h4>
      )
    case 'time':
      return (
        <time ref={textRef} {...attributes} style={style}>
          {value}
        </time>
      )
    default:
      return (
        <span ref={textRef} {...attributes} style={style}>
          {value}
        </span>
      )
  }
}
function ExpandableText({value, tone, lines, variant, weight, align, nowrap, headingLevel, semantic, accessibleLabel, focus}: Readonly<TextModel & {focus?: string}>) {
  const textRef = useRef<HTMLElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [prevValue, setPrevValue] = useState(value)
  if (prevValue !== value) {
    setPrevValue(value)
    setExpanded(false)
  }
  const collapsible = !nowrap && typeof lines === 'number' && lines >= 2
  const overflow = useTextOverflow(textRef, collapsible, expanded, value, lines)
  const attributes = textAttributes({tone, variant, weight, align, nowrap, headingLevel, semantic, accessibleLabel})
  const style = {'--standard-lines': collapsible && expanded ? 'unset' : lines} as CSSProperties
  const tag = textTag({semantic, headingLevel})
  if (!collapsible) return <TextView tag={tag} attributes={attributes} style={style} value={value} />
  const ref = (node: HTMLElement | null) => {
    textRef.current = node
  }
  const body = (
    <>
      <TextView tag={tag} attributes={{...attributes, 'data-expanded': expanded || undefined}} style={style} value={value} textRef={ref} />
      {(overflow || expanded) && (
        <button type="button" className={css.expandToggle} data-focus={focus ? focus + '-expand' : undefined} aria-expanded={expanded} onMouseDown={event => event.preventDefault()} onClick={() => setExpanded(current => !current)}>
          {expanded ? '收起' : '展开'}
        </button>
      )}
    </>
  )
  return headingLevel ? <div className={css.expandable}>{body}</div> : <span className={css.expandable}>{body}</span>
}

function StandardInput({page, id, focus, props}: Readonly<{page: StandardPage; id: number; focus: string; props: {label: string; value: string; placeholder?: string; disabled?: boolean; labelPosition?: 'hidden' | 'above'}}>) {
  const key = page.inputKey(id, props.label)
  const above = props.labelPosition === 'above'
  const inputRef = useRef<HTMLInputElement>(null)
  const lastProp = useRef(props.value)
  useLayoutEffect(() => {
    if (lastProp.current === props.value) return
    lastProp.current = props.value
    if (inputRef.current && inputRef.current.value !== props.value) {
      inputRef.current.value = props.value
    }
    page.memory.input.set(key, props.value)
  }, [key, page.memory.input, props.value])
  const emit = (event: string, data?: unknown) => void page.event(id, event, data)
  const input = (
    <input
      ref={inputRef}
      className={css.input}
      data-material-role="control"
      aria-label={above ? undefined : props.label}
      data-focus={focus}
      disabled={props.disabled}
      placeholder={props.placeholder}
      defaultValue={page.memory.input.get(key) ?? props.value}
      onChange={event => {
        page.memory.input.set(key, event.target.value)
        emit('input', event.target.value)
      }}
      onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) emit('submit', event.currentTarget.value)
      }}
    />
  )
  if (!above) return input
  return (
    <label className={css.field}>
      <span className={css.fieldLabel}>{props.label}</span>
      {input}
    </label>
  )
}

const noticeIcons: Readonly<Record<'info' | 'success' | 'warning' | 'error', IconReference>> = {
  info: {kind: 'host', id: 'info'},
  success: {kind: 'host', id: 'circle-check'},
  warning: {kind: 'host', id: 'triangle-alert'},
  error: {kind: 'host', id: 'circle-alert'}
}
type Target = {page: StandardPage; id: number}
function wrapMode(wrap: boolean | undefined) {
  if (wrap === undefined) return undefined
  return wrap ? 'wrap' : 'nowrap'
}
function StackView({props, children}: Readonly<{props: PropsOf<'Stack'>; children: ReactNode}>) {
  return (
    <div className={css.stack} data-direction={props.direction} data-gap={props.gap} data-padding={props.padding} data-align={props.align} data-justify={props.justify} data-wrap={wrapMode(props.wrap)} data-grow={props.grow || undefined}>
      {children}
    </div>
  )
}
function DividerView({orientation}: Readonly<{orientation: PropsOf<'Divider'>['orientation']}>) {
  const resolved = orientation ?? 'horizontal'
  return <div role="separator" aria-orientation={resolved} className={css.divider} data-orientation={resolved} />
}
function surfaceMaterial(variant: string) {
  return variant === 'card' || variant === 'group' || variant === 'featured'
}
function surfacePadding(padding: PropsOf<'Surface'>['padding'], variant: string) {
  if (padding !== undefined) return padding
  if (variant === 'plain') return undefined
  return 'medium'
}
function SurfaceView({props, children}: Readonly<{props: PropsOf<'Surface'>; children: ReactNode}>) {
  const variant = props.variant ?? 'plain'
  const material = surfaceMaterial(variant)
  return (
    <div className={css.surface} data-variant={variant} data-padding={surfacePadding(props.padding, variant)} data-material-role={material ? 'surface' : undefined} data-surface={material ? variant : undefined}>
      {children}
    </div>
  )
}
function NoticeView({page, props, nodes}: Readonly<{page: StandardPage; props: PropsOf<'Notice'>; nodes: readonly number[]}>) {
  const icon = props.icon ?? noticeIcons[props.tone]
  return (
    <div className={css.notice} data-tone={props.tone}>
      <div className={css.noticeStatus} role="status">
        <span className={css.noticeIcon} aria-hidden="true">
          <ResourceIcon owner={page.owner} icon={icon} size={18} />
        </span>
        <div className={css.noticeBody}>
          {props.title && <strong className={css.noticeTitle}>{props.title}</strong>}
          {props.message && <p className={css.noticeMessage}>{props.message}</p>}
        </div>
      </div>
      {nodes.length > 0 && (
        <div className={css.noticeContent}>
          {nodes.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </div>
      )}
    </div>
  )
}
function BadgeView({page, props}: Readonly<{page: StandardPage; props: PropsOf<'Badge'>}>) {
  return (
    <span className={css.badge} data-tone={props.tone ?? 'neutral'} data-variant={props.variant ?? 'soft'}>
      {props.icon && (
        <span className={css.badgeIcon} aria-hidden="true">
          <ResourceIcon owner={page.owner} icon={props.icon} size={14} />
        </span>
      )}
      <span className={css.badgeLabel}>{props.label}</span>
    </span>
  )
}
function iconPixelSize(size: PropsOf<'Icon'>['size']) {
  if (size === 'small') return 16
  if (size === 'large') return 24
  return 20
}
function IconView({page, props}: Readonly<{page: StandardPage; props: PropsOf<'Icon'>}>) {
  const labeled = Boolean(props.label)
  return (
    <span className={css.icon} data-tone={props.tone} data-size={props.size ?? 'medium'} role={labeled ? 'img' : undefined} aria-label={props.label} aria-hidden={labeled ? undefined : true}>
      <ResourceIcon owner={page.owner} icon={props.icon} size={iconPixelSize(props.size)} />
    </span>
  )
}
function Frame({page, id}: Readonly<Target>) {
  const tree = page.runtime.tree
  const row = useSyncExternalStore(
    useCallback(fn => tree.subscribe(id, fn), [tree, id]),
    () => tree.row(id)
  )
  const value = tree.model(id)
  if (!row || !value) return null
  const emit = (event: string, data?: unknown) => void page.event(id, event, data)
  const focus = 'standard-' + id
  switch (value.component) {
    case 'Stack':
      return (
        <StackView props={value.props}>
          {row.children.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </StackView>
      )
    case 'Grid': {
      const min = 'minColumnWidth' in value.props ? value.props.minColumnWidth : undefined
      const columns = 'columns' in value.props ? value.props.columns : undefined
      return (
        <div className={css.grid} data-gap={value.props.gap} data-align={value.props.align} data-min-column={min} style={(min ? {'--min-column': `${min}px`} : {'--columns': columns}) as unknown as CSSProperties}>
          {row.children.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </div>
      )
    }
    case 'Text':
      return <ExpandableText {...value.props} focus={focus} />
    case 'Divider':
      return <DividerView orientation={value.props.orientation} />
    case 'Surface':
      return (
        <SurfaceView props={value.props}>
          {row.children.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </SurfaceView>
      )
    case 'Notice':
      return <NoticeView page={page} props={value.props} nodes={row.children} />
    case 'Badge':
      return <BadgeView page={page} props={value.props} />
    case 'Icon':
      return <IconView page={page} props={value.props} />
    case 'Button':
      return (
        <button type="button" data-material-role={value.props.tone === 'secondary' ? 'control' : undefined} className={value.props.tone === 'secondary' ? 'ui-btn ui-btn-ghost' : 'ui-btn'} data-focus={focus} data-tone={value.props.tone} disabled={value.props.disabled} onClick={() => emit('press')}>
          {value.props.icon && <ResourceIcon owner={page.owner} icon={value.props.icon} />}
          {value.props.label}
        </button>
      )
    case 'Input':
      return <StandardInput page={page} id={id} focus={focus} props={value.props} />
    case 'Tabs':
      return (
        <div role="group" className={css.tabs} data-material-role="surface" data-surface="group" data-compact={value.props.items.every(item => Array.from(item.label).length <= 2) || undefined}>
          {value.props.items.map(item => (
            <button type="button" data-material-role="control" key={item.id} data-focus={focus + '-' + item.id} className="ui-btn ui-btn-ghost" aria-pressed={value.props.selected === item.id} onClick={() => emit('change', item.id)}>
              {item.label}
            </button>
          ))}
        </div>
      )
    case 'Artwork':
      return (
        <span className={css.media} data-shape={value.props.shape} role="img" aria-label={value.props.label}>
          <Artwork className={css.cover} resource={page.session.artworkRequest(value.props.artwork, {kind: 'page', id: page.id})} />
        </span>
      )
    case 'TrackList':
    case 'TrackRow':
    case 'VideoPicker':
      return <ContentList key={value.props.snapshot} page={page} id={id} model={value} />
    case 'Menu':
      return (
        <ActionMenu label={value.props.label} sheet>
          {close =>
            value.props.items.map(item => (
              <button
                type="button"
                key={item.id}
                className="ui-btn ui-btn-ghost"
                data-focus={focus + '-' + item.id}
                disabled={item.disabled}
                onClick={() => {
                  close()
                  emit('select', item.id)
                }}
              >
                {item.icon && <ResourceIcon owner={page.owner} icon={item.icon} />}
                {item.label}
              </button>
            ))
          }
        </ActionMenu>
      )
    case 'Skeleton':
      return <Skeleton variant={value.props.variant} rows={value.props.rows} />
    case 'Status':
      if (value.props.state === 'loading') return <Skeleton variant={page.declaration.skeleton} />
      return (
        <div role="status" className={css.status}>
          {value.props.message}
          {row.actions.retry && (
            <button type="button" data-focus={focus} className="ui-btn" onClick={() => emit('retry')}>
              重试
            </button>
          )}
          {row.actions.refresh && (
            <button type="button" data-focus={focus + '-refresh'} className="ui-btn" onClick={() => emit('refresh')}>
              刷新
            </button>
          )}
        </div>
      )
  }
}
const NodeView = memo(Frame)
function Skeleton({variant, rows}: Readonly<{variant?: string; rows?: number}>) {
  if (!rows && variant !== 'grid') return <ListSkeleton label="加载中" immediate wide={variant === 'detail'} />
  return (
    <div className={css.skeleton} data-variant={variant} role="status" aria-label="加载中">
      {Array.from({length: rows ?? 6}, (_, i) => (
        <span key={i} />
      ))}
    </div>
  )
}

function stickyLeadCount(tree: StandardPage['runtime']['tree'], roots: readonly number[], detail: boolean): number {
  if (detail || roots.length < 2) return 0
  let count = 0
  let hasTabs = false
  while (count < roots.length) {
    const model = tree.model(roots[count])
    if (!model) break
    if (model.component === 'Tabs') {
      hasTabs = true
      count++
      continue
    }
    if (model.component === 'Input' || (model.component === 'Stack' && model.props.direction === 'row')) {
      count++
      continue
    }
    break
  }
  return hasTabs && count < roots.length ? count : 0
}

export function StandardView({page, active = true}: Readonly<{page: StandardPage; active?: boolean}>) {
  const tree = page.runtime.tree
  const {loading, error, route} = page.status()
  const host = useRef<HTMLDivElement>(null)
  const stickyRef = useRef<HTMLDivElement>(null)
  const roots = useSyncExternalStore(
    useCallback(fn => tree.subscribe(0, fn), [tree]),
    () => tree.roots
  )
  const nested = page.hasParent
  // The header can change via a descendant patch with an unchanged root list.
  const detail = useSyncExternalStore(
    useCallback(fn => (nested ? tree.subscribe('commit', fn) : () => {}), [tree, nested]),
    () => isDetailHeader(tree, nested)
  )
  const stickyCount = stickyLeadCount(tree, roots, detail)
  useStickyState(stickyRef, active && stickyCount > 0)
  const stickyRoots = stickyCount > 0 ? roots.slice(0, stickyCount) : []
  const bodyRoots = stickyCount > 0 ? roots.slice(stickyCount) : roots
  useLayoutEffect(() => {
    const target = host.current
    if (!target) return
    const memory = page.memory
    const anchor = memory.anchor ?? 0
    // Virtual rows mount a short measuring window first. Its initial height
    // can clamp a deep anchor, and its first scroll event must not erase it.
    target.scrollTop = anchor
    const remember = () => {
      memory.anchor = target.scrollTop
    }
    const attach = () => {
      target.scrollTop = anchor
      target.addEventListener('scroll', remember, {passive: true})
    }
    let cancelled = false
    if (anchor) void Promise.resolve().then(() => !cancelled && attach())
    else attach()
    return () => {
      cancelled = true
      target.removeEventListener('scroll', remember)
    }
  }, [page, loading, route])
  return (
    <div className={'stage-scroll ' + css.page} ref={host} data-material-role="canvas" data-detail-header={detail || undefined} data-virtual-scroll="" aria-label={page.declaration.title} aria-busy={loading}>
      {loading && <Skeleton variant={page.declaration.skeleton} />}
      {error && (
        <div className={css.status} role="alert">
          页面更新失败
          <button type="button" className="ui-btn" data-focus="standard-retry" onClick={() => void page.retry()}>
            重试
          </button>
        </div>
      )}
      {'directory' in page.declaration && <ContentList page={page} id={0} model={{component: 'TrackList', props: {snapshot: page.declaration.directory, ranked: page.declaration.ranked}}} />}
      {stickyRoots.length > 0 && (
        <div ref={stickyRef} className={'standard-sticky-header ' + css.stickyHeader}>
          {stickyRoots.map(id => (
            <NodeView key={route + '-' + id} page={page} id={id} />
          ))}
        </div>
      )}
      {bodyRoots.map(id => (
        <NodeView key={route + '-' + id} page={page} id={id} />
      ))}
      {active && !loading && (roots.length > 0 || 'directory' in page.declaration) && <ListBackToTop />}
    </div>
  )
}
export function StandardOutlet({current}: Readonly<{current?: string}>) {
  const pages = useStandardPages(state => state.pages)
  return pages.map(page => (
    <Activity key={page.id} mode={page.id === current ? 'visible' : 'hidden'}>
      <StandardView page={page} active={page.id === current} />
    </Activity>
  ))
}
