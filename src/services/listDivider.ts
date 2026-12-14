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
    /* Ignore storage errors when persisting preference. */
  }
  apply(value)
}

export function installListDivider() {
  apply(readListDivider())
}
