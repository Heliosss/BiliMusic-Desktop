import {PluginError} from './contract.mjs'

export const MATERIAL_MIN_APP = '0.6.2'
export const surfaceRoles = ['surface.featured', 'surface.card', 'surface.group', 'surface.tile'] as const
export const materialRoles = ['canvas', 'surface', ...surfaceRoles, 'chrome', 'chrome.header', 'chrome.sidebar', 'chrome.playback', 'chrome.navigation', 'overlay', 'row', 'control'] as const
export const materialStates = ['hovered', 'pressed', 'selected', 'disabled'] as const
type Role = (typeof materialRoles)[number]
type State = (typeof materialStates)[number]
export type MaterialTarget = Role | `${'row' | 'control' | 'surface'}.${State}`
export type MaterialColor = string | {mix: readonly [string, string, number]}
type Paint = {color: MaterialColor; alpha?: number}
type Fill = ({type: 'solid'} & Paint) | {type: 'linear' | 'radial'; angle?: number; stops: readonly (Paint & {at: number})[]}
export type MaterialPaint = {
  glass?: {rim: number; refraction?: boolean}
  opacity?: number
  radius?: number
  blur?: number
  fill?: readonly Fill[]
  stroke?: Paint & {edge?: 'inside'; width: number}
  divider?: Paint & {width: number}
  shadow?: readonly (Paint & {x: number; y: number; blur: number; inset?: boolean})[]
}
type BaseRecipe = MaterialPaint & {use?: string}
export type MaterialRecipe = BaseRecipe & {light?: BaseRecipe; dark?: BaseRecipe}
export type MaterialLibrary = {
  values?: Record<string, string | number>
  recipes?: Record<string, MaterialRecipe>
  bindings?: Partial<Record<MaterialTarget, string | MaterialRecipe>>
}
export type MaterialPlan = Partial<Record<MaterialTarget, MaterialPaint>>
type Data = Record<string, unknown>
function fail(message: string): never {
  throw new PluginError('invalid_argument', 'Invalid plugin theme document: ' + message)
}
function record(value: unknown): value is Data {
  return !!value && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}
function keys(value: unknown, allowed: readonly string[], where: string): asserts value is Data {
  if (!record(value) || !Object.keys(value).length || Object.keys(value).some(key => !allowed.includes(key))) fail(where)
}
function range(n: unknown, max: number, min = 0): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max
}
function color(v: unknown): v is string {
  return typeof v === 'string' && (/^#[\da-f]{6}$/i.test(v) || ['surface', 'surfaceRaised', 'background', 'accent', 'textPrimary', 'textMuted'].includes(v))
}
function paint(v: Data) {
  const c = v.color
  if (!color(c)) {
    keys(c, ['mix'], 'color')
    const mix = c.mix
    if (!Array.isArray(mix) || mix.length !== 3 || !color(mix[0]) || !color(mix[1]) || !range(mix[2], 1)) fail('mix')
  }
  if ('alpha' in v && !range(v.alpha, 1)) fail('alpha')
}
const attributes = ['glass', 'opacity', 'radius', 'blur', 'fill', 'stroke', 'divider', 'shadow']

function stroke(item: unknown, name: string) {
  keys(item, name === 'stroke' ? ['color', 'alpha', 'width', 'edge'] : ['color', 'alpha', 'width'], name)
  if (!range(item.width, 2) || ('edge' in item && item.edge !== 'inside')) fail(name)
  paint(item)
  return 1
}
function shadowCost(item: unknown) {
  if (!Array.isArray(item) || item.length > 2) fail('shadow')
  for (const s of item) {
    keys(s, ['color', 'alpha', 'inset', 'x', 'y', 'blur'], 'shadow')
    if (!range(s.x, 16, -16) || !range(s.y, 16, -16) || !range(s.blur, 32) || ('inset' in s && typeof s.inset !== 'boolean')) fail('shadow')
    paint(s)
  }
  return item.length
}
function fillCost(layer: unknown): number {
  if (record(layer) && layer.type === 'solid') {
    keys(layer, ['type', 'color', 'alpha'], 'solid')
    paint(layer)
    return 1
  }
  keys(layer, ['type', 'angle', 'stops'], 'gradient')
  if (layer.type !== 'linear' && layer.type !== 'radial') fail('gradient')
  if ('angle' in layer && (layer.type !== 'linear' || !range(layer.angle, 360))) fail('gradient')
  const stops = layer.stops
  if (!Array.isArray(stops) || stops.length < 2 || stops.length > 8) fail('stops')
  let last = -1
  for (const stop of stops) {
    keys(stop, ['at', 'color', 'alpha'], 'stop')
    if (!range(stop.at, 1) || stop.at <= last) fail('stop position')
    last = stop.at
    paint(stop)
  }
  return stops.length
}
function fieldCost(name: string, item: unknown): number {
  switch (name) {
    case 'glass':
      keys(item, ['rim', 'refraction'], 'glass')
      if (!range(item.rim, 1) || ('refraction' in item && typeof item.refraction !== 'boolean')) fail('glass')
      return 4
    case 'blur':
    case 'radius':
    case 'opacity':
      if (!range(item, name === 'opacity' ? 1 : 32)) fail(name)
      return 0
    case 'stroke':
    case 'divider':
      return stroke(item, name)
    case 'shadow':
      return shadowCost(item)
    case 'fill':
      if (!Array.isArray(item) || item.length < 1 || item.length > 3) fail(name)
      return item.reduce((sum, layer) => sum + fillCost(layer), 0)
    default:
      fail('paint field')
  }
}
function validatePaint(v: Data) {
  return Object.entries(v).reduce((sum, [key, item]) => sum + fieldCost(key, item), 1)
}
const targetList: string[] = [...materialRoles, ...['surface', 'row', 'control'].flatMap(role => materialStates.map(state => role + '.' + state))]
function table(value: unknown, limit: number): Map<string, unknown> {
  if (value === undefined) return new Map()
  if (!record(value) || !Object.keys(value).length || Object.keys(value).length > limit) fail('definition limit')
  for (const k of Object.keys(value)) if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(k) || k in Object.prototype || k === 'prototype') fail('invalid name')
  return new Map(Object.entries(value))
}

