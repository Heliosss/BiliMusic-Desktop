import {compileMaterials, expandValues, needsMaterialUpgrade, type MaterialTarget, type MaterialLibrary, type MaterialPaint} from './materials.mjs'
export * from './materials.mjs'
import {isPackagePath, PluginError} from './contract.mjs'

export const THEME_TOKENS = Object.freeze(['background', 'surface', 'surfaceRaised', 'textPrimary', 'textMuted', 'border', 'accent', 'accentForeground', 'selection', 'focus', 'danger', 'warning', 'success'] as const)
export const THEME_ASSET_SLOTS: Readonly<{
  fonts: readonly ['ui', 'lyrics', 'mono']
  icons: readonly ['play', 'pause', 'previous', 'next', 'queue']
  backgrounds: readonly ['app', 'player', 'lyrics']
}> = Object.freeze({
  fonts: Object.freeze(['ui', 'lyrics', 'mono'] as const),
  icons: Object.freeze(['play', 'pause', 'previous', 'next', 'queue'] as const),
  backgrounds: Object.freeze(['app', 'player', 'lyrics'] as const)
})
export const THEME_LIMITS: Readonly<Record<'document' | 'total' | ThemeAssetKind, number>> = Object.freeze({
  document: 16 * 1024,
  fonts: 512 * 1024,
  icons: 64 * 1024,
  backgrounds: 768 * 1024,
  total: 2 * 1024 * 1024
})

export type ThemeAssetKind = keyof typeof THEME_ASSET_SLOTS
export type ThemePalette = Partial<Record<(typeof THEME_TOKENS)[number], string>>
/** All numbers are finite. The host can increase opacity or remove effects for legibility. */
export type ThemeMaterialLayers = {
  background?: {
    source?: 'app' | 'nowPlaying'
    /** Opacity of the background color, or top / middle / bottom opacity stops. */
    shade?: number | readonly [number, number, number]
    /** Radius in CSS pixels, 0–64. */
    blur?: number
    /** Multiplier, 0–2. */
    saturation?: number
  }
  chrome?: MaterialPaint & {use?: string}
  panel?: Omit<MaterialPaint, 'blur'> & {use?: string}
  overlay?: MaterialPaint & {use?: string}
}

export type ThemeMaterial = ThemeMaterialLayers & {light?: ThemeMaterialLayers; dark?: ThemeMaterialLayers}

export type ThemeDocument = MaterialLibrary & {light?: ThemePalette; dark?: ThemePalette; material?: ThemeMaterial} & {
  [K in ThemeAssetKind]?: Partial<Record<(typeof THEME_ASSET_SLOTS)[K][number], string>>
}

// Authoring JSON may use numeric aliases. Consumers of validated documents
// always receive concrete numbers.
type WithAliases<T> = T extends number ? T | `$${string}` : T extends object ? {[K in keyof T]: WithAliases<T[K]>} : T
export type ThemeSource = WithAliases<ThemeDocument>

type Check = (value: unknown) => boolean

