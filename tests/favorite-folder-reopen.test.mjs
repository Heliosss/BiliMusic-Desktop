import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import * as queries from '@tanstack/react-query'
import {loadComponent} from './helpers/component-bundle.mjs'
import {installDom, removeDom} from './helpers/jsdom.mjs'

test('reopening the Bilibili import tab refreshes newly created folders within the normal cache window', async () => {
  const dom = installDom()
  const testing = await import('@testing-library/react')
  const client = new queries.QueryClient({defaultOptions: {queries: {staleTime: 30_000, retry: false}}})
  try {
    let folders = [{id: 1, title: '原收藏夹', media_count: 1}]
    const {FavoriteFolderImport} = await loadComponent('src/features/library/FavoriteFolderImport.tsx', {
      '@tanstack/react-query': queries,
      '../../services/accountScope': {accountEpoch: () => 1},
      '../../services/desktopApi': {getAccountProfile: async () => ({loggedIn: true, userId: 1}), getFavoriteFolders: async () => folders},
      '../../services/linkedFolders': {},
      '../../services/mediaSources': {},
      '../../services/playlistImport': {},
      './linkedAutoMatch': {useLinkedAutoMatch: () => null}
    })
    const tab = active => createElement(queries.QueryClientProvider, {client}, createElement(FavoriteFolderImport, {active, busy: false}))
    const view = testing.render(tab(true))
    testing.fireEvent.click(await view.findByText('原收藏夹'))
    view.rerender(tab(false))
    folders = [{id: 2, title: '新收藏夹', media_count: 2}]
    view.rerender(tab(true))
    await view.findByText('新收藏夹')
    assert.equal(view.queryByText('原收藏夹'), null)
    assert.equal(view.getByRole('button', {name: '关联收藏夹'}).disabled, true)
  } finally {
    testing.cleanup()
    client.clear()
    removeDom(dom)
  }
})
