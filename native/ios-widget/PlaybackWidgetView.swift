import ImageIO
import SwiftUI
import WidgetKit

struct PlaybackWidgetView: View {
    @Environment(\.colorScheme) private var colorScheme
    let model: PlaybackWidgetModel?
    let compact: Bool

    private var cover: CGImage? {
        guard let bytes = model?.cover,
              let source = CGImageSourceCreateWithData(bytes as CFData, nil) else { return nil }
        return CGImageSourceCreateImageAtIndex(source, 0, nil)
    }

    private var tint: Color {
        colorScheme == .dark ? Color(red: 0.49, green: 0.88, blue: 0.9) : Color(red: 0.04, green: 0.42, blue: 0.47)
    }

    @ViewBuilder private var artwork: some View {
        if let cover {
            Image(decorative: cover, scale: 1)
                .resizable()
                .scaledToFill()
        } else {
            ZStack {
                Color(red: 0.06, green: 0.16, blue: 0.22)
                Circle()
                    .fill(AngularGradient(colors: [.black, .white.opacity(0.14), .black, .white.opacity(0.1), .black],
                                          center: .center))
                    .scaleEffect(1.25)
                ForEach(0 ..< 5, id: \.self) { ring in
                    Circle().stroke(.white.opacity(0.09), lineWidth: 0.7).padding(CGFloat(ring * 5))
                }
                Circle().fill(Color(red: 0.52, green: 0.88, blue: 0.88)).scaleEffect(0.46)
                Image(systemName: "music.note").font(.headline).foregroundColor(.black)
            }
        }
    }

    private var title: some View {
        VStack(alignment: .leading, spacing: compact ? 2 : 4) {
            Text(model?.title ?? "BiliMusic").font(compact ? .subheadline.bold() : .headline)
            if let model {
                Text(model.artist.isEmpty ? "歌手未知" : model.artist).font(.caption).opacity(0.83)
            } else {
                Text("打开应用听歌").font(.caption).opacity(0.83)
            }
        }
        .minimumScaleFactor(0.85)
        .lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    @available(iOS 17.0, macOS 14.0, *)
    private func control(_ command: WidgetTransport, _ label: String, _ symbol: String,
                         token: String, primary: Bool = false) -> some View {
        Button(intent: PlaybackIntent(command, token: token)) {
            Image(systemName: symbol)
                .font(.system(size: primary ? 17 : 16, weight: .bold))
                .foregroundStyle(primary ? (compact ? .black : (colorScheme == .dark ? .black : .white)) : tint)
                .frame(width: 40, height: 40)
                .background(Circle().fill(primary ? (compact ? Color.white : tint) : Color.clear))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    @ViewBuilder private var controls: some View {
        if let model, #available(iOS 17.0, macOS 14.0, *) {
            HStack(spacing: 0) {
                if !compact, model.canSkip {
                    control(.previous, "上一首", "backward.fill", token: model.token)
                    Spacer(minLength: 0)
                }
                control(model.playing ? .pause : .play, model.playing ? "暂停" : "播放",
                        model.playing ? "pause.fill" : "play.fill", token: model.token, primary: true)
                if !compact, model.canSkip {
                    Spacer(minLength: 0)
                    control(.next, "下一首", "forward.fill", token: model.token)
                }
            }
            .frame(maxWidth: compact ? 44 : 172)
        } else if let model, !compact {
            Label(model.playing ? "正在播放" : "已暂停", systemImage: "waveform")
                .font(.caption).foregroundColor(tint)
        }
    }

    var body: some View {
        GeometryReader { size in
            if compact {
                ZStack {
                    artwork.frame(width: size.size.width, height: size.size.height).clipped()
                    LinearGradient(stops: [.init(color: .clear, location: 0.27),
                                           .init(color: .black.opacity(0.9), location: 1)],
                                   startPoint: .top, endPoint: .bottom)
                    VStack(alignment: .trailing, spacing: 0) {
                        controls.padding([.top, .trailing], 6)
                        Spacer(minLength: 0)
                        title.foregroundColor(.white).padding([.horizontal, .bottom], 13)
                    }
                }
            } else {
                let edge = min(size.size.height - 24, size.size.width - 170)
                HStack(spacing: 14) {
                    artwork.frame(width: edge, height: edge)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    VStack(alignment: .leading, spacing: 10) {
                        title
                        controls
                    }
                }
                .padding(.horizontal, 12)
                .frame(width: size.size.width, height: size.size.height)
                .background(tint.opacity(colorScheme == .dark ? 0.09 : 0.07))
                .background(colorScheme == .dark ? Color.black : Color.white)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xLarge)
        .privacySensitive()
    }
}
