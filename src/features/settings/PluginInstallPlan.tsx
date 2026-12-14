import {CollectionDialog} from '../../shared/CollectionDialog'
import {useEffect, useState} from 'react'
import {invoke} from '@tauri-apps/api/core'
import {accountEpoch} from '../../services/accountScope'
import {describePluginPermissionScope} from '../plugins/pluginPermissionScope'
import {commandErrorMessage} from '../../services/userErrors'
import {pluginPermissionLabel, usePluginStore, type PluginInstallPlan as InstallPlan} from '../../services/pluginRegistry'

export function PluginInstallPlan({target, version, onClose}: Readonly<{target: string; version: string; onClose: () => void}>) {
  const [omitted, setOmitted] = useState<string[]>([])
  const [grantsOff, setGrantsOff] = useState<string[]>([])
  const [plan, setPlan] = useState<InstallPlan>()
  const [error, setError] = useState('')
  const [revision, reload] = useState(0)
  const busy = usePluginStore(state => state.busy)
  const actionError = usePluginStore(state => state.error)

  useEffect(() => {
    let current = true
    const account = accountEpoch()
    const clear = () => {
      current = false
      setPlan(undefined)
      setError('账号已切换，请重新检查安装计划。')
    }
    window.addEventListener('bilimusic-account-changing', clear)
    void invoke<InstallPlan>('plugin_install_plan', {target, version, omitted}).then(
      result => {
        if (current && account === accountEpoch()) setPlan(result)
      },
      cause => {
        if (current && account === accountEpoch()) setError(commandErrorMessage(cause))
      }
    )
    return () => {
      current = false
      window.removeEventListener('bilimusic-account-changing', clear)
    }
  }, [target, version, omitted, revision])

  function refresh() {
    setPlan(undefined)
    setError('')
    usePluginStore.setState({error: undefined})
    reload(value => value + 1)
  }

  function choose(id: string, included: boolean) {
    setPlan(undefined)
    setOmitted(values => (included ? values.filter(value => value !== id) : [...values, id]))
  }

  function togglePermission(key: string, enabled: boolean) {
    setGrantsOff(values => (enabled ? values.filter(value => value !== key) : [...values, key]))
  }

  async function apply() {
    if (!plan || busy) return
    const account = accountEpoch()
    const grants = Object.fromEntries(plan.packages.filter(row => !row.alreadyActive).map(row => [row.id, row.permissions.filter(permission => permission.required !== false || !grantsOff.includes(`${row.id}:${permission.name}`)).map(({name, scope}) => ({name, scope}))]))
    if ((await usePluginStore.getState().applyInstallPlan({id: plan.id, target, version, omitted, grants})) && account === accountEpoch()) onClose()
  }

  return (
    <CollectionDialog
      trusted
      title="确认安装计划"
      className="plugin-install-plan"
      onClose={onClose}
      canClose={() => !busy}
      scrollLayout={{
        label: '插件依赖和权限',
        footer: (
          <>
            <button type="button" className="collection-flat-button" disabled={Boolean(busy)} onClick={onClose}>
              取消
            </button>
            {actionError || error ? (
              <button type="button" className="collection-flat-button" disabled={Boolean(busy)} onClick={refresh}>
                重新检查
              </button>
            ) : (
              <button type="button" className="collection-primary" disabled={!plan || Boolean(busy)} onClick={() => void apply()}>
                {busy ? '准备安装中…' : '确认安装'}
              </button>
            )}
          </>
        )
      }}
    >
      {!plan && !error && <p role="status">正在检查插件依赖…</p>}
      {(error || actionError) && (
        <p className="plugin-error" role="alert">
          {error || actionError}
        </p>
      )}
      {plan && (
        <>
          <ul className="plugin-plan-packages">
            {plan.packages.map(row => (
              <li key={row.id}>
                <div className="plugin-plan-heading">
                  <div>
                    <strong>{row.name}</strong> <small>{row.version}</small>
                  </div>
                  <small>
                    {row.author.name} · 插件市场{row.alreadyActive ? ' · 已启用' : ''}
                  </small>
                </div>
                {!row.required && plan.optionalIds.includes(row.id) && (
                  <label>
                    <input type="checkbox" checked disabled={Boolean(busy)} onChange={() => choose(row.id, false)} />
                    随此插件安装
                  </label>
                )}
                {row.permissions.length > 0 && !row.alreadyActive && (
                  <ul className="plugin-permission-list">
                    {row.permissions.map(permission => {
                      const key = `${row.id}:${permission.name}`
                      return (
                        <li key={key}>
                          <label>
                            <input type="checkbox" checked={permission.required !== false || !grantsOff.includes(key)} disabled={Boolean(busy) || permission.required !== false} onChange={event => togglePermission(key, event.currentTarget.checked)} />
                            {pluginPermissionLabel(permission)}
                          </label>
                          {permission.required !== false && <small>运行所需</small>}
                          {describePluginPermissionScope(permission.scope).map(({label, value}, index) => (
                            <small className="plugin-plan-scope" key={`${label}:${index}`}>
                              {label} · {value}
                            </small>
                          ))}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </li>
            ))}
          </ul>
          {omitted
            .filter(id => plan.optionalIds.includes(id))
            .map(id => (
              <label key={id}>
                <input type="checkbox" checked={false} disabled={Boolean(busy)} onChange={() => choose(id, true)} />
                {id}
              </label>
            ))}
          {Object.entries(plan.skipped).map(([id, reason]) => (
            <p key={id} role="status">
              已跳过 {id}。{reason}
            </p>
          ))}
        </>
      )}
    </CollectionDialog>
  )
}
