import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'

const stubs = {
  react: 'export const {useState}=fixture.hooks',
  '@tanstack/react-query': 'export const useQuery=options=>{fixture.queries.push(options);return fixture.query}',
  '@tauri-apps/api/core': 'export const invoke=(command,args)=>fixture.invoke(command,args)',
  desktopApi: 'export const inDesktopShell=true;export const commandErrorMessage=String',
  SettingsDisclosure: 'export const SettingsDisclosure=()=>null'
}
const {
  outputFiles: [output]
} = await build({
  entryPoints: ['src/features/settings/StorageOverviewSettings.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react/jsx-runtime', '../../shared/icons'],
  loader: {'.css': 'empty'},
  plugins: [
    {
      name: 'storage-overview-fixtures',
      setup(builder) {
        builder.onResolve({filter: /^(?:react|@tanstack\/react-query|@tauri-apps\/api\/core)$|\/(desktopApi|SettingsDisclosure)$/}, ({path}) => ({
          path: Object.hasOwn(stubs, path) ? path : path.split('/').at(-1),
          namespace: 'fixture'
        }))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, ({path}) => ({contents: stubs[path]}))
      }
    }
  ]
})

function setup() {
  const states = []
  let state = 0
  const queries = []
  const invocations = []
  const fixture = {
    hooks: {
      useState(initial) {
        const index = state++
        if (!(index in states)) states[index] = initial
        return [states[index], value => (states[index] = value)]
      }
    },
    queries,
    query: {isPending: false, error: null, data: undefined, isFetching: false, refetch: async () => undefined},
    invoke: (...args) => {
      invocations.push(args)
      return Promise.resolve({volumes: [], consumers: [], totalBytes: 0})
    }
  }
  const mod = {exports: {}}
  const require = createRequire(import.meta.url)
  new Function('require', 'module', 'exports', 'fixture', output.text)(name => require(name === '../../shared/icons' ? 'lucide-react' : name), mod, mod.exports, fixture)
  return {
    invocations,
    queries,
    render() {
      state = 0
      return mod.exports.StorageOverviewSettings()
    }
  }
}

test('storage overview only queries while the panel is expanded', () => {
  const {invocations, queries, render} = setup()
  const initial = render()
  assert.equal(queries.at(-1).queryKey[0], 'storage-overview')
  assert.equal(queries.at(-1).enabled, false)
  assert.equal(invocations.length, 0)

  initial.props.onToggle(true)
  render()
  assert.equal(queries.at(-1).enabled, true)

  initial.props.onToggle(false)
  render()
  assert.equal(queries.at(-1).enabled, false)
  assert.equal(invocations.length, 0)
})
