import {DialogScrollRegion} from '../shared/DialogScrollRegion'
import type {SharedDialogProps} from '../shared/SharedDialog'
import {LargeDialog} from './LargeDialog'

export function renderLargeSharedDialog({title, onClose, children, className = '', canClose, scrollLayout}: SharedDialogProps) {
  const close = () => {
    if (!canClose || canClose()) onClose()
  }
  return (
    <LargeDialog title={title} onClose={close} className={className}>
      {scrollLayout ? (
        <>
          <DialogScrollRegion label={scrollLayout.label}>{children}</DialogScrollRegion>
          <footer className={scrollLayout.footerClassName ? `dialog-scroll-footer ${scrollLayout.footerClassName}` : 'dialog-scroll-footer'}>{scrollLayout.footer}</footer>
        </>
      ) : (
        children
      )}
    </LargeDialog>
  )
}
