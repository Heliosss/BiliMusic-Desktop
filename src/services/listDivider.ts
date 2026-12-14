/** 测试开关：列表歌曲之间的分割线显示/隐藏（仅移动端玻璃主题环境自带）。 */
const KEY = 'bilimusic-list-divider'

export type ListDivider = 'on' | 'off'

export function readListDivider(): ListDivider {
  try {
    return localStorage.getItem(KEY) === 'on' ? 'on' : 'off'
  } catch {
    return 'off'
  }
}

function apply(value: ListDivider) {
  document.documentElement.dataset.listDivider = value
}

export function setListDivider(value: ListDivider) {
  try {
    localStorage.setItem(KEY, value)
  } catch {
    /* ignore */
  }
  apply(value)
}

export function installListDivider() {
  apply(readListDivider())
}