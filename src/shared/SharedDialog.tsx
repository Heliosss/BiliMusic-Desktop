import {createContext, useContext, type ReactNode} from 'react'
import {CollectionDialog} from './CollectionDialog'

export type SharedDialogScrollLayout = {readonly label: string; readonly footer: ReactNode; readonly footerClassName?: string}

export type SharedDialogProps = {
  readonly title: string
  readonly onClose: () => void
  readonly children: ReactNode
  readonly className?: string
  readonly trusted?: boolean
  readonly mobileSheet?: boolean
  readonly stacked?: boolean
  readonly canClose?: () => boolean
  readonly scrollLayout?: SharedDialogScrollLayout
}

export type SharedDialogRenderer = (props: SharedDialogProps) => ReactNode

const SharedDialogContext = createContext<SharedDialogRenderer | null>(null)

export function SharedDialogProvider({renderer, children}: {readonly renderer: SharedDialogRenderer; readonly children: ReactNode}) {
  return <SharedDialogContext.Provider value={renderer}>{children}</SharedDialogContext.Provider>
}

export function SharedDialog(props: SharedDialogProps) {
  const renderer = useContext(SharedDialogContext)
  return renderer ? <>{renderer(props)}</> : <CollectionDialog {...props} />
}
