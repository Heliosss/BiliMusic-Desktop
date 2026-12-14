import type {ComponentPropsWithRef} from 'react'
// Keep one DOM element per layer. Gestures, navigation animations and native
// view exclusion all measure this same node.
type Div = ComponentPropsWithRef<'div'>
type Panel = ComponentPropsWithRef<'section'>
export function OverlayRoot({mode = 'dialog', className = '', children, ...props}: Div & {readonly mode?: 'dialog' | 'sheet' | 'comments' | 'import'}) {
  return (
    <div {...props} className={className + ' ui-frame-layer'} data-ui-layer={mode}>
      {children}
    </div>
  )
}
export function Dialog(props: Panel) {
  return <section role="dialog" aria-modal="true" {...props} data-material-role="overlay" data-ui-panel="dialog" />
}
export function Sheet(props: Panel) {
  return <section role="dialog" aria-modal="true" {...props} data-material-role="overlay" data-ui-panel="sheet" />
}
export function PageFrame(props: Panel) {
  return <section {...props} data-material-role="canvas" data-ui-page="" />
}
export function Popover(props: Div) {
  return <div {...props} data-material-role="overlay" data-ui-popover="" />
}
