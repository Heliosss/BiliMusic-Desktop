import type {ThemeMaterial, ThemeDocument, ThemePalette} from './theme.mjs'
import {compileMaterials, needsMaterialUpgrade, surfaceRoles, type MaterialColor, type MaterialPaint} from './materials.mjs'

function rgb(color: string) {
  return [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16))
}

export function luminance(color: string) {
  const [red, green, blue] = rgb(color)
    .map(value => value / 255)
    .map(channel => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
  return red * 0.2126 + green * 0.7152 + blue * 0.0722
}

export function opacity(color: string, alpha: number) {
  return `rgba(${rgb(color).join(', ')}, ${alpha})`
}

export function contrast(a: string, b: string) {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((left, right) => right - left)
  return (lighter + 0.05) / (darker + 0.05)
}

export function hexColor(channels: number[]) {
  return '#' + channels.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')
}

export function mix(base: string, backdrop: string, appShade: number) {
  const underlay = rgb(backdrop)
  return hexColor(rgb(base).map((channel, index) => channel * appShade + underlay[index] * (1 - appShade)))
}

type Mode = 'light' | 'dark'
export const defaultShade = 0.82

function chromeTint(alpha: number, floor: number) {
  if (alpha === 1) return 1
  return Math.max(0.14, (alpha - floor) / Math.max(0.01, 1 - floor))
}

function blurFilter(spec: object) {
  return 'blur' in spec && typeof spec.blur === 'number' && spec.blur ? 'blur(' + spec.blur + 'px)' : 'none'
}

// Bound contrast against the worst possible image pixel, even for cross-origin
// covers. Calculated on theme changes only, independent of the playing track.
export function resolveMaterial(material: ThemeMaterial | undefined, mode: Mode, base: string, panel: string, layered = false) {
  const alternate = material?.[mode]
  const layer = <T extends object>(common?: T, override?: T) => (override ? {...common, ...override} : common)
  const background = layer(material?.background, alternate?.background)
  const tokens: Record<string, string> = {}
  const zones: string[] = []
  const surfaces: string[] = []
  const worst = mode === 'dark' ? '#ffffff' : '#000000'
  const report: string[] = []
  function safeAlpha(color: string, requested: number, underlay = worst) {
    let percent = Math.round(requested * 100)
    while (percent < 100 && contrast(mix(color, underlay, percent / 100), worst) < 7) percent++
    const alpha = percent / 100
    if (alpha !== requested) report.push(zone + ' opacity ' + requested + ' → ' + alpha)
    surfaces.push(mix(color, underlay, alpha))
    return alpha
  }
  let zone = 'background'
  let coverFloor = 0
  let shade = defaultShade
  if (background) {
    const stops = background.shade ?? defaultShade
    const alphas = (typeof stops === 'number' ? [stops, stops, stops] : stops).map(stop => safeAlpha(base, stop))
    shade = alphas[0]
    const blur = background.blur ?? 0
    tokens['--material-veil'] = 'linear-gradient(' + alphas.map(alpha => opacity(base, alpha)).join(', ') + ')'
    tokens['--material-filter'] = 'blur(' + blur + 'px) saturate(' + (background.saturation ?? 1) + ')'
    tokens['--material-bleed'] = -2 * blur + 'px'
    // Keep cover colours at the edges and calm the reading area. App artwork
    // already has an author-designed composition and keeps its original veil.
    if (background.source === 'nowPlaying') {
      coverFloor = Math.min(...alphas)
      // Enhanced themes already supply a validated veil. The legacy reading
      // wash is retained for existing four-zone themes only.
      if (!layered) tokens['--material-reading-wash'] = 'linear-gradient(165deg, ' + [0.06, 0.48, 0.04].map(alpha => opacity(base, alpha)).join(', ') + ')'
    }
    zones.push('background')
  }
  const backdrop = mix(base, worst, coverFloor)
  for (const [name, spec, fallback] of [
    ['chrome', layer(material?.chrome, alternate?.chrome), 0.8],
    ['panel', layer(material?.panel, alternate?.panel), 0.86],
    ['overlay', layer(material?.overlay, alternate?.overlay), 0.94]
  ] as const) {
    if (!spec) continue
    zone = name
    zones.push(name)
    // Overlays can cover arbitrary artwork and need their own guard.
    const alpha = safeAlpha(panel, spec.opacity ?? fallback, layered && name === 'panel' ? backdrop : worst)
    tokens['--material-' + name] = opacity(panel, alpha)
    // Dock and rail sit directly over the already shaded cover. Account for
    // that veil once, retaining a light surface tint over a fully shaded image.
    if (name === 'chrome' && coverFloor) {
      const tint = chromeTint(alpha, coverFloor)
      report.push('chrome on shaded cover ' + alpha + ' → ' + tint.toFixed(2))
      tokens['--material-chrome-layer'] = opacity(panel, tint)
      surfaces.push(mix(panel, mix(base, worst, coverFloor), tint))
    }
    if (name !== 'panel') tokens['--material-' + name + '-filter'] = blurFilter(spec)
  }
  const source = background ? (background.source ?? 'app') : undefined
  return {tokens, zones: zones.join(' '), surfaces, shade, source, report, backdrop}
}

export function legible(color: string, surfaces: string[], monochrome: string, ratio: number) {
  for (let step = 0; step < 20; step++) {
    const candidate = step ? mix(monochrome, color, step / 20) : color
    if (surfaces.every(surface => contrast(candidate, surface) >= ratio)) return candidate
  }
  return monochrome
}

export const defaults = {
  light: {background: '#f2f5fa', surface: '#ffffff', surfaceRaised: '#edf2f8', textPrimary: '#233346', textMuted: '#5d7084', accent: '#087d91', danger: '#ba4334', warning: '#825d1e', success: '#29734f'},
  dark: {background: '#071019', surface: '#0b1721', surfaceRaised: '#10202c', textPrimary: '#e9f0f5', textMuted: '#a1afba', accent: '#51dbea', danger: '#ff7358', warning: '#e5b761', success: '#83d6a7'}
} as const

export function themePalette(palette: ThemePalette = {}, mode: Mode, materialSurfaces: string[] = []) {
  const fallback = defaults[mode]
  const surface = (key: 'background' | 'surface' | 'surfaceRaised') => {
    const input = palette[key]
    if (!input) return fallback[key]
    const valid = mode === 'dark' ? luminance(input) <= 0.12 : luminance(input) >= 0.62
    return valid ? input : fallback[key]
  }
  const background = surface('background')
  const panel = surface('surface')
  const raised = surface('surfaceRaised')
  const surfaces = [background, panel, raised]
  const monochrome = mode === 'dark' ? '#ffffff' : '#000000'
  const readable = (input: string | undefined, alternative: string, ratio: number) => {
    if (materialSurfaces.length) return legible(input ?? alternative, [...surfaces, ...materialSurfaces], monochrome, ratio)
    return [input, alternative, monochrome].find(candidate => candidate && surfaces.every(surface => contrast(candidate, surface) >= ratio)) ?? monochrome
  }
  const textPrimary = readable(palette.textPrimary, fallback.textPrimary, 4.5)
  const accent = readable(palette.accent, fallback.accent, 4.5)
  const textOnAccent = contrast('#ffffff', accent) >= 4.5 ? '#ffffff' : '#000000'
  const accentForeground = palette.accentForeground && contrast(palette.accentForeground, accent) >= 4.5 ? palette.accentForeground : textOnAccent
  return {
    background,
    surface: panel,
    surfaceRaised: raised,
    textPrimary,
    accent,
    accentForeground,
    textMuted: readable(palette.textMuted, fallback.textMuted, 4.5),
    border: palette.border ?? opacity(textPrimary, 0.15),
    selection: palette.selection && contrast(textPrimary, palette.selection) >= 4.5 ? palette.selection : opacity(textPrimary, 0.1),
    focus: readable(palette.focus, accent, 3),
    danger: readable(palette.danger, fallback.danger, 4.5),
    warning: readable(palette.warning, fallback.warning, 4.5),
    success: readable(palette.success, fallback.success, 4.5)
  }
}

export type MaterialProfile = 'standard' | 'android' | 'static' | 'off'
type Palette = ReturnType<typeof themePalette>
function resolveColor(value: MaterialColor, palette: Palette): string {
  if (typeof value === 'string') return value.startsWith('#') ? value : palette[value as keyof Palette]
  const [a, b, f] = value.mix
  return mix(resolveColor(b, palette), resolveColor(a, palette), f)
}
// Bound every channel of a premultiplied sRGB gradient, including interpolated
// stops. If necessary add a uniform protective layer above the whole stack.
function fillValue(spec: MaterialPaint, palette: Palette, mode: Mode, parent: string, surfaces: string[], report: string[], name: string) {
  const worst = mode === 'dark' ? '#ffffff' : '#000000'
  const bound = mode === 'dark' ? Math.max : Math.min
  let limit = rgb(parent)
  const layers = spec.fill ?? [{type: 'solid' as const, color: 'surface'}]
  const images = [...layers]
    .reverse()
    .map(layer => {
      const stops = layer.type === 'solid' ? [layer] : layer.stops
      const colors = stops.map(s => ({color: resolveColor(s.color, palette), alpha: (s.alpha ?? 1) * (spec.opacity ?? 1)}))
      limit = limit.map((v, i) => bound(...colors.map(s => Math.ceil((rgb(s.color)[i] * s.alpha + v * (1 - s.alpha)) * (mode === 'dark' ? 1 : -1)) * (mode === 'dark' ? 1 : -1))))
      const paints = colors.map(s => opacity(s.color, s.alpha))
      if (layer.type === 'solid') return 'linear-gradient(' + paints[0] + ', ' + paints[0] + ')'
      const prefix = layer.type === 'linear' ? 'linear-gradient(' + (layer.angle ?? 180) + 'deg, ' : 'radial-gradient('
      return prefix + layer.stops.map((s, i) => paints[i] + ' ' + Number((s.at * 100).toFixed(3)) + '%').join(', ') + ')'
    })
    .reverse()
  const extreme = hexColor(limit)
  let guard = 0
  while (guard < 100 && contrast(mix(palette.surface, extreme, guard / 100), worst) < 7) guard++
  if (guard) {
    const tint = opacity(palette.surface, guard / 100)
    images.unshift('linear-gradient(' + tint + ', ' + tint + ')')
    report.push(name + ' contrast veil ' + guard / 100)
  }
  surfaces.push(mix(palette.surface, extreme, guard / 100))
  return images.join(', ')
}

type Resolved = ReturnType<typeof resolveMaterial>
type RenderContext = {initial: Palette; mode: Mode; profile: MaterialProfile; material: Resolved; base: string; worst: string}
function drawFill(ctx: RenderContext, key: string, spec: MaterialPaint, prefix: string) {
  const {initial, mode, profile, material, base, worst} = ctx
  const {tokens, report, surfaces} = material
  const childSurface = (surfaceRoles as readonly string[]).includes(key)
  const legacy = ['chrome', 'surface', 'overlay'].includes(key)
  const flat = profile === 'static'
  if (spec.fill || (spec.opacity !== undefined && (!legacy || flat))) {
    let parent = worst
    if (key.startsWith('chrome') || key === 'canvas' || key === 'surface' || childSurface) parent = base
    if (flat || key.startsWith('row') || key.startsWith('control') || (key.startsWith('surface.') && !childSurface)) parent = initial.surface
    if (key === 'chrome' && spec.glass && !flat) parent = worst
    const fill = fillValue(spec, initial, mode, parent, surfaces, report, key)
    tokens[prefix + 'fill'] = fill + (flat ? ', ' + initial.surface : '')
  } else if (legacy) {
    const origin = key === 'surface' ? 'panel' : key
    const tint = key === 'chrome' && !spec.glass ? tokens['--material-chrome-layer'] : undefined
    tokens[prefix + 'fill'] = flat ? initial.surface : (tint ?? tokens['--material-' + origin])
  }
}
function drawDivider(key: string, divider: {width: number}, color: string, tokens: Record<string, string>, prefix: string, shadow: string[]) {
  tokens[prefix + 'line'] = divider.width + 'px solid ' + color
  if (!['row', 'chrome', 'chrome.playback', 'chrome.navigation'].includes(key)) return
  const y = key === 'row' ? -divider.width : divider.width
  shadow.push('inset 0 ' + y + 'px 0 ' + color)
  tokens[prefix + 'divider-color'] = 'transparent'
}
function drawEdges(ctx: RenderContext, key: string, spec: MaterialPaint, prefix: string, repeated: boolean) {
  const {
    initial,
    material: {tokens, report}
  } = ctx
  const color = (p: {color: MaterialColor; alpha?: number}, max = 1) => opacity(resolveColor(p.color, initial), Math.min(max, p.alpha ?? 1))
  const shadow: string[] = []
  if (spec.divider) drawDivider(key, spec.divider, color(spec.divider), tokens, prefix, shadow)
  if (spec.glass && ctx.profile !== 'static') {
    const strength = spec.glass.rim
    const light = (alpha: number) => opacity('#ffffff', Number((strength * alpha).toFixed(3)))
    const dark = (alpha: number) => opacity('#081327', Number((strength * alpha).toFixed(3)))
    tokens[prefix + 'rim'] = 'linear-gradient(133deg, ' + [light(0.93), light(0.12), dark(0.19), light(0.1), light(0.7)].join(', ') + ')'
    shadow.push('inset 0 1px 1px ' + light(0.38), 'inset 0 -1px 2px ' + dark(0.13))
  }
  if (spec.stroke) shadow.push('inset 0 0 0 ' + spec.stroke.width + 'px ' + color(spec.stroke))
  if (spec.shadow?.length && repeated) report.push(key + ': repeated control shadow omitted')
  const shadows = spec.shadow ?? []
  for (const s of repeated ? [] : shadows) {
    const kind = s.inset ? 'inset ' : ''
    shadow.push(kind + s.x + 'px ' + s.y + 'px ' + s.blur + 'px ' + color(s, s.inset ? 0.18 : 0.45))
  }
  if (shadow.length) tokens[prefix + 'shadow'] = shadow.join(', ')
  else if (spec.shadow) tokens[prefix + 'shadow'] = 'none'
}
function drawRole(ctx: RenderContext, key: string, spec: MaterialPaint) {
  const {
    profile,
    material: {tokens, report}
  } = ctx
  const role = key.replace('.', '-')
  const prefix = '--bm-' + role + '-'
  const zone = key.split('.')[0]
  const chrome = zone === 'chrome'
  const repeated = zone === 'row' || zone === 'control'
  drawFill(ctx, key, spec, prefix)
  drawEdges(ctx, key, spec, prefix, repeated)
  if (spec.radius !== undefined) {
    if (chrome || zone === 'canvas') report.push(key + ': host geometry retained')
    else tokens[prefix + 'radius'] = Math.min(spec.radius, repeated ? 16 : 32) + 'px'
  }
  if (spec.blur !== undefined) {
    const enabled = profile !== 'static' && ((chrome && profile !== 'android' && key !== 'chrome.sidebar') || zone === 'overlay')
    tokens[prefix + 'filter'] = enabled ? blurFilter(spec) : 'none'
    if (!enabled && spec.blur) report.push(key + ': blur omitted')
  }
  return role
}
function resolveLayers(doc: ThemeDocument, mode: Mode, plan: ReturnType<typeof compileMaterials>) {
  const background = {...doc.material?.background, ...doc.material?.[mode]?.background}
  return {background: Object.keys(background).length ? background : undefined, chrome: plan.chrome, panel: plan.surface, overlay: plan.overlay}
}
export function renderTheme(doc: ThemeDocument, mode: Mode, profile: MaterialProfile = 'standard') {
  const initial = themePalette(doc[mode], mode)
  const extended = needsMaterialUpgrade(doc)
  const active = profile === 'standard' || profile === 'android'
  const plan = extended ? compileMaterials(doc, mode) : {}
  const layers = extended ? resolveLayers(doc, mode, plan) : doc.material
  const material = resolveMaterial(active ? layers : undefined, mode, initial.background, initial.surface, extended)
  const {tokens, surfaces, report} = material
  const parts: string[] = []
  if (profile === 'android' && tokens['--material-chrome-filter']) {
    tokens['--material-chrome-filter'] = 'none'
    report.push('chrome: Android static backdrop')
  }
  if (extended && profile !== 'off') {
    const worst = mode === 'dark' ? '#ffffff' : '#000000'
    const base = material.backdrop
    if (!active) report.push('static: solid backgrounds, no backdrop filters')
    const ctx = {initial, mode, profile, material, worst, base}
    for (const [key, spec] of Object.entries(plan)) parts.push(drawRole(ctx, key, spec))
    if (active && Object.entries(plan).some(([k, v]) => k.startsWith('surface') && v.glass)) parts.push('surface-glass')
    if (plan.chrome && !tokens['--bm-chrome-playback-fill'] && !tokens['--bm-chrome-navigation-fill']) {
      parts.push('chrome-continuous')
      if (active && plan.chrome.glass) {
        parts.push('chrome-glass')
        if (plan.chrome.glass.refraction) parts.push('chrome-refract')
        const blur = Math.max(8, plan.chrome.blur ?? 12)
        tokens['--bm-glass-filter'] = 'blur(' + blur + 'px) saturate(1.45)'
      }
    }
  }
  const palette = surfaces.length ? themePalette(doc[mode], mode, surfaces) : initial
  return {palette, material, parts: parts.join(' ')}
}
