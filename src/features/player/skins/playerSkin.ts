import {create} from 'zustand'

export const playerSkins = {
  default: '默认',
  silver: '银色经典',
  eclipse: '星蚀',
  clear: '透明橙',
  vinyl: '复古黑胶',
  stardust: '星尘',
  lake: '满船清梦'
} as const
export type PlayerSkin = keyof typeof playerSkins
export type WheelSkin = Exclude<PlayerSkin, 'default'>
const key = 'bilimusic-player-skin'

export function readPlayerSkin(): PlayerSkin {
  try {
    const name = localStorage.getItem(key)
    if (name && Object.prototype.hasOwnProperty.call(playerSkins, name)) return name as PlayerSkin
  } catch {
    // A blocked storage area should not prevent startup.
  }
  return 'default'
}

export const usePlayerSkin = create<{skin: PlayerSkin; select: (skin: PlayerSkin) => void}>(set => ({
  skin: readPlayerSkin(),
  select(skin) {
    set({skin})
    try {
      localStorage.setItem(key, skin)
    } catch {
      // Keep the in-memory selection for this session.
    }
  }
}))

// atan2 wraps from +π to -π when the finger crosses nine o'clock.
export function wheelDelta(from: number, to: number) {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from))
}
