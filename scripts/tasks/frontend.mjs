import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {forwardedArgs, runSteps} from './run.mjs'

const pluginSteps = ['pnpm run build:plugin-sdk', 'pnpm run build:plugin-ui']

export const commands = {
  dev: [...pluginSteps, 'vite'],
  'dev-large-screen': [...pluginSteps, 'vite --mode large-screen'],
  build: [...pluginSteps, 'tsc --noEmit', 'vite build'],
  'build-large-screen': [...pluginSteps, 'tsc --noEmit', 'vite build --mode large-screen'],
  preview: ['vite preview'],
  storybook: ['storybook dev --no-open --port 6006'],
  'storybook-build': ['storybook build --quiet --output-dir artifacts/ui-plugin/storybook']
}

function main() {
  const name = process.argv[2]
  if (!commands[name]) throw new Error(`Unknown frontend task: ${name}`)
  runSteps(commands[name], forwardedArgs())
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
