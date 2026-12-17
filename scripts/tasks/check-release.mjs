import {forwardedArgs, runCommand} from './run.mjs'

runCommand('pnpm run format:check')
runCommand('pnpm run check:ui --static-only')
runCommand('pnpm run check:css-compat')
runCommand('pnpm run build')
runCommand('pnpm run lint', forwardedArgs(2))