const color: Check = value => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
const map = (value: unknown, keys: readonly string[], entry: Check): boolean => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([key, data]) => keys.includes(key) && entry(data))
const assetPaths = (kind: ThemeAssetKind, slots: readonly string[], input: unknown): boolean => map(input, slots, value => isPackagePath(value) && /^(?:assets|themes)\//.test(value) && value.endsWith(kind === 'fonts' ? '.woff2' : '.png'))

const range =
  (max: number): Check =>
  value =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max
const alpha = range(1)
type Fields = Record<string, Check>
function fields(checks: Fields): Check {
  return value => map(value, Object.keys(checks), () => true) && Object.keys(value as object).length > 0 && Object.entries(value as object).every(([key, item]) => checks[key]?.(item))
}
const layers = {
  background: fields({
    source: value => value === 'app' || value === 'nowPlaying',
    shade: value => alpha(value) || (Array.isArray(value) && value.length === 3 && Array.from(value).every(alpha)),
    blur: range(64),
    saturation: range(2)
  }),
  chrome: () => true,
  panel: () => true,
  overlay: () => true
}
const validMaterial = fields({...layers, light: fields(layers), dark: fields(layers)})

export function validateThemeDocument(document: unknown): ThemeDocument {
  const channels = ['light', 'dark']
  const types = Object.keys(THEME_ASSET_SLOTS) as ThemeAssetKind[]
  if (document && typeof document === 'object' && 'values' in document) document = expandValues(document, document.values)
  const source = document as Record<string, unknown>
  if (
    !map(document, [...channels, ...types, 'material', 'recipes', 'bindings', 'values'], () => true) ||
    (source.material !== undefined && !validMaterial(source.material)) ||
    channels.some(mode => source[mode] !== undefined && !map(source[mode], THEME_TOKENS, color)) ||
    types.some(kind => source[kind] !== undefined && !assetPaths(kind, THEME_ASSET_SLOTS[kind], source[kind]))
  ) {
    throw new PluginError('invalid_argument', 'Invalid plugin theme document')
  }
  const result = document as ThemeDocument
  compileMaterials(result, 'light')
  compileMaterials(result, 'dark')
  return result
}

/** A normal JSON parse discards duplicate keys. Count decoded key occurrences
 * before accepting the parsed value, including escaped spellings of a key. */
export function parseThemeDocument(text: string): ThemeDocument {
  if (new TextEncoder().encode(text).length > THEME_LIMITS.document) throw new PluginError('invalid_argument', 'Invalid plugin theme size')
  let keys = 0
  const value = JSON.parse(text, (_, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) keys += Object.keys(v).length
    return v
  })
  const count = Array.from(text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/g)).filter(m => m[0].endsWith(':')).length
  if (keys !== count) throw new PluginError('invalid_argument', 'Invalid plugin theme duplicate key')
  return validateThemeDocument(value)
}

// Resolve authoring references in both modes. Intern repeated paints within
// this document only. Old themes are never reserialized by the packager.
export function packageTheme(doc: ThemeDocument): ThemeDocument {
  if (!needsMaterialUpgrade(doc)) return doc
  const {material, recipes, values, bindings, ...base} = doc
  const light = compileMaterials(doc, 'light'),
    dark = compileMaterials(doc, 'dark')
  const output: ThemeDocument = {...base}
  const backgrounds: ThemeMaterial = {}
  if (material?.background) backgrounds.background = material.background
  for (const mode of ['light', 'dark'] as const) {
    const background = material?.[mode]?.background
    if (background) backgrounds[mode] = {background}
  }
  if (Object.keys(backgrounds).length) output.material = backgrounds
  const groups = new Map<string, MaterialTarget[]>()
  for (const target of Object.keys({...light, ...dark}) as MaterialTarget[]) {
    const a = light[target],
      b = dark[target]
    const id = JSON.stringify(JSON.stringify(a) === JSON.stringify(b) ? a : {light: a, dark: b})
    const names = groups.get(id) ?? []
    names.push(target)
    groups.set(id, names)
  }
  if (!groups.size) return doc
  output.bindings = {}
  let index = 0
  for (const [id, targets] of groups) {
    const value = JSON.parse(id)
    if (targets.length === 1) {
      output.bindings[targets[0]] = value
      continue
    }
    const name = 'paint' + index++
    output.recipes ??= {}
    output.recipes[name] = value
    for (const target of targets) output.bindings[target] = name
  }
  return validateThemeDocument(output)
}

const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]
const uint32 = (bytes: Uint8Array, index: number): number => bytes[index] * 0x1000000 + bytes[index + 1] * 0x10000 + bytes[index + 2] * 0x100 + bytes[index + 3]

export function validThemeAsset(kind: ThemeAssetKind, bytes: unknown): bytes is Uint8Array {
  if (!(bytes instanceof Uint8Array) || !Object.hasOwn(THEME_ASSET_SLOTS, kind) || bytes.length > THEME_LIMITS[kind]) return false
  if (kind === 'fonts') {
    return bytes.length >= 48 && uint32(bytes, 0) === 0x774f4632 && uint32(bytes, 8) === bytes.length && uint32(bytes, 16) > 0 && uint32(bytes, 16) <= 3 * 1024 * 1024
  }
  const dimension = kind === 'icons' ? 128 : 2048
  return bytes.length >= 45 && pngHeader.every((byte, index) => bytes[index] === byte) && [uint32(bytes, 16), uint32(bytes, 20)].every(size => size > 0 && size <= dimension)
}

