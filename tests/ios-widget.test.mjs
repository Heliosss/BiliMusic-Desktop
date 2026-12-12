import test from 'node:test'
import {mkdtemp, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'

test('widget snapshots exclude private playback state and reject unavailable controls', {skip: process.platform !== 'darwin'}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bilimusic-widget-'))
  try {
    const program = join(root, 'main.swift')
    await writeFile(
      program,
      `import Foundation
let group = "group.app.bilimusic.ios"
let assigned = ["group.other.team", group + ".team"]
precondition(PlaybackWidgetModel.groupIdentifiers(group, assigned: assigned) == [group + ".team", group])
let snapshot = PlaybackWidgetModel(title: "曲名", artist: "歌手", playing: true, canSkip: false, token: "action", cover: Data([1, 2]))
let data = try PropertyListEncoder().encode(snapshot)
let decoded = try PropertyListDecoder().decode(PlaybackWidgetModel.self, from: data)
precondition(decoded.cover == snapshot.cover && decoded.title == snapshot.title)
let fields = try PropertyListSerialization.propertyList(from: data, format: nil) as! [String: Any]
precondition(Set(fields.keys) == ["title", "artist", "playing", "canSkip", "token", "cover"])
func state(_ session: String, _ queue: Int64, playing: Bool = true, skip: Bool = false) -> WidgetPlayback {
    WidgetPlayback(account: "account", session: session, sourceRevision: 1, queueOwner: "owner", queueVersion: queue,
                   title: "曲名", artist: "歌手", playing: playing, canSkip: skip)
}
let active = state("current", 1)
precondition(active != state("other", 1) && active != state("current", 2))
precondition(active.accepts(.pause) && !active.accepts(.play))
precondition(!active.accepts(.previous) && !active.accepts(.next))
let paused = state("current", 1, playing: false, skip: true)
precondition(paused.accepts(.play) && !paused.accepts(.pause) && paused.accepts(.next))`
    )
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- use the active Xcode toolchain
    execFileSync('xcrun', ['swiftc', 'native/ios-player/ios/Sources/PlaybackWidgetModel.swift', program, '-o', join(root, 'cases')])
    execFileSync(join(root, 'cases'))
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})
