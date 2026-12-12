import Foundation

/// Only presentation data and an opaque action identifier cross the App Group boundary.
struct PlaybackWidgetModel: Codable {
    static let kind = "BiliMusicPlayback"
    static let notification = Notification.Name("app.bilimusic.ios.widget.command")

    let title: String
    let artist: String
    let playing: Bool
    let canSkip: Bool
    let token: String
    let cover: Data?
    var recent = false
    var position: Double = 0
    var duration: Double = 0
    var updatedAt = Date()
    var rate: Double = 1

    /// Some signers append the team to the group, others rename both bundle identifiers.
    static func groupIdentifiers(_ group: String, assigned: [String], hostID: String? = nil) -> [String] {
        var allowed = [group]
        if let hostID, !hostID.isEmpty, group == "group.app.bilimusic.ios" {
            allowed.append("group." + hostID)
        }
        var seen = Set<String>()
        return (assigned + allowed).filter { candidate in
            allowed.contains { candidate == $0 || candidate.hasPrefix($0 + ".") } &&
                seen.insert(candidate).inserted
        }
    }

    static let file: URL? = {
        let bundle = Bundle.main
        let host = bundle.bundleURL.pathExtension == "appex"
            ? Bundle(url: bundle.bundleURL.deletingLastPathComponent().deletingLastPathComponent()) : bundle
        guard let group = bundle.infoDictionary?["BiliMusicWidgetGroup"] as? String else { return nil }
        let assigned = [host, bundle].flatMap { $0?.infoDictionary?["ALTAppGroups"] as? [String] ?? [] }
        for name in groupIdentifiers(group, assigned: assigned, hostID: host?.bundleIdentifier) {
            if let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: name) {
                return container.appendingPathComponent("widget-playback.plist")
            }
        }
        return nil
    }()
}

/// A readable empty snapshot means the app confirmed that no track is available.
/// An unreadable file (also possible with mismatched entitlements) needs the standalone remote.
struct WidgetSnapshot: Codable {
    let model: PlaybackWidgetModel?
    private let format: Int

    init(model: PlaybackWidgetModel?) {
        self.model = model
        format = 1
    }

    static func read(at file: URL? = PlaybackWidgetModel.file) -> Self? {
        guard let file, let data = try? Data(contentsOf: file),
              let snapshot = try? PropertyListDecoder().decode(Self.self, from: data),
              snapshot.format == 1 else { return nil }
        return snapshot
    }
}

enum WidgetTransport: String {
    case play, pause, previous, next, toggle
}

/// Kept in the player process. A queue replacement, source change or account switch invalidates old controls.
struct WidgetPlayback: Equatable {
    let account: String
    let session: String
    let sourceRevision: Int64
    let queueOwner: String
    let queueVersion: Int64
    let title: String
    let artist: String
    let playing: Bool
    let canSkip: Bool
    var recent = false

    func accepts(_ command: WidgetTransport) -> Bool {
        switch command {
        case .play: return !playing
        case .pause: return playing && !recent
        case .previous, .next: return canSkip && !recent
        case .toggle: return false
        }
    }

    /// Both AudioPlaybackIntents send their commands on the main actor in this process.
    static func observe(_ handler: @escaping ([AnyHashable: Any]) -> Bool?) -> NSObjectProtocol {
        NotificationCenter.default.addObserver(
            forName: PlaybackWidgetModel.notification, object: nil, queue: nil
        ) { note in
            guard let input = note.userInfo, let reply = input["reply"] as? (Bool) -> Void,
                  let result = handler(input) else { return }
            reply(result)
        }
    }

    /// Snapshot buttons never fall back to controlling a different song. The separate
    /// remote is explicitly scoped to whatever is loaded at the instant of the tap.
    func command(_ input: [AnyHashable: Any], expected: String, previous: Self?) -> WidgetTransport? {
        guard let name = input["action"] as? String, let action = WidgetTransport(rawValue: name),
              let remote = input["remote"] as? Bool, let recentOnly = input["recentOnly"] as? Bool,
              !recentOnly || recent else { return nil }
        let token = input["token"] as? String
        let target: WidgetTransport
        if remote {
            guard token == nil else { return nil }
            switch action {
            case .toggle: target = playing ? .pause : .play
            case .previous, .next: target = action
            case .play, .pause: return nil
            }
        } else {
            guard let token, !token.isEmpty, token == expected, previous == self else { return nil }
            target = action
        }
        return accepts(target) ? target : nil
    }
}

/// WidgetKit advances the progress display. Re-anchor only on transport changes,
/// seeks and duration corrections, not lyric updates or ordinary playback ticks.
struct WidgetClock {
    let position: Double
    let duration: Double
    let rate: Double
    let date: Date

    init(position: Double, duration: Double, rate: Double, date: Date = Date()) {
        self.position = position.isFinite ? max(0, position) : 0
        self.duration = duration.isFinite ? max(0, duration) : 0
        self.rate = rate.isFinite ? max(0, rate) : 0
        self.date = date
    }

    func needsUpdate(_ next: Self) -> Bool {
        if rate != next.rate || abs(duration - next.duration) > 1 { return true }
        let predicted = position + max(0, next.date.timeIntervalSince(date)) * rate
        return abs(predicted - next.position) > 3
    }
}
