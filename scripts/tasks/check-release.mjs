import {forwardedArgs, runCommand} from './run.mjs'

runCommand('npm run format:check')
runCommand('npm run check:ui -- --static-only')
runCommand('npm run check:css-compat')
runCommand('npm run build')
runCommand('npm run lint', forwardedArgs(2))
