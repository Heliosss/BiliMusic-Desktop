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

    @MainActor
    func perform() async throws -> some IntentResult {
        // AudioPlaybackIntent executes in the app process. The extension never starts a player.
        var accepted = false
        let acknowledge: () -> Void = { accepted = true }
        NotificationCenter.default.post(
            name: PlaybackWidgetModel.notification, object: nil,
            userInfo: ["action": action, "token": token, "accepted": acknowledge]
        )
        if !accepted {
            WidgetCenter.shared.reloadTimelines(ofKind: PlaybackWidgetModel.kind)
            throw UnavailablePlayback()
        }
        return .result()
    }

    struct UnavailablePlayback: LocalizedError {
        var errorDescription: String? { "播放状态已变更，请打开 BiliMusic 继续播放。" }
    }
}
