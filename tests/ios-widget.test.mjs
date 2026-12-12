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
precondition(Set(fields.keys) == ["title", "artist", "playing", "canSkip", "token", "cover", "recent", "position", "duration", "updatedAt", "rate"])
let location = URL(fileURLWithPath: CommandLine.arguments[1])
precondition(WidgetSnapshot.read(at: nil) == nil)
try data.write(to: location)
precondition(WidgetSnapshot.read(at: location) == nil)
try PropertyListEncoder().encode(WidgetSnapshot(model: nil)).write(to: location)
precondition(WidgetSnapshot.read(at: location) != nil && WidgetSnapshot.read(at: location)?.model == nil)
try PropertyListEncoder().encode(WidgetSnapshot(model: snapshot)).write(to: location)
precondition(WidgetSnapshot.read(at: location)?.model?.token == snapshot.token)
let start = Date()
let clock = WidgetClock(position: 15, duration: 100, rate: 1, date: start)
precondition(!clock.needsUpdate(WidgetClock(position: 45, duration: 100, rate: 1, date: start.addingTimeInterval(30))))
precondition(clock.needsUpdate(WidgetClock(position: 28, duration: 100, rate: 1, date: start.addingTimeInterval(30))))
func state(_ session: String, _ queue: Int64, playing: Bool = true, skip: Bool = false) -> WidgetPlayback {
    WidgetPlayback(account: "account", session: session, sourceRevision: 1, queueOwner: "owner", queueVersion: queue,
                   title: "曲名", artist: "歌手", playing: playing, canSkip: skip)
}
let active = state("current", 1)
precondition(active != state("other", 1) && active != state("current", 2))
precondition(active.accepts(.pause) && !active.accepts(.play))
precondition(!active.accepts(.previous) && !active.accepts(.next))
let paused = state("current", 1, playing: false, skip: true)
precondition(paused.accepts(.play) && !paused.accepts(.pause) && paused.accepts(.next))

// Exercise both real audio intents with no shared file and a stand-in player.
var now = state("current", 1, skip: true)
var last: WidgetPlayback?
var commands: [WidgetTransport] = []
let observer = WidgetPlayback.observe { input in
    guard let command = now.command(input, expected: "bound", previous: last) else { return false }
    commands.append(command)
    return true
}
_ = try await RemotePlaybackIntent(.previous).perform()
_ = try await RemotePlaybackIntent(.toggle).perform()
now = paused
_ = try await RemotePlaybackIntent(.toggle).perform()
_ = try await RemotePlaybackIntent(.next).perform()
precondition(commands == [.previous, .pause, .play, .next])
let bound: [AnyHashable: Any] = ["action": "play", "remote": false, "token": "bound", "recentOnly": false]
precondition(now.command(bound, expected: "bound", previous: active) == nil)
precondition(now.command(bound, expected: "expired", previous: now) == nil)
let retry: [AnyHashable: Any] = ["action": "toggle", "remote": true, "recentOnly": true]
precondition(now.command(retry, expected: "", previous: nil) == nil)
now.recent = true
precondition(now.command(retry, expected: "", previous: nil) == .play && !now.accepts(.next))
last = now
_ = try await PlaybackIntent(.play, token: "bound").perform()
precondition(commands.count == 5 && commands.last == .play)
NotificationCenter.default.removeObserver(observer)`
    )
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- use the active Xcode toolchain
    execFileSync('xcrun', ['swiftc', '-target', (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macosx14.0', 'native/ios-widget/PlaybackIntent.swift', 'native/ios-player/ios/Sources/PlaybackWidgetModel.swift', program, '-o', join(root, 'cases')])
    execFileSync(join(root, 'cases'), [join(root, 'snapshot.plist')])
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})