export const ICON_THEME_LIMIT = 256 * 1024

const iconOptions = ['viewBox', 'mode', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin'] as const
const validSlot = (name: string): boolean => name.length <= 64 && /^[a-z]/.test(name) && !/\s/.test(name) && name.split('-').every(part => /^[a-z0-9]+$/.test(part))
const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)
const pathData = (value: unknown): boolean => typeof value === 'string' && value.length <= 8192 && /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/.test(value)
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const decimal = /^[+-]?(?:\d+|\d+\.\d*|\.\d+)$/
const exponent = /^[+-]?\d+$/
function validViewBoxNumber(value: string): boolean {
  const parts = value.split(/[eE]/)
  return parts.length <= 2 && decimal.test(parts[0]) && (parts.length === 1 || exponent.test(parts[1])) && Number.isFinite(Number(value))
}
const viewBox = (value: unknown): boolean => {
  if (typeof value !== 'string') return false
  const groups = value.split(',').map(group => group.trim())
  if (groups.some(group => !group)) return false
  const parts = groups.flatMap(group => group.split(/\s+/))
  if (parts.length !== 4 || !parts.every(validViewBoxNumber)) return false
  return Number(parts[2]) > 0 && Number(parts[3]) > 0
}
const iconOption = (key: string, value: unknown): boolean => {
  switch (key) {
    case 'viewBox':
      return viewBox(value)
    case 'mode':
      return value === 'fill' || value === 'stroke'
    case 'strokeWidth':
      return finite(value) && value > 0
    case 'strokeLinecap':
      return (['butt', 'round', 'square'] as readonly unknown[]).includes(value)
    case 'strokeLinejoin':
      return (['miter', 'round', 'bevel'] as readonly unknown[]).includes(value)
    default:
      return false
  }
}
const iconPaint = (value: unknown): boolean => value === 'none' || value === 'currentColor' || (typeof value === 'string' && [4, 7, 9].includes(value.length) && /^#[0-9a-f]+$/i.test(value) && !/\s/.test(value))
const iconPath = (value: unknown): boolean =>
  pathData(value) ||
  (map(value, ['d', 'fillRule', 'opacity', 'fill', 'darkFill', 'stroke', 'darkStroke', 'strokeWidth'], () => true) &&
    pathData((value as {d?: unknown}).d) &&
    Object.entries(value as object).every(([key, field]) => {
      switch (key) {
        case 'd':
          return true
        case 'fillRule':
          return field === 'nonzero' || field === 'evenodd'
        case 'opacity':
          return finite(field) && field >= 0 && field <= 1
        case 'strokeWidth':
          return iconOption(key, field)
        default:
          return iconPaint(field)
      }
    }))
const iconPaths = (value: unknown): boolean => Array.isArray(value) && value.length > 0 && value.length <= 16 && Array.from(value).every(iconPath)
const iconShape = (icon: unknown): boolean => iconPaths(icon) || (map(icon, [...iconOptions, 'paths', 'filled'], () => true) && iconPaths((icon as {paths?: unknown}).paths) && Object.entries(icon as object).every(([key, value]) => key === 'paths' || (key === 'filled' ? iconPaths(value) : iconOption(key, value))))

export function validateIconThemeDocument(document: unknown, byteLength?: number): IconThemeDocument {
  const source = document as {format?: unknown; defaults?: unknown; icons?: unknown}
  if (
    !map(document, ['format', 'defaults', 'icons'], () => true) ||
    source.format !== 'vector-v1' ||
    (hasOwn(source, 'defaults') && (!map(source.defaults, iconOptions, () => true) || !Object.entries(source.defaults as object).every(([key, value]) => iconOption(key, value)))) ||
    source.icons === null ||
    typeof source.icons !== 'object' ||
    Array.isArray(source.icons) ||
    !Object.entries(source.icons as object).every(([key, value]) => validSlot(key) && iconShape(value)) ||
    (byteLength ?? new TextEncoder().encode(JSON.stringify(document)).length) > ICON_THEME_LIMIT
  ) {
    throw new PluginError('invalid_argument', 'Invalid plugin icon theme document')
  }
  return document as IconThemeDocument
}

export const ICON_SLOTS = [
  'activity',
  'album',
  'arrow-down',
  'arrow-down-to-line',
  'arrow-down-up',
  'arrow-left',
  'arrow-right',
  'arrow-up',
  'arrow-up-circle',
  'arrow-up-down',
  'arrow-up-from-line',
  'arrow-up-right',
  'audio-lines',
  'bookmark',
  'bookmark-plus',
  'calendar-days',
  'captions',
  'chart-no-axes-column',
  'chart-no-axes-column-increasing',
  'check',
  'chevron-down',
  'chevron-left',
  'chevron-right',
  'chevron-up',
  'circle-alert',
  'circle-check',
  'clipboard-paste',
  'clock',
  'cloud',
  'columns2',
  'copy',
  'disc',
  'download',
  'expand',
  'external-link',
  'eye',
  'eye-off',
  'file-audio',
  'file-text',
  'filter',
  'flame',
  'folder',
  'folder-heart',
  'folder-input',
  'folder-open',
  'folder-pattern-1',
  'folder-pattern-2',
  'folder-pattern-3',
  'folder-pattern-4',
  'folder-pattern-5',
  'folder-pattern-6',
  'folder-pattern-7',
  'folder-pattern-8',
  'folder-output',
  'folder-plus',
  'folder-sync',
  'gauge',
  'globe',
  'grip-horizontal',
  'grip-vertical',
  'hard-drive',
  'headphones',
  'heart',
  'history',
  'home',
  'image',
  'image-plus',
  'info',
  'keyboard',
  'languages',
  'layers',
  'library',
  'link2',
  'list-checks',
  'list-music',
  'list-ordered',
  'list-plus',
  'list-tree',
  'list-video',
  'loader',
  'locate-fixed',
  'lock',
  'log-in',
  'log-out',
  'maximize',
  'menu',
  'message-circle',
  'message-square-plus',
  'message-square-text',
  'minimize',
  'minus',
  'monitor',
  'monitor-play',
  'moon',
  'more-horizontal',
  'more-vertical',
  'move',
  'music',
  'palette',
  'panel-bottom-close',
  'pause',
  'pencil',
  'picture-in-picture',
  'play',
  'plus',
  'power',
  'puzzle',
  'qr-code',
  'radio',
  'refresh',
  'repeat',
  'repeat-1',
  'rotate-ccw',
  'rotate-cw',
  'scan-search',
  'search',
  'search-x',
  'send',
  'settings',
  'settings2',
  'shapes',
  'share',
  'shield-check',
  'shuffle',
  'skip-back',
  'skip-forward',
  'sliders',
  'smartphone',
  'smile',
  'sparkles',
  'square',
  'square-check',
  'star',
  'sun',
  'theme-system',
  'timer',
  'trash',
  'triangle-alert',
  'tv',
  'tv-minimal-play',
  'type',
  'unlink2',
  'unlock',
  'user',
  'user-minus',
  'user-plus',
  'volume',
  'volume-x',
  'wand-sparkles',
  'waves',
  'x',
  'zap'
] as const

export type IconSlot = (typeof ICON_SLOTS)[number]

export type IconThemeOptions = {
  viewBox?: string
  mode?: 'fill' | 'stroke'
  strokeWidth?: number
  strokeLinecap?: 'butt' | 'round' | 'square'
  strokeLinejoin?: 'miter' | 'round' | 'bevel'
}
export type IconThemePaint = 'none' | 'currentColor' | `#${string}`
export type IconThemePath =
  | string
  | {
      d: string
      fillRule?: 'nonzero' | 'evenodd'
      opacity?: number
      fill?: IconThemePaint
      darkFill?: IconThemePaint
      stroke?: IconThemePaint
      darkStroke?: IconThemePaint
      strokeWidth?: number
    }
export type IconThemeShape = IconThemePath[] | (IconThemeOptions & {paths: IconThemePath[]; filled?: IconThemePath[]})
export type IconThemeDocument = {
  format: 'vector-v1'
  defaults?: IconThemeOptions
  icons: Record<string, IconThemeShape>
}
