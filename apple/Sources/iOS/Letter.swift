import SwiftUI

/// The message itself. Words sit on the page. A designed email keeps its own full-width sheet of paper.
struct Letter: View {
    let html: String?
    let plain: String
    let folds: Bool
    /// Tells the screen what the message ends on, so the buttons over it stay readable.
    @Binding var backdrop: Paper?
    @AppStorage("loadMailImages") private var autoLoadImages = true
    @State private var designed: MailHTML?
    @State private var text: MailBody?
    @State private var allowImages = false
    @State private var showEarlier = false
    @State private var failed = false
    @State private var height: CGFloat = 1
    @State private var paper = Paper()

    private var loadImages: Bool { autoLoadImages || allowImages }

    var body: some View {
        Group {
            if let designed, !failed {
                sheet(designed)
            } else if let text {
                words(text)
            } else {
                Color.clear.frame(height: 200)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .onChange(of: designed != nil && !failed && height > 1 ? paper : nil, initial: true) { backdrop = $1 }
        .task(id: [loadImages, failed]) {
            if let html, !failed, let page = await MailHTML.parse(html, loadImages: loadImages, foldReplies: folds) {
                guard !Task.isCancelled else { return }
                designed = page
            } else {
                let words = await MailBody.render(html: html, plain: plain, foldReplies: folds)
                guard !Task.isCancelled else { return }
                text = words
            }
        }
    }

    private func sheet(_ page: MailHTML) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if page.hasRemoteImages && !loadImages {
                Button("Load images") { allowImages = true }.buttonStyle(QuietButtonStyle())
                    .accessibilityHint("The sender may see that you opened this message.")
                    .padding(.horizontal, 20).padding(.bottom, 8)
            }
            VStack(spacing: 0) {
                HTMLMessageView(message: page, showEarlier: showEarlier, height: $height, failed: $failed, paper: $paper)
                    .id("\(page.loadImages)|\(showEarlier)")
                    // Paint at screen size while hidden, so the email appears finished instead of filling in.
                    .frame(height: height > 1 ? height : 700)
                if page.hasEarlier && !showEarlier && height > 1 {
                    EarlierButton(onPaper: true) { height = 1; showEarlier = true }.padding(.leading, 14).padding(.bottom, 14)
                }
                Spacer(minLength: 24)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            // Below a short email the paper runs off the bottom of the screen, also while it bounces.
            .background { paper.color.padding(.bottom, -900) }
            .clipShape(PaperShape())
            .animation(.easeOut(duration: 0.16)) { $0.opacity(height > 1 ? 1 : 0) }
            .overlay(alignment: .top) { if height == 1 { ProgressView().tint(.ink3).padding(.top, 48) } }
        }
    }

    private func words(_ body: MailBody) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            if body.text.characters.isEmpty && body.earlier.characters.isEmpty {
                Text("This message has no text.").foregroundStyle(.ink3)
            }
            if !body.text.characters.isEmpty { Text(body.text) }
            if !body.earlier.characters.isEmpty {
                if showEarlier {
                    Text(body.earlier).font(.pigeon(.callout)).foregroundStyle(.ink2)
                        .padding(.leading, 14)
                        .overlay(alignment: .leading) { Capsule().fill(.control).frame(width: 2) }
                } else {
                    EarlierButton { withAnimation(.snappy(duration: 0.2)) { showEarlier = true } }
                }
            }
        }
        .font(.pigeon(.body)).lineSpacing(6)
        .foregroundStyle(.ink)
        .textSelection(.enabled)
        .tint(.ink)
        .environment(\.openURL, OpenURLAction { link in
            guard let url = body.destination(for: link) else { return .discarded }
            return .systemAction(url)
        })
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20).padding(.top, 6).padding(.bottom, 28)
    }
}

private struct EarlierButton: View {
    var onPaper = false
    let show: () -> Void

    var body: some View {
        Button(action: show) {
            Image(systemName: "ellipsis").font(.system(size: 15, weight: .bold))
                .foregroundStyle(onPaper ? Color(white: 0.3) : .ink2)
                .frame(width: 42, height: 24)
                .background(onPaper ? Color(white: 0.88) : .control, in: Capsule())
                .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Show earlier messages")
    }
}

/// Round at the top, endless at the bottom.
private struct PaperShape: Shape {
    func path(in rect: CGRect) -> Path {
        UnevenRoundedRectangle(topLeadingRadius: 22, topTrailingRadius: 22, style: .continuous)
            .path(in: CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: rect.height + 900))
    }
}
