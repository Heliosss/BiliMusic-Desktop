import ImageIO
import SwiftUI
import WidgetKit

struct PlaybackWidgetView: View {
    @Environment(\.colorScheme) private var colorScheme
    let model: PlaybackWidgetModel?
    let compact: Bool
    let remote: Bool
    let preview: Bool

    private var interactive: Bool {
        if #available(iOS 17.0, macOS 14.0, *) { return model != nil || remote }
        return false
    }

    private var cover: CGImage? {
        if model == nil,
           let url = Bundle.main.url(forResource: "app-icon", withExtension: "png"),
           let source = CGImageSourceCreateWithURL(url as CFURL, nil) {
            return CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceThumbnailMaxPixelSize: 320
            ] as CFDictionary)
        }
        guard let bytes = model?.cover,
              let source = CGImageSourceCreateWithData(bytes as CFData, nil) else { return nil }
        return CGImageSourceCreateImageAtIndex(source, 0, nil)
    }

    private var ink: Color {
        colorScheme == .dark ? Color(red: 0.94, green: 0.97, blue: 0.98) : Color(red: 0.055, green: 0.10, blue: 0.135)
    }

    private var tint: Color {
        colorScheme == .dark ? Color(red: 0.49, green: 0.88, blue: 0.9) : Color(red: 0.04, green: 0.42, blue: 0.47)
    }

    private func artwork(_ side: CGFloat) -> some View {
        Group {
            if let cover {
                Image(decorative: cover, scale: 1).resizable().scaledToFill()
            } else {
                ZStack {
                    Color(red: 0.06, green: 0.16, blue: 0.22)
                    Circle()
                        .fill(AngularGradient(
                            colors: [.black, .white.opacity(0.14), .black, .white.opacity(0.1), .black],
                            center: .center
                        ))
                        .scaleEffect(1.18)
                    ForEach(0 ..< 5, id: \.self) { ring in
                        Circle().stroke(.white.opacity(0.1), lineWidth: 0.6).padding(side * CGFloat(ring) * 0.055)
                    }
                    Circle().fill(Color(red: 0.52, green: 0.88, blue: 0.88)).scaleEffect(0.46)
                    Image(systemName: "music.note").font(.system(size: side * 0.24, weight: .bold))
                        .foregroundColor(.black)
                }
            }
        }
        .frame(width: side, height: side)
        .clipShape(RoundedRectangle(cornerRadius: side * 0.20, style: .continuous))
        .accessibilityHidden(true)
    }

    private var title: String {
        if let model { return model.title }
        return compact ? subtitle : "BiliMusic"
    }

    private var subtitle: String {
        if let model { return model.artist.isEmpty ? "歌手未知" : model.artist }
        if remote { return interactive ? "播放遥控" : "前往播放器" }
        return "选择歌曲"
    }

    @available(iOS 17.0, macOS 14.0, *)
    private func control(_ command: WidgetTransport, _ label: String, _ symbol: String,
                         primary: Bool = false) -> some View {
        let icon = Image(systemName: symbol)
            .font(.system(size: primary ? 17 : 19, weight: .semibold))
            .foregroundStyle(primary ? (colorScheme == .dark ? Color.black : Color.white) : ink)
            .frame(width: 38, height: 38)
            .background(Circle().fill(primary ? tint : Color.clear))
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        return Group {
            if preview {
                icon
            } else if let model {
                Button(intent: PlaybackIntent(command, token: model.token)) { icon }
            } else if remote {
                Button(intent: RemotePlaybackIntent(command)) { icon }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    @ViewBuilder private var controls: some View {
        if #available(iOS 17.0, macOS 14.0, *), interactive {
            let skip = model.map { !$0.recent && $0.canSkip } ?? remote
            HStack(spacing: 0) {
                if skip {
                    control(.previous, "上一首", "backward.end.fill")
                    Spacer(minLength: 0)
                }
                if let model {
                    let pause = model.playing && !model.recent
                    control(pause ? .pause : .play, pause ? "暂停" : "播放",
                            pause ? "pause.fill" : "play.fill", primary: true)
                } else {
                    control(.toggle, "播放或暂停", "playpause.fill", primary: true)
                }
                if skip {
                    Spacer(minLength: 0)
                    control(.next, "下一首", "forward.end.fill")
                }
            }
            .frame(maxWidth: compact ? 146 : 214)
        }
    }

    private func clock(_ seconds: Double) -> String {
        let value = Int(seconds)
        if value >= 3600 { return String(format: "%d:%02d:%02d", value / 3600, value / 60 % 60, value % 60) }
        return String(format: "%d:%02d", value / 60, value % 60)
    }

    /// System timer views advance from the playback anchor without waking the extension every second.
    private func progress(_ state: PlaybackWidgetModel) -> some View {
        let seconds = min(state.duration, max(0, state.position))
        let start = state.updatedAt.addingTimeInterval(-seconds)
        let interval = start ... start.addingTimeInterval(state.duration)
        let running = state.playing && state.rate == 1 && !state.recent && !preview
        let width: CGFloat = state.duration >= 3600 ? 53 : 32
        return HStack(spacing: 9) {
            if #available(iOS 16.0, macOS 13.0, *), running {
                Text(timerInterval: interval, countsDown: false, showsHours: state.duration >= 3600)
                    .frame(width: width, alignment: .leading)
                ProgressView(timerInterval: interval, countsDown: false) {} currentValueLabel: { EmptyView() }
            } else {
                Text(clock(seconds)).frame(width: width, alignment: .leading)
                ProgressView(value: seconds, total: state.duration)
            }
            Text(clock(state.duration)).frame(width: width, alignment: .trailing)
        }
        .progressViewStyle(.linear)
        .tint(tint)
        .font(.system(size: 11, weight: .medium).monospacedDigit())
        .foregroundColor(ink.opacity(0.75))
        .lineLimit(1)
        .frame(height: 16)
        .accessibilityElement(children: .combine)
    }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let room = size.height - (interactive ? 44 : 0)
            VStack(spacing: 0) {
                if compact {
                    let side = max(1, min(size.width - 24, room - 42))
                    artwork(side)
                    Text(title).font(.subheadline.bold())
                        .padding(.horizontal, 12)
                        .padding(.top, 6)
                } else {
                    let timed = model.map { $0.duration.isFinite && $0.duration > 0 && $0.position.isFinite } ?? false
                    let side = max(1, min(96, room - (timed ? 43 : 30)))
                    HStack(spacing: 14) {
                        artwork(side)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(title).font(.headline)
                            Text(subtitle).font(.subheadline).foregroundColor(ink.opacity(0.72))
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityElement(children: .combine)
                    }
                    .padding(.horizontal, 16)
                    if let model, timed { progress(model).padding(.horizontal, 16).padding(.top, 6) }
                }
                controls.padding(.top, 3)
            }
            .frame(width: size.width, height: size.height)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
            .foregroundColor(ink)
            .background(colorScheme == .dark ? Color(red: 0.10, green: 0.15, blue: 0.18) : Color.white)
        }
        .dynamicTypeSize(...DynamicTypeSize.xLarge)
        .privacySensitive()
    }
}
