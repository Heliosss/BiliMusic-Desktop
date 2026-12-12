// Overlay Tauri's generated XcodeGen spec. Regeneration keeps the Rust script,
// assets and platform settings intact without editing the generated pbxproj.
import {execFileSync} from 'node:child_process'
import {readFile, writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {mobileVersion} from './mobile-version.mjs'

export async function prepareWidget(root) {
  const load = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))
  const {identifier, bundle} = await load('../src-tauri/tauri.ios.conf.json')
  const version = mobileVersion((await load('../package.json')).version)
  const group = process.env.BILIMUSIC_IOS_WIDGET_GROUP || `group.${identifier}`
  if (!/^group\.[a-zA-Z0-9.-]+$/.test(group)) throw new Error('Invalid widget App Group identifier')
  const shared = {
    CFBundleDisplayName: 'BiliMusic',
    CFBundleShortVersionString: version.nativeVersion,
    CFBundleVersion: version.iosBundleVersion,
    BiliMusicWidgetGroup: group
  }
  // ios init merges this plist after generating the project. Preserve that merge on ios:prepare too.
  const plist = fileURLToPath(new URL('../src-tauri/Info.ios.plist', import.meta.url))
  const appInfo = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', plist], {encoding: 'utf8'}))
  const permissions = {'com.apple.security.application-groups': [group]}
  const model = {path: '../../../native/ios-player/ios/Sources/PlaybackWidgetModel.swift'}
  const widget = '../../../native/ios-widget'
  const spec = {
    include: ['project.yml'],
    targets: {
      'bilimusic-desktop_iOS': {
        sources: [model, {path: `${widget}/PlaybackIntent.swift`}],
        dependencies: [{target: 'BiliMusicWidget', embed: true}],
        info: {properties: {...appInfo, ...shared}},
        entitlements: {properties: permissions}
      },
      BiliMusicWidget: {
        type: 'app-extension',
        platform: 'iOS',
        deploymentTarget: bundle.iOS.minimumSystemVersion,
        sources: [model, {path: widget}, {path: '../../../public/app-icon.png', buildPhase: 'resources'}],
        settings: {
          base: {
            PRODUCT_BUNDLE_IDENTIFIER: `${identifier}.playback`,
            APPLICATION_EXTENSION_API_ONLY: 'YES',
            SKIP_INSTALL: 'YES',
            SWIFT_VERSION: '5.0',
            TARGETED_DEVICE_FAMILY: '1,2'
          }
        },
        info: {
          path: 'BiliMusicWidget/Info.plist',
          properties: {...shared, NSExtension: {NSExtensionPointIdentifier: 'com.apple.widgetkit-extension'}}
        },
        entitlements: {path: 'BiliMusicWidget/BiliMusicWidget.entitlements', properties: permissions}
      }
    }
  }
  await writeFile(new URL('widget.yml', root), JSON.stringify(spec, null, 2) + '\n')
  execFileSync('xcodegen', ['generate', '--spec', 'widget.yml'], {cwd: root, stdio: 'inherit'})
}
