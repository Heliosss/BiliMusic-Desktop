import MediaPlayer
import UIKit
import WidgetKit

/// Receives the same coalesced updates as Control Center. Neither the playhead nor lyric ticks invalidate a widget.
final class PlaybackWidgetPublisher {
    private let current: () -> WidgetPlayback?
    private let perform: (WidgetTransport) -> Void
    private let writer = DispatchQueue(label: "app.bilimusic.ios.widget", qos: .utility)
    private var observer: NSObjectProtocol?
    private var last: WidgetPlayback?
    private var lastArt: MPMediaItemArtwork?
    private var initialized = false
    private var token = ""
    private var version = UUID()

    init(current: @escaping () -> WidgetPlayback?, perform: @escaping (WidgetTransport) -> Void) {
        self.current = current
        self.perform = perform
        observer = NotificationCenter.default.addObserver(
            forName: PlaybackWidgetModel.notification, object: nil, queue: .main
        ) { [weak self] note in
            guard let self, let input = note.userInfo, let action = input["action"] as? String,
                  let command = WidgetTransport(rawValue: action), let token = input["token"] as? String,
                  !token.isEmpty, self.token == token, let now = self.current(),
                  self.last == now, now.accepts(command) else { return }
            self.token = ""
            self.perform(command)
            (input["accepted"] as? () -> Void)?()
        }
    }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }

    func update(_ artwork: MPMediaItemArtwork?) {
        guard let file = PlaybackWidgetModel.file else { return }
        let state = current()
        let art = state == nil ? nil : artwork
        guard !initialized || state != last || art !== lastArt || (state != nil && token.isEmpty) else { return }
        initialized = true
        if state != last || token.isEmpty { token = state == nil ? "" : UUID().uuidString }
        last = state
        lastArt = art
        version = UUID()
        let side = CGSize(width: 320, height: 320)
        let image = art?.image(at: side)
        writer.async { [weak self, version, token] in
            let model = state.map {
                PlaybackWidgetModel(
                    title: String($0.title.prefix(256)), artist: String($0.artist.prefix(256)),
                    playing: $0.playing, canSkip: $0.canSkip, token: token,
                    cover: image.flatMap { Self.thumbnail($0, size: side) }
                )
            }
            let bytes = model.flatMap { try? PropertyListEncoder().encode($0) }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.version == version, self.current() == state else { return }
                if let bytes {
                    do {
                        try bytes.write(
                            to: file,
                            options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
                        )
                    } catch {
                        self.initialized = false
                        return
                    }
                } else {
                    try? FileManager.default.removeItem(at: file)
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
