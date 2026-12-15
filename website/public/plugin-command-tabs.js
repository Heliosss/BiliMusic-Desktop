// Switch the plugin toolchain commands between the recommended Vite flow and the
// lightweight CLI. Only the visible panel's copy button is interactive.
for (const tabs of document.querySelectorAll('[data-command-tabs]')) {
  const buttons = [...tabs.querySelectorAll('[role="tab"]')]
  const panels = buttons.map(button => document.getElementById(button.getAttribute('aria-controls')))
  if (!buttons.length || panels.some(panel => !panel)) continue

  const select = index => {
    for (const [i, button] of buttons.entries()) {
      const selected = i === index
      button.setAttribute('aria-selected', String(selected))
      button.tabIndex = selected ? 0 : -1
      panels[i].hidden = !selected
    }
  }

  for (const [index, button] of buttons.entries()) {
    button.addEventListener('click', () => select(index))
    button.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
      select(next)
      buttons[next].focus()
    })
  }

  select(
    Math.max(
      0,
      buttons.findIndex(button => button.getAttribute('aria-selected') === 'true')
    )
  )
}
