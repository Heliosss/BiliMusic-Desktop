import Foundation

/// Only display data and a short-lived, opaque action identifier cross the App Group boundary.
struct PlaybackWidgetModel: Codable {
    static let kind = "BiliMusicPlayback"
    static let notification = Notification.Name("app.bilimusic.ios.widget.command")

    let title: String
    let artist: String
    let playing: Bool
    let canSkip: Bool
    let token: String
    let cover: Data?

    /// AltStore may append its signing team to the original group identifier.
    static func groupIdentifiers(_ group: String, assigned: [String]) -> [String] {
        assigned.filter { $0.hasPrefix(group + ".") } + [group]
    }

    static let file: URL? = {
        let info = Bundle.main.infoDictionary
        guard let group = info?["BiliMusicWidgetGroup"] as? String else { return nil }
        let assigned = info?["ALTAppGroups"] as? [String] ?? []
        for name in groupIdentifiers(group, assigned: assigned) {
            if let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: name) {
                return container.appendingPathComponent("widget-playback.plist")
            }
        }
        return nil
    }()

    static func read() -> Self? {
        guard let file, let data = try? Data(contentsOf: file) else { return nil }
        return try? PropertyListDecoder().decode(Self.self, from: data)
    }
}

enum WidgetTransport: String {
    case play, pause, previous, next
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

    func accepts(_ command: WidgetTransport) -> Bool {
        switch command {
        case .play: return !playing
        case .pause: return playing
        case .previous, .next: return canSkip
        }
    }
}
