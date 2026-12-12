import AppIntents
import Foundation
import WidgetKit

@available(iOS 17.0, *)
struct PlaybackIntent: AudioPlaybackIntent {
    static let title: LocalizedStringResource = "控制 BiliMusic 播放"
    static let isDiscoverable = false

    @Parameter(title: "操作") var action: String
    @Parameter(title: "播放会话") var token: String

    init() {}

    init(_ command: WidgetTransport, token: String) {
        action = command.rawValue
        self.token = token
    }

    func perform() async throws -> some IntentResult {
        try await WidgetAction.send(action, token: token)
        return .result()
    }
}

/// No group is required to ask iOS to run an AudioPlaybackIntent in the host app.
/// It carries no song identifiers, account data or snapshot credentials.
@available(iOS 17.0, *)
struct RemotePlaybackIntent: AudioPlaybackIntent {
    static let title: LocalizedStringResource = "遥控 BiliMusic 当前播放"
    static let isDiscoverable = false

    @Parameter(title: "操作") var action: String

    init() {}

    init(_ command: WidgetTransport) { action = command.rawValue }

    func perform() async throws -> some IntentResult {
        try await WidgetAction.send(action, token: nil)
        return .result()
    }
}

@MainActor
private enum WidgetAction {
    static func send(_ action: String, token: String?) async throws {
        var result = deliver(action, token: token)
        // A cold host may still be restoring its signed-in queue. Retry a single
        // remote toggle only against a restored, paused item, never live playback.
        if result == nil, token == nil, action == WidgetTransport.toggle.rawValue {
            try await Task.sleep(nanoseconds: 1_500_000_000)
            result = deliver(action, token: nil, recentOnly: true)
        }
        guard result == true else {
            WidgetCenter.shared.reloadTimelines(ofKind: PlaybackWidgetModel.kind)
            throw UnavailablePlayback()
        }
    }

    private static func deliver(_ action: String, token: String?, recentOnly: Bool = false) -> Bool? {
        var result: Bool?
        let reply: (Bool) -> Void = { result = $0 }
        var data: [String: Any] = ["action": action, "remote": token == nil, "recentOnly": recentOnly, "reply": reply]
        data["token"] = token
        NotificationCenter.default.post(name: PlaybackWidgetModel.notification, object: nil, userInfo: data)
        return result
    }

    private struct UnavailablePlayback: LocalizedError {
        var errorDescription: String? { "当前没有可用的播放会话，请在 BiliMusic 中选择歌曲。" }
    }
}