/** Only local scalar aliases. Resolve before checking the destination property. */
export function expandValues(value: unknown, definitions: unknown): unknown {
  const vars = table(definitions, 64)
  function scalar(v: unknown, depth = 0): unknown {
    if (typeof v !== 'string' || !v.startsWith('$')) return v
    if (depth >= 8 || !vars.has(v.slice(1))) fail('missing or cyclic value')
    return scalar(vars.get(v.slice(1)), depth + 1)
  }
  for (const v of vars.values()) {
    const x = scalar(v)
    if (!color(x) && !range(x, 360, -16)) fail('value')
  }
  function visit(v: unknown, depth: number): unknown {
    if (depth > 14) fail('nesting')
    if (Array.isArray(v)) return Array.from(v, x => visit(x, depth + 1))
    if (record(v)) return Object.fromEntries(Object.entries(v).map(([key, x]) => [key, visit(x, depth + 1)]))
    return scalar(v)
  }
  return visit(value, 0)
}

function resolver(input: MaterialLibrary, mode: 'light' | 'dark') {
  const recipes = table(input.recipes, 32)
  let visits = 0
  function resolve(raw: unknown, depth = 0, variant = true): Data {
    if (++visits > 2048) fail('reference budget')
    if (typeof raw === 'string') {
      if (depth >= 8 || !recipes.has(raw)) fail('missing, cyclic or deeply nested recipe')
      return resolve(recipes.get(raw), depth + 1)
    }
    keys(raw, variant ? [...attributes, 'use', 'light', 'dark'] : [...attributes, 'use'], 'recipe')
    const {use, light, dark, ...paint} = raw
    validatePaint(paint)
    if ('use' in raw && typeof use !== 'string') fail('use')
    const override = mode === 'light' ? light : dark
    if (override !== undefined && !record(override)) fail('mode')
    return {...(use === undefined ? {} : resolve(use, depth)), ...paint, ...(override === undefined ? {} : resolve(override, depth, false))}
  }
  for (const [name, raw] of recipes) {
    if (!record(raw)) fail('recipe')
    resolve(name)
  }
  return resolve
}
function checkInline(key: string, item: unknown) {
  if (item === undefined) return
  keys(item, [...attributes, 'use'], key)
  if (key === 'panel' && 'blur' in item) fail('panel')
  if (key === 'chrome' && 'blur' in item && !range(item.blur, 20)) fail('chrome blur')
}
function checkPlan(plan: MaterialPlan) {
  let cost = 0
  for (const [name, style] of Object.entries(plan)) {
    if (!style || !Object.keys(style).length) {
      delete plan[name as MaterialTarget]
      continue
    }
    cost += validatePaint(style)
    if (style.glass && name !== 'chrome' && !name.startsWith('surface') && name !== 'overlay') fail('glass target')
    if (style.glass?.refraction && name !== 'chrome') fail('glass refraction target')
    if (style.blur !== undefined && name.startsWith('chrome') && style.blur > 20) fail('chrome blur')
    if (!(materialRoles as readonly string[]).includes(name) && Object.keys(style).some(k => k !== 'fill' && k !== 'opacity')) fail('state supports fill and opacity')
  }
  if (cost > 256) fail('expanded material budget')
}
export function compileMaterials(input: MaterialLibrary & {material?: unknown}, mode: 'light' | 'dark'): MaterialPlan {
  const resolve = resolver(input, mode)
  const plan: MaterialPlan = {}
  const layers = input.material as Record<string, Data> | undefined
  for (const [key, role] of [
    ['chrome', 'chrome'],
    ['panel', 'surface'],
    ['overlay', 'overlay']
  ] as const) {
    const common = layers?.[key],
      alt = layers?.[mode]?.[key]
    if (common === undefined && alt === undefined) continue
    checkInline(key, common)
    checkInline(key, alt)
    plan[role] = {...(common ? resolve(common, 0, false) : {}), ...(alt ? resolve(alt, 0, false) : {})}
  }
  if (input.bindings !== undefined) {
    keys(input.bindings, targetList, 'binding')
    for (const [key, raw] of Object.entries(input.bindings)) {
      const name = key as MaterialTarget
      plan[name] = {...plan[name], ...resolve(raw)}
    }
  }
  // Inherit before computing the expanded cost. A local override changes only
  // its own fields (including stroke and shadow, which share one CSS token).
  for (const key of surfaceRoles) {
    const spec = plan[key]
    if (spec && Object.keys(spec).length) plan[key] = {...plan.surface, ...spec}
  }
  checkPlan(plan)
  return plan
}

export function needsMaterialUpgrade(input: MaterialLibrary & {material?: unknown}) {
  if (input.bindings || input.recipes || input.values) return true
  const m = input.material as Record<string, Data> | undefined
  return [m, m?.light, m?.dark].some(layers => ['panel', 'chrome', 'overlay'].some(key => Object.keys(layers?.[key] ?? {}).some(field => !['opacity', 'blur'].includes(field))))
}
export function checkMaterialVersion(input: MaterialLibrary & {material?: unknown}, version: string) {
  const [major, minor, patch] = version.split('.').map(Number)
  if (needsMaterialUpgrade(input) && !(major > 0 || minor > 6 || (minor === 6 && patch >= 2))) fail('requires minAppVersion ' + MATERIAL_MIN_APP)
}
