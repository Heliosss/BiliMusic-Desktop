import {create} from 'zustand'
import type {FloatingLanguage} from '../domain/lyricTimeline'
export const floatingLanguages = [
  {id: 'original', label: '原文'},
  {id: 'translation', label: '译文'},
  {id: 'bilingual', label: '双语'}
] as const
export type FloatingAlignment = 'edges' | 'center'
export type FloatingPreferences = {fontSize: number; locked: boolean; showUnlockButton: boolean; activeColor: string; inactiveColor: string; alignment: FloatingAlignment; language: FloatingLanguage}
const color = (value: unknown, fallback: string) => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : fallback)
export const lyricColors = [
  {name: '薄荷', activeColor: '#b4f3e9', inactiveColor: '#91a6b5'},
  {name: '晴蓝', activeColor: '#89d5ff', inactiveColor: '#d4e4ee'},
  {name: '暖金', activeColor: '#ffe29a', inactiveColor: '#e2ded1'},
  {name: '樱粉', activeColor: '#ffc2da', inactiveColor: '#ddd5e5'}
]
const key = 'bilimusic-floating-lyrics-style-v1'
export function readFloatingPreferences(raw: string | null): FloatingPreferences {
  try {
    const parsed: unknown = JSON.parse(raw || '{}')
    const value = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>
    return {
      fontSize: typeof value.fontSize === 'number' && Number.isFinite(value.fontSize) ? Math.min(48, Math.max(18, Math.round(value.fontSize))) : 28,
      locked: value.locked === true,
      showUnlockButton: value.showUnlockButton !== false,
      activeColor: color(value.activeColor, '#b4f3e9'),
      inactiveColor: color(value.inactiveColor, '#91a6b5'),
      alignment: value.alignment === 'center' ? 'center' : 'edges',
      language: value.language === 'translation' || value.language === 'bilingual' ? value.language : 'original'
    }
  } catch {
    return {fontSize: 28, locked: false, showUnlockButton: true, activeColor: '#b4f3e9', inactiveColor: '#91a6b5', alignment: 'edges', language: 'original'}
  }
}
function initial() {
  try {
    return readFloatingPreferences(localStorage.getItem(key))
  } catch {
    return readFloatingPreferences(null)
  }
}
export const useFloatingPreferences = create<FloatingPreferences & {update: (value: Partial<FloatingPreferences>) => void}>((set, get) => ({
  ...initial(),
  update: value => {
    const next = readFloatingPreferences(JSON.stringify({...get(), ...value}))
    try {
      localStorage.setItem(key, JSON.stringify(next))
    } catch {
      /* storage may be unavailable */
    }
    set(next)
  }
}))
export function applyFloatingPreferencesSnapshot(value: Partial<FloatingPreferences>) {
  const current = useFloatingPreferences.getState()
  useFloatingPreferences.setState(
    readFloatingPreferences(
      JSON.stringify({
        ...current,
        ...value
      })
    )
  )
}
window.addEventListener('storage', event => {
  if (event.key === key) useFloatingPreferences.setState(readFloatingPreferences(event.newValue))
})
