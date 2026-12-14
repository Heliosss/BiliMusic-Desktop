import { compileMaterials, expandValues, needsMaterialUpgrade } from './materials.mjs';
export * from './materials.mjs';
import { isPackagePath, PluginError } from './contract.mjs';
export const THEME_TOKENS = Object.freeze(['background', 'surface', 'surfaceRaised', 'textPrimary', 'textMuted', 'border', 'accent', 'accentForeground', 'selection', 'focus', 'danger', 'warning', 'success']);
export const THEME_ASSET_SLOTS = Object.freeze({
    fonts: Object.freeze(['ui', 'lyrics', 'mono']),
    icons: Object.freeze(['play', 'pause', 'previous', 'next', 'queue']),
    backgrounds: Object.freeze(['app', 'player', 'lyrics'])
});
export const THEME_LIMITS = Object.freeze({
    document: 16 * 1024,
    fonts: 512 * 1024,
    icons: 64 * 1024,
    backgrounds: 768 * 1024,
    total: 2 * 1024 * 1024
});
const color = value => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value);
const map = (value, keys, entry) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([key, data]) => keys.includes(key) && entry(data));
const assetPaths = (kind, slots, input) => map(input, slots, value => isPackagePath(value) && /^(?:assets|themes)\//.test(value) && value.endsWith(kind === 'fonts' ? '.woff2' : '.png'));
const range = (max) => value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;
const alpha = range(1);
function fields(checks) {
    return value => map(value, Object.keys(checks), () => true) && Object.keys(value).length > 0 && Object.entries(value).every(([key, item]) => checks[key]?.(item));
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
};
const validMaterial = fields({ ...layers, light: fields(layers), dark: fields(layers) });
export function validateThemeDocument(document) {
    const channels = ['light', 'dark'];
    const types = Object.keys(THEME_ASSET_SLOTS);
    if (document && typeof document === 'object' && 'values' in document)
        document = expandValues(document, document.values);
    const source = document;
    if (!map(document, [...channels, ...types, 'material', 'recipes', 'bindings', 'values'], () => true) ||
        (source.material !== undefined && !validMaterial(source.material)) ||
        channels.some(mode => source[mode] !== undefined && !map(source[mode], THEME_TOKENS, color)) ||
        types.some(kind => source[kind] !== undefined && !assetPaths(kind, THEME_ASSET_SLOTS[kind], source[kind]))) {
        throw new PluginError('invalid_argument', 'Invalid plugin theme document');
    }
    const result = document;
    compileMaterials(result, 'light');
    compileMaterials(result, 'dark');
    return result;
}
/** A normal JSON parse discards duplicate keys. Count decoded key occurrences
 * before accepting the parsed value, including escaped spellings of a key. */
export function parseThemeDocument(text) {
    if (new TextEncoder().encode(text).length > THEME_LIMITS.document)
        throw new PluginError('invalid_argument', 'Invalid plugin theme size');
    let keys = 0;
    const value = JSON.parse(text, (_, v) => {
        if (v && typeof v === 'object' && !Array.isArray(v))
            keys += Object.keys(v).length;
        return v;
    });
    const count = Array.from(text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/g)).filter(m => m[0].endsWith(':')).length;
    if (keys !== count)
        throw new PluginError('invalid_argument', 'Invalid plugin theme duplicate key');
    return validateThemeDocument(value);
}
// Resolve authoring references in both modes. Intern repeated paints within
// this document only. Old themes are never reserialized by the packager.
export function packageTheme(doc) {
    if (!needsMaterialUpgrade(doc))
        return doc;
    const { material, recipes, values, bindings, ...base } = doc;
    const light = compileMaterials(doc, 'light'), dark = compileMaterials(doc, 'dark');
    const output = { ...base };
    const backgrounds = {};
    if (material?.background)
        backgrounds.background = material.background;
    for (const mode of ['light', 'dark']) {
        const background = material?.[mode]?.background;
        if (background)
            backgrounds[mode] = { background };
    }
    if (Object.keys(backgrounds).length)
        output.material = backgrounds;
    const groups = new Map();
    for (const target of Object.keys({ ...light, ...dark })) {
        const a = light[target], b = dark[target];
        const id = JSON.stringify(JSON.stringify(a) === JSON.stringify(b) ? a : { light: a, dark: b });
        const names = groups.get(id) ?? [];
        names.push(target);
        groups.set(id, names);
    }
    if (!groups.size)
        return doc;
    output.bindings = {};
    let index = 0;
    for (const [id, targets] of groups) {
        const value = JSON.parse(id);
        if (targets.length === 1) {
            output.bindings[targets[0]] = value;
            continue;
        }
        const name = 'paint' + index++;
        output.recipes ??= {};
        output.recipes[name] = value;
        for (const target of targets)
            output.bindings[target] = name;
    }
    return validateThemeDocument(output);
}
const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
const uint32 = (bytes, index) => bytes[index] * 0x1000000 + bytes[index + 1] * 0x10000 + bytes[index + 2] * 0x100 + bytes[index + 3];
export function validThemeAsset(kind, bytes) {
    if (!(bytes instanceof Uint8Array) || !Object.hasOwn(THEME_ASSET_SLOTS, kind) || bytes.length > THEME_LIMITS[kind])
        return false;
    if (kind === 'fonts') {
        return bytes.length >= 48 && uint32(bytes, 0) === 0x774f4632 && uint32(bytes, 8) === bytes.length && uint32(bytes, 16) > 0 && uint32(bytes, 16) <= 3 * 1024 * 1024;
    }
    const dimension = kind === 'icons' ? 128 : 2048;
    return bytes.length >= 45 && pngHeader.every((byte, index) => bytes[index] === byte) && [uint32(bytes, 16), uint32(bytes, 20)].every(size => size > 0 && size <= dimension);
}
export const ICON_THEME_LIMIT = 256 * 1024;
const iconOptions = ['viewBox', 'mode', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin'];
const validSlot = (name) => name.length <= 64 && /^[a-z]/.test(name) && !/\s/.test(name) && name.split('-').every(part => /^[a-z0-9]+$/.test(part));
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const pathData = (value) => typeof value === 'string' && value.length <= 8192 && /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/.test(value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const decimal = /^[+-]?(?:\d+|\d+\.\d*|\.\d+)$/;
const exponent = /^[+-]?\d+$/;
function validViewBoxNumber(value) {
    const parts = value.split(/[eE]/);
    return parts.length <= 2 && decimal.test(parts[0]) && (parts.length === 1 || exponent.test(parts[1])) && Number.isFinite(Number(value));
}
const viewBox = (value) => {
    if (typeof value !== 'string')
        return false;
    const groups = value.split(',').map(group => group.trim());
    if (groups.some(group => !group))
        return false;
    const parts = groups.flatMap(group => group.split(/\s+/));
    if (parts.length !== 4 || !parts.every(validViewBoxNumber))
        return false;
    return Number(parts[2]) > 0 && Number(parts[3]) > 0;
};
const iconOption = (key, value) => {
    switch (key) {
        case 'viewBox':
            return viewBox(value);
        case 'mode':
            return value === 'fill' || value === 'stroke';
        case 'strokeWidth':
            return finite(value) && value > 0;
        case 'strokeLinecap':
            return ['butt', 'round', 'square'].includes(value);
        case 'strokeLinejoin':
            return ['miter', 'round', 'bevel'].includes(value);
        default:
            return false;
    }
};
const iconPaint = (value) => value === 'none' || value === 'currentColor' || (typeof value === 'string' && [4, 7, 9].includes(value.length) && /^#[0-9a-f]+$/i.test(value) && !/\s/.test(value));
const iconPath = (value) => pathData(value) ||
    (map(value, ['d', 'fillRule', 'opacity', 'fill', 'darkFill', 'stroke', 'darkStroke', 'strokeWidth'], () => true) &&
        pathData(value.d) &&
        Object.entries(value).every(([key, field]) => {
            switch (key) {
                case 'd':
                    return true;
                case 'fillRule':
                    return field === 'nonzero' || field === 'evenodd';
                case 'opacity':
                    return finite(field) && field >= 0 && field <= 1;
                case 'strokeWidth':
                    return iconOption(key, field);
                default:
                    return iconPaint(field);
            }
        }));
const iconPaths = (value) => Array.isArray(value) && value.length > 0 && value.length <= 16 && Array.from(value).every(iconPath);
const iconShape = (icon) => iconPaths(icon) || (map(icon, [...iconOptions, 'paths', 'filled'], () => true) && iconPaths(icon.paths) && Object.entries(icon).every(([key, value]) => key === 'paths' || (key === 'filled' ? iconPaths(value) : iconOption(key, value))));
export function validateIconThemeDocument(document, byteLength) {
    const source = document;
    if (!map(document, ['format', 'defaults', 'icons'], () => true) ||
        source.format !== 'vector-v1' ||
        (hasOwn(source, 'defaults') && (!map(source.defaults, iconOptions, () => true) || !Object.entries(source.defaults).every(([key, value]) => iconOption(key, value)))) ||
        source.icons === null ||
        typeof source.icons !== 'object' ||
        Array.isArray(source.icons) ||
        !Object.entries(source.icons).every(([key, value]) => validSlot(key) && iconShape(value)) ||
        (byteLength ?? new TextEncoder().encode(JSON.stringify(document)).length) > ICON_THEME_LIMIT) {
        throw new PluginError('invalid_argument', 'Invalid plugin icon theme document');
    }
    return document;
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
];
