import {mobileVersion} from './mobile-version.mjs'
import {readdir, mkdir, mkdtemp, cp, rename, rm, readFile, writeFile} from 'node:fs/promises'
import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {createHash} from 'node:crypto'
const root = resolve(import.meta.dirname, '..')
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version
const expected = mobileVersion(version)
const output = resolve(process.argv[2] || join(root, 'src-tauri/target/ios-unsigned'))
const archives = []
async function find(dir) {
  for (const entry of await readdir(dir, {withFileTypes: true})) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const path = join(dir, entry.name)
    if (entry.name.endsWith('.xcarchive')) archives.push(path)
    else if (entry.name !== 'DerivedData') await find(path)
  }
}
await find(join(root, 'src-tauri/gen/apple'))
if (archives.length !== 1) throw new Error(`Expected one device archive, found ${archives.length}. Start with a clean iOS build directory.`)
const appsRoot = join(archives[0], 'Products/Applications')
const apps = (await readdir(appsRoot)).filter(name => name.endsWith('.app'))
if (apps.length !== 1) throw new Error('Expected one iPhone application')
const temp = await mkdtemp(join(tmpdir(), 'bilimusic-ipa-'))
function run(cmd, args) {
  const result = spawnSync(cmd, args, {encoding: 'utf8'})
  if (result.status !== 0) throw new Error(`${cmd}: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}
try {
  const app = join(temp, 'Payload', 'BiliMusic.app')
  await mkdir(join(temp, 'Payload'))
  await cp(join(appsRoot, apps[0]), app, {recursive: true})
  // A regenerated local Xcode project can copy the Rust static archive as a
  // resource. It is already linked into the executable and has no runtime use.
  await rm(join(app, 'libapp.a'), {force: true})
  const plist = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', join(app, 'Info.plist')]))
  if (plist.CFBundleShortVersionString !== expected.nativeVersion || plist.CFBundleVersion !== expected.iosBundleVersion || plist.CFBundleIdentifier !== 'app.bilimusic.ios') throw new Error('iOS bundle identity/version mismatch')
  if (!plist.CFBundleSupportedPlatforms?.includes('iPhoneOS')) throw new Error('A real-device build is required, not a simulator')
  if (!plist.UIBackgroundModes?.includes('audio')) throw new Error('Background audio capability is missing')
  const arch = run('lipo', ['-archs', join(app, plist.CFBundleExecutable)])
  if (arch !== 'arm64') throw new Error(`Unexpected device architectures: ${arch}`)
  const widget = join(app, 'PlugIns', 'BiliMusicWidget.appex')
  const extension = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', join(widget, 'Info.plist')]))
  if (
    extension.NSExtension?.NSExtensionPointIdentifier !== 'com.apple.widgetkit-extension' ||
    extension.CFBundleIdentifier !== `${plist.CFBundleIdentifier}.playback` ||
    extension.CFBundleShortVersionString !== plist.CFBundleShortVersionString ||
    extension.CFBundleVersion !== plist.CFBundleVersion ||
    extension.MinimumOSVersion !== plist.MinimumOSVersion ||
    !extension.CFBundleSupportedPlatforms?.includes('iPhoneOS') ||
    run('lipo', ['-archs', join(widget, extension.CFBundleExecutable)]) !== arch
  )
    throw new Error('Missing or incompatible BiliMusic playback widget')
  const group = plist.BiliMusicWidgetGroup
  if (!group || extension.BiliMusicWidgetGroup !== group) throw new Error('iOS App Group mismatch')

  // The default artifact remains unsigned. Some sideloaders read the requested
  // App Groups only from Mach-O entitlements before signing with the user's team.
  const signingHints = process.env.BILIMUSIC_IOS_WIDGET_SIGNING_HINTS === '1'
  const hints = join(temp, 'WidgetGroup.plist')
  if (signingHints) {
    await writeFile(hints, JSON.stringify({'com.apple.security.application-groups': [group]}))
    run('plutil', ['-convert', 'xml1', hints])
  }
  for (const [bundle, info] of [
    [widget, extension],
    [app, plist]
  ]) {
    await rm(join(bundle, 'embedded.mobileprovision'), {force: true})
    await rm(join(bundle, '_CodeSignature'), {recursive: true, force: true})
    if (signingHints) {
      // Sign a standalone Mach-O. Signing inside the bundle also creates
      // a _CodeSignature resource seal, which is incompatible with an unsigned IPA.
      const executable = join(temp, 'widget-signing-input')
      const destination = join(bundle, info.CFBundleExecutable)
      await rename(destination, executable)
      run('codesign', ['--force', '--sign', '-', '--identifier', info.CFBundleIdentifier, '--timestamp=none', '--entitlements', hints, executable])
      const xml = run('codesign', ['--display', '--entitlements', '-', '--xml', executable])
      if (!xml.includes(`<string>${group}</string>`)) throw new Error('Missing widget signing hints')
      await rename(executable, destination)
    }
  }
  await mkdir(output, {recursive: true})
  const filename = `BiliMusic_${version}_iOS_arm64-unsigned.ipa`
  const path = join(output, filename)
  await rm(path, {force: true})
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', join(temp, 'Payload'), path])
  const bytes = await readFile(path)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const source = run('git', ['-C', root, 'rev-parse', 'HEAD'])
  await writeFile(join(output, 'SHA256SUMS.txt'), `${sha256}  ${filename}\n`)
  await writeFile(
    join(output, 'build-info.json'),
    JSON.stringify(
      {
        version,
        build: expected.build,
        nativeVersion: plist.CFBundleShortVersionString,
        buildNumber: plist.CFBundleVersion,
        bundleId: plist.CFBundleIdentifier,
        source,
        signed: false,
        widget: {bundleId: extension.CFBundleIdentifier, group, signingHints},
        platform: 'iOS',
        architecture: arch,
        minimumSystemVersion: plist.MinimumOSVersion,
        bytes: bytes.length,
        sha256
      },
      null,
      2
    ) + '\n'
  )
  console.log(JSON.stringify({path, bytes: bytes.length, sha256, source}))
} finally {
  await rm(temp, {recursive: true, force: true})
}
