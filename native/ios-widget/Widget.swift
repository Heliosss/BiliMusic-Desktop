import SwiftUI
import WidgetKit

private struct PlaybackEntry: TimelineEntry {
    let date = Date()
    let model: PlaybackWidgetModel?
}

private struct PlaybackTimeline: TimelineProvider {
    func placeholder(in _: Context) -> PlaybackEntry { PlaybackEntry(model: nil) }

    func getSnapshot(in _: Context, completion: @escaping (PlaybackEntry) -> Void) {
        completion(PlaybackEntry(model: PlaybackWidgetModel.read()))
    }

    func getTimeline(in _: Context, completion: @escaping (Timeline<PlaybackEntry>) -> Void) {
        completion(Timeline(entries: [PlaybackEntry(model: PlaybackWidgetModel.read())], policy: .never))
    }
}

private struct PlaybackEntryView: View {
    @Environment(\.widgetFamily) private var family
    let entry: PlaybackEntry

    var body: some View {
        let content = PlaybackWidgetView(model: entry.model, compact: family == .systemSmall)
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
        .description("查看 BiliMusic 当前歌曲和封面。")
        .supportedFamilies([.systemSmall, .systemMedium])
        .contentMarginsDisabled()
    }
}
