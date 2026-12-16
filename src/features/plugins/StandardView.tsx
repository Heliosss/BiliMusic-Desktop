import {Activity, memo, useCallback, useSyncExternalStore, useRef, useLayoutEffect, useState, type CSSProperties} from 'react'
import {ActionMenu} from '../../shared/ActionMenu'
import {ListBackToTop} from '../../shared/ListBackToTop'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {Artwork} from '../../shared/Artwork'
import {ResourceIcon} from '../../shared/icons'
import {useStickyState} from '../../shared/useStickyState'
import {isDetailHeader, useStandardPages, type StandardPage} from './standardPages'
import {ContentList} from './ContentList'
import css from './standard.module.css'

type TextModel = {
  value: string
  tone?: string
  lines?: number
  variant?: 'body' | 'caption' | 'label' | 'title' | 'heading'
  weight?: 'normal' | 'medium' | 'semibold' | 'bold'
  align?: 'start' | 'center' | 'end'
  nowrap?: boolean
  headingLevel?: number
}
function ExpandableText({value, tone, lines, variant, weight, align, nowrap, headingLevel, focus}: Readonly<TextModel & {focus?: string}>) {
  const textRef = useRef<HTMLElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflow, setOverflow] = useState(false)
  const [prevValue, setPrevValue] = useState(value)
  if (prevValue !== value) {
    setPrevValue(value)
    setExpanded(false)
  }
  const collapsible = !nowrap && typeof lines === 'number' && lines >= 2
  useLayoutEffect(() => {
    const node = textRef.current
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
  }, [collapsible, expanded, lines, value])
  const attributes = {
    className: css.text,
    'data-tone': tone,
    'data-variant': variant,
    'data-weight': weight,
    'data-align': align,
    'data-nowrap': nowrap || undefined,
    'data-heading-level': headingLevel
  }
  const style = {'--standard-lines': collapsible && expanded ? 'unset' : lines} as CSSProperties
  if (!collapsible) {
    return headingLevel === 2 ? (
      <h2 {...attributes} style={style}>
        {value}
      </h2>
    ) : headingLevel === 3 ? (
      <h3 {...attributes} style={style}>
        {value}
      </h3>
    ) : headingLevel === 4 ? (
      <h4 {...attributes} style={style}>
        {value}
      </h4>
    ) : (
      <span {...attributes} style={style}>
        {value}
      </span>
    )
  }
  const shared = {...attributes, 'data-expanded': expanded || undefined, style}
  const ref = (node: HTMLElement | null) => {
    textRef.current = node
  }
  const text =
    headingLevel === 2 ? (
      <h2 ref={ref} {...shared}>
        {value}
      </h2>
    ) : headingLevel === 3 ? (
      <h3 ref={ref} {...shared}>
        {value}
      </h3>
    ) : headingLevel === 4 ? (
      <h4 ref={ref} {...shared}>
        {value}
      </h4>
    ) : (
      <span ref={ref} {...shared}>
        {value}
      </span>
    )
  const body = (
    <>
      {text}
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

const noticeIcons: Readonly<Record<'info' | 'success' | 'warning' | 'error', {kind: 'host'; id: string}>> = {
  info: {kind: 'host', id: 'info'},
  success: {kind: 'host', id: 'circle-check'},
  warning: {kind: 'host', id: 'triangle-alert'},
  error: {kind: 'host', id: 'circle-alert'}
}
type Target = {page: StandardPage; id: number}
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
        <div
          className={css.stack}
          data-direction={value.props.direction}
          data-gap={value.props.gap}
          data-padding={value.props.padding}
          data-align={value.props.align}
          data-justify={value.props.justify}
          data-wrap={value.props.wrap === undefined ? undefined : value.props.wrap ? 'wrap' : 'nowrap'}
          data-grow={value.props.grow || undefined}
        >
          {row.children.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </div>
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
    case 'Divider': {
      const orientation = value.props.orientation ?? 'horizontal'
      return <div role="separator" aria-orientation={orientation} className={css.divider} data-orientation={orientation} />
    }
    case 'Surface': {
      const variant = value.props.variant ?? 'plain'
      const padded = variant !== 'plain'
      const material = variant === 'card' || variant === 'group' || variant === 'featured'
      return (
        <div className={css.surface} data-variant={variant} data-padding={value.props.padding ?? (padded ? 'medium' : undefined)} data-material-role={material ? 'surface' : undefined} data-surface={material ? variant : undefined}>
          {row.children.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </div>
      )
    }
    case 'Notice': {
      const icon = value.props.icon ?? noticeIcons[value.props.tone]
      return (
        <div className={css.notice} data-tone={value.props.tone} role={value.props.tone === 'error' ? 'alert' : 'note'}>
          <span className={css.noticeIcon} aria-hidden="true">
            <ResourceIcon owner={page.owner} icon={icon} size={18} />
          </span>
          <div className={css.noticeBody}>
            {value.props.title && <strong className={css.noticeTitle}>{value.props.title}</strong>}
            {value.props.message && <p className={css.noticeMessage}>{value.props.message}</p>}
            {row.children.length > 0 && (
              <div className={css.noticeContent}>
                {row.children.map(node => (
                  <NodeView key={node} page={page} id={node} />
                ))}
              </div>
            )}
          </div>
        </div>
      )
    }
    case 'Badge':
      return (
        <span className={css.badge} data-tone={value.props.tone ?? 'neutral'} data-variant={value.props.variant ?? 'soft'}>
          {value.props.icon && (
            <span className={css.badgeIcon} aria-hidden="true">
              <ResourceIcon owner={page.owner} icon={value.props.icon} size={14} />
            </span>
          )}
          <span className={css.badgeLabel}>{value.props.label}</span>
        </span>
      )
    case 'Icon': {
      const size = value.props.size === 'small' ? 16 : value.props.size === 'large' ? 24 : 20
      return (
        <span className={css.icon} data-tone={value.props.tone} data-size={value.props.size ?? 'medium'} role={value.props.label ? 'img' : undefined} aria-label={value.props.label} aria-hidden={value.props.label ? undefined : true}>
          <ResourceIcon owner={page.owner} icon={value.props.icon} size={size} />
        </span>
      )
    }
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
