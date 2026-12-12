import MediaPlayer
import UIKit
import WidgetKit

/// Receives the same coalesced updates as Control Center. Neither the playhead nor lyric ticks invalidate a widget.
final class PlaybackWidgetPublisher {
    private let current: () -> WidgetPlayback?
    private let perform: (WidgetTransport) -> Bool
    private let writer = DispatchQueue(label: "app.bilimusic.ios.widget", qos: .utility)
    private var observer: NSObjectProtocol?
    private var last: WidgetPlayback?
    private var lastArt: MPMediaItemArtwork?
    private var initialized = false
    private var token = ""
    private var version = UUID()

    private var clock: WidgetClock?
    private var reportedFailure = false

    init(current: @escaping () -> WidgetPlayback?, perform: @escaping (WidgetTransport) -> Bool) {
        self.current = current
        self.perform = perform
        // The observer is independent of file access. iOS executes both playback intents in this process.
        observer = WidgetPlayback.observe { [weak self] input in
            guard let self, let now = self.current() else { return nil }
            guard let command = now.command(input, expected: self.token, previous: self.last) else { return false }
            let oldToken = self.token
            self.token = ""
            guard self.perform(command) else {
                if self.token.isEmpty { self.token = oldToken }
                return false
            }
            return true
        }
    }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }

    func update(_ artwork: MPMediaItemArtwork?, position: Double = 0, duration: Double = 0, rate: Double = 0) {
        guard let file = PlaybackWidgetModel.file else {
            if !initialized {
                initialized = true
                NSLog("BiliMusic widget: shared group unavailable, using transport controls")
                WidgetCenter.shared.reloadTimelines(ofKind: PlaybackWidgetModel.kind)
            }
            return
        }
        let state = current()
        let art = state == nil ? nil : artwork
        let anchor = WidgetClock(position: position, duration: duration, rate: rate)
        guard !initialized || state != last || art !== lastArt ||
            (state != nil && (token.isEmpty || clock?.needsUpdate(anchor) != false)) else { return }
        initialized = true
        if state != last || token.isEmpty { token = state == nil ? "" : UUID().uuidString }
        last = state
        lastArt = art
        clock = anchor
        version = UUID()
        let side = CGSize(width: 320, height: 320)
        let image = art?.image(at: side)
        writer.async { [weak self, version, token] in
            let model = state.map {
                PlaybackWidgetModel(
                    title: String($0.title.prefix(256)), artist: String($0.artist.prefix(256)),
                    playing: $0.playing, canSkip: $0.canSkip, token: token,
                    cover: image.flatMap { Self.thumbnail($0, size: side) }, recent: $0.recent,
                    position: anchor.position, duration: anchor.duration, updatedAt: anchor.date, rate: anchor.rate
                )
            }
            let bytes = try? PropertyListEncoder().encode(WidgetSnapshot(model: model))
            DispatchQueue.main.async { [weak self] in
                guard let self, self.version == version, self.current() == state else { return }
                if let bytes, (try? bytes.write(
                    to: file,
                    options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
                )) != nil {
                    self.reportedFailure = false
                } else {
                    try? FileManager.default.removeItem(at: file)
                    if !self.reportedFailure {
                        NSLog("BiliMusic widget: shared snapshot write failed")
                        self.reportedFailure = true
                    }
                }
                WidgetCenter.shared.reloadTimelines(ofKind: PlaybackWidgetModel.kind)
            }
        }
    }

    private static func thumbnail(_ image: UIImage, size: CGSize) -> Data? {
        guard image.size.width > 0, image.size.height > 0 else { return nil }
        let scale = max(size.width / image.size.width, size.height / image.size.height)
        let width = image.size.width * scale
        let height = image.size.height * scale
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        return UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.8) { _ in
            image.draw(in: CGRect(x: (size.width - width) / 2, y: (size.height - height) / 2,
                                  width: width, height: height))
        }
    }
}
