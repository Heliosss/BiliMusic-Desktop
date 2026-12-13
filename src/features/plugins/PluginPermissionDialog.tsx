import {useState} from 'react'
import {ShieldCheck} from '../../shared/icons'
import {pluginPermissionLabel, usePluginStore, type PluginPermissionConsent} from '../../services/pluginRegistry'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {describePluginPermissionScope} from './pluginPermissionScope'

const consentCopy = {
  install: {description: '请确认此插件申请的权限。', confirm: '授权并安装'},
  update: {description: '更新此插件需要确认以下权限。', confirm: '授权并更新'},
  grant: {description: '此插件正在申请以下权限。', confirm: '允许'}
} as const

export function PluginPermissionDialog() {
  const request = usePluginStore(state => state.permissionConsent)
  const [selection, setSelection] = useState<{request: PluginPermissionConsent; omitted: string[]}>()
  if (!request) return null
  const copy = consentCopy[request.action]
  const omitted = selection?.request === request ? selection.omitted : []
  const canChoose = request.action !== 'grant' && request.permissions.some(permission => permission.required === false)
  return (
    <CollectionDialog
      trusted
      title="授权插件"
      stacked
      className="plugin-permission-consent"
      onClose={() => request.finish(false)}
      scrollLayout={{
        label: '权限和范围',
        footer: (
          <>
            <button type="button" className="collection-flat-button" onClick={() => request.finish(false)}>
              取消
            </button>
            <button type="button" className="collection-primary" onClick={() => request.finish(true, omitted)}>
              {copy.confirm}
            </button>
          </>
        )
      }}
    >
      <div className="plugin-consent-intro">
        <span className="plugin-consent-mark" aria-hidden="true">
          <ShieldCheck size={20} />
        </span>
        <div className="plugin-consent-copy">
          <strong title={request.name}>{request.name}</strong>
          <p>{canChoose ? '可选权限默认勾选，可按需关闭。' : copy.description}</p>
        </div>
      </div>
      <ul className="plugin-consent-list">
        {request.permissions.map(permission => {
          const label = pluginPermissionLabel(permission)
          const optional = request.action !== 'grant' && permission.required === false
          return (
            <li key={permission.name}>
              {optional ? (
                <label className="plugin-consent-option">
                  <strong>{label}</strong>
                  <span>可选</span>
                  <input
                    type="checkbox"
                    checked={!omitted.includes(permission.name)}
                    onChange={event => {
                      setSelection({
                        request,
                        omitted: event.target.checked ? omitted.filter(name => name !== permission.name) : [...omitted, permission.name]
                      })
                    }}
                  />
                </label>
              ) : (
                <strong>{label}</strong>
              )}
              {describePluginPermissionScope(permission.scope).map(({label, value}, index) => (
                <span className="plugin-consent-scope" key={index}>
                  <span>{label}</span> {value}
                </span>
              ))}
            </li>
          )
        })}
      </ul>
    </CollectionDialog>
  )
}
