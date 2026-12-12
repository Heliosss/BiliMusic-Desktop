import SwiftUI
import WidgetKit

private struct PlaybackEntry: TimelineEntry {
    let date: Date
    let model: PlaybackWidgetModel?
    let remote: Bool
    var preview = false
}

private struct PlaybackTimeline: TimelineProvider {
    func placeholder(in _: Context) -> PlaybackEntry { sample() }

    private func sample() -> PlaybackEntry {
        let model = PlaybackWidgetModel(title: "我不难过", artist: "孙燕姿", playing: true, canSkip: true,
                                        token: "", cover: nil, position: 83, duration: 320)
        return PlaybackEntry(date: Date(), model: model, remote: false, preview: true)
    }

    private func current() -> PlaybackEntry {
        let snapshot = WidgetSnapshot.read()
        return PlaybackEntry(date: Date(), model: snapshot?.model, remote: snapshot == nil)
    }

    func getSnapshot(in context: Context, completion: @escaping (PlaybackEntry) -> Void) {
        completion(context.isPreview ? sample() : current())
    }

    func getTimeline(in _: Context, completion: @escaping (Timeline<PlaybackEntry>) -> Void) {
        let entry = current()
        completion(Timeline(entries: [entry], policy: .never))
    }
}

private struct PlaybackEntryView: View {
    @Environment(\.widgetFamily) private var family
    let entry: PlaybackEntry

    var body: some View {
        let content = PlaybackWidgetView(model: entry.model, compact: family == .systemSmall,
                                         remote: entry.remote, preview: entry.preview)
        if #available(iOS 17.0, *) {
            content.containerBackground(for: .widget) { Color.clear }
        } else {
            content
        }
    }
}

@main
struct BiliMusicWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: PlaybackWidgetModel.kind, provider: PlaybackTimeline()) { entry in
            PlaybackEntryView(entry: entry)
        }
        .configurationDisplayName("正在播放")
        .description("查看歌曲信息，控制 BiliMusic 播放。")
        .supportedFamilies([.systemSmall, .systemMedium])
        .contentMarginsDisabled()
    }
}
