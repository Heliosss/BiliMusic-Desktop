import {invoke} from '@tauri-apps/api/core'
import {create} from 'zustand'
import type {ViewDeclaration, StandardNode, IconReference} from '../../../packages/plugin-sdk/sdk.mjs'
import type {IconOwner} from '../../shared/icons'
import {requireRandomUuid} from '../../shared/randomUuid'
import {beginEmbeddedView, forgetEmbeddedView, useEmbeddedExtensionView} from './embeddedView'
import {PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import {failure, type PluginSession} from './context'
import type {createContentRegistry} from './contentProviders'
import {StandardSession} from './standardSession'

type Direct = {id: string; title: string; directory: string; ranked: boolean; icon?: IconReference; skeleton?: 'list'; components?: never}
type Declaration = Extract<ViewDeclaration, {renderer: 'standard'}> | Direct
type Registry = ReturnType<typeof createContentRegistry>
type ItemState = {expanded?: string; selected?: string; anchor?: number; input: Map<number, string>}
const saved = new WeakMap<PluginSession, Map<string, {memory: ItemState; state: unknown}>>()
type PageState = {loading: boolean; error: boolean}
export const useStandardPages = create<{pages: StandardPage[]}>(() => ({pages: []}))
const pages = () => useStandardPages.getState().pages
function store(pages: StandardPage[]) {
  useStandardPages.setState({pages})
}
function validIcon(owner: IconOwner, icon?: IconReference) {
  return !icon || icon.kind === 'host' || Boolean(owner.iconDocuments?.[icon.id] && owner.manifest.contributes?.icons?.some(it => it.id === icon.id))
}

export class StandardPage {
  readonly id = requireRandomUuid()
  readonly runtime: StandardSession
  readonly status = create<PageState>(() => ({loading: true, error: false}))
  readonly memory: ItemState = {input: new Map()}
  private alive = true
  private active = true
  private opened = false
  private initial: unknown
  private version = 0
  private latest: unknown
  private undeclared = new Set<string>()
  constructor(
    readonly session: PluginSession,
    readonly declaration: Declaration,
    readonly owner: IconOwner,
    private registry: Registry
  ) {
    const prior = saved.get(session)?.get(declaration.id)
    if (prior) {
      this.memory = prior.memory
      this.latest = prior.state
      saved.get(session)?.delete(declaration.id)
    }
    session.signal.addEventListener('abort', this.dispose, {once: true})
    this.runtime = new StandardSession(
      this.id,
      node => this.allowed(node),
      message => this.call(message),
      () => this.check()
    )
  }
  private dispose = () => this.destroy()
  get source() {
    return this.registry.forPlugin(this.session.manifest.id)
  }
  private call<T>(message: Record<string, unknown>): Promise<T> {
    return invoke<T>('extension_standard_view', {instance: this.session.instance, id: this.declaration.id, page: this.id, message})
  }
  check() {
    this.session.check()
    if (!this.alive) failure('stale_context', '页面已关闭')
  }
  remember(key: 'expanded' | 'selected', value?: string) {
    this.memory[key] = value
  }
  get visible() {
    return this.alive && this.active
  }
  play(snapshot: import('./content').Snapshot, id: string) {
    if (!this.visible || !this.registry.actions?.play) return false
    if (!this.session.grants.some(grant => grant.name === 'player.control')) return false
    void this.registry.actions.play(this.session, snapshot, id, this.declaration.title).catch(() => {
      if (this.visible) this.fail()
    })
    return true
  }
  bind(snapshot: import('./content').Snapshot, id: string, track: import('../../domain/track').Track) {
    this.registry.actions?.select?.(this.session, snapshot, id, track)
  }
  get canSelect() {
    return this.session.grants.some(grant => grant.name === 'catalog.search')
  }
  private reportUndeclared(component: string) {
    if (this.undeclared.has(component)) return
    this.undeclared.add(component)
    console.warn('BiliMusic: plugin.standard.undeclared_component', {
      plugin: this.session.manifest.id,
      version: this.session.manifest.version,
      viewId: this.declaration.id,
      component
    })
  }
  private allowed(node: StandardNode) {
    this.check()
    const {components} = this.declaration
    if (components && !components.includes(node.component)) {
      this.reportUndeclared(node.component)
      throw new PluginError('invalid_argument', `组件 ${node.component} 未在 manifest.components 中声明（视图 ${this.declaration.id}）`)
    }
    switch (node.component) {
      case 'VideoPicker':
        return this.canSelect && !this.source.signal.aborted
      case 'TrackList':
      case 'TrackRow':
        return !this.source.signal.aborted
      case 'Artwork':
        this.session.artworkSource(node.props.artwork, this.id)
        return true
      case 'Button':
        return validIcon(this.owner, node.props.icon)
      case 'Menu':
        return node.props.items.every(item => validIcon(this.owner, item.icon))
      default:
        return true
    }
  }
  async show(initial: unknown) {
    this.active = true
    if ('directory' in this.declaration) {
      this.status.setState({loading: false, error: false})
      return
    }
    ++this.version
    if (initial !== undefined) this.latest = initial
    this.initial = this.latest
    try {
      if (!this.opened) await this.runtime.open(this.initial)
      else if (initial !== undefined) await this.runtime.update(initial)
      this.opened = true
      this.check()
      this.status.setState({loading: false, error: false})
    } catch {
      this.fail()
    }
  }
  private fail() {
    if (this.alive) this.status.setState({loading: false, error: true})
  }
  async retry() {
    if (!this.opened && !this.runtime.tree.incomplete) return this.show(this.initial)
    try {
      await this.runtime.retry()
      this.opened = true
      this.check()
      this.status.setState({loading: false, error: false})
    } catch {
      this.fail()
    }
  }
  async event(node: number, event: string, value?: unknown, entry?: string) {
    if (!this.visible || !this.runtime.tree.row(node)?.actions[event]) return
    try {
      const revision = event === 'range' ? this.version : ++this.version
      const result = await this.runtime.event(node, event, value, entry)
      if (result == null || !this.visible || revision !== this.version) return
      const request = typeof result === 'string' ? {action: result} : (result as {action?: unknown; payload?: unknown})
      if (typeof request.action !== 'string') return
      this.check()
      const state = await this.call({kind: 'dispatch', action: request.action, payload: 'payload' in request ? request.payload : null, event, entry})
      if (state != null && this.visible && revision === this.version) {
        this.latest = state
        await this.runtime.update(state)
      }
    } catch (error) {
      if ((error as {code?: string})?.code !== 'stale_context') this.fail()
    }
  }
  suspend = () => {
    this.active = false
    ++this.version
    const hidden = pages().filter(page => !page.active)
    for (const old of hidden.slice(2)) old.destroy(true)
  }
  destroy(retain = false) {
    if (!this.alive) return
    this.alive = false
    this.session.signal.removeEventListener('abort', this.dispose)
    if (retain && this.opened) {
      const records = saved.get(this.session) ?? new Map<string, {memory: ItemState; state: unknown}>()
      records.set(this.declaration.id, {memory: {...this.memory, input: new Map(this.memory.input)}, state: this.latest})
      if (records.size > 12) records.delete(records.keys().next().value!)
      saved.set(this.session, records)
    }
    store(pages().filter(item => item !== this))
    forgetEmbeddedView(this.session.instance, this.id)
    this.session.closeView(this.id)
    this.memory.input.clear()
    if ('directory' in this.declaration) this.runtime.tree.close()
    else void this.runtime.close().catch(() => undefined)
  }
}

export function findStandard(session: PluginSession, id: unknown) {
  return pages().find(page => page.session === session && page.id === id)
}
export function discardStandard(session: PluginSession) {
  saved.delete(session)
  for (const page of pages()) if (page.session === session) page.destroy()
}

function sameTarget(a: Declaration, b: Declaration) {
  if ('directory' in a) return 'directory' in b && a.directory === b.directory && a.ranked === b.ranked
  return !('directory' in b)
}

export function openStandard(session: PluginSession, declaration: Declaration, owner: IconOwner, registry: Registry, initial: unknown) {
  session.grant('views.open')
  if ('directory' in declaration) {
    registry.forPlugin(session.manifest.id)
    const scope = session.grant('views.open').scope as {renderers?: unknown}
    if (!Array.isArray(scope?.renderers) || !scope.renderers.includes('standard')) failure('permission_denied', '未授权标准页面')
  }
  const existing = pages().find(page => page.session === session && page.declaration.id === declaration.id && sameTarget(page.declaration, declaration))
  const page = existing ?? new StandardPage(session, declaration, owner, registry)
  store([page, ...pages().filter(it => it !== page)])
  const active = useEmbeddedExtensionView.getState().current
  if (active?.view !== page.id) {
    const decoration = declaration.icon ? {plugin: owner.manifest.id, icon: declaration.icon} : undefined
    const attach = beginEmbeddedView({instance: session.instance, title: declaration.title, decoration})
    if (!attach({instance: session.instance, view: page.id, title: declaration.title, standard: page.suspend})) {
      page.destroy()
      failure('cancelled', '页面已切换')
    }
  }
  // Return the handle before the worker finishes the command that opened it.
  void page.show(initial)
  return page.id
}
