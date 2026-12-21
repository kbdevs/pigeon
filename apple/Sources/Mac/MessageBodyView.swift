import SwiftUI

struct MessageBodyView: View {
    let html: String?
    let plain: String
    @State private var rendered: MailBody?
    @State private var formatted: MailHTML?
    @AppStorage("loadMailImages") private var autoLoadImages = true
    @State private var allowImages = false
    private var loadImages: Bool { autoLoadImages || allowImages }
    @State private var failed = false
    @State private var height: CGFloat = 1

    var body: some View {
        Group {
            if let formatted, !failed {
                VStack(alignment: .leading, spacing: 10) {
                    if formatted.hasRemoteImages && !loadImages {
                        Button("Load images", systemImage: "photo") { allowImages = true }
                            .font(.pigeon(.subheadline))
                            .accessibilityHint("The sender may see that you opened this message.")
                    }
                    HTMLMessageView(message: formatted, height: $height, failed: $failed)
                        .id(formatted.loadImages)
                        .frame(height: height)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .overlay { if height == 1 { ProgressView() } }
                }
            } else if let rendered {
                if rendered.text.characters.isEmpty {
                    Text("No readable text in this message.").foregroundStyle(.secondary)
                } else {
                    Text(rendered.text)
                        .textSelection(.enabled)
                        .tint(.white)
                        .environment(\.openURL, OpenURLAction { link in
                            guard let url = rendered.destination(for: link) else { return .discarded }
                            return .systemAction(url)
                        })
                }
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .font(.pigeon(.body))
        .lineSpacing(5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .task(id: [loadImages, failed]) {
            if let html, !failed, let message = await MailHTML.parse(html, loadImages: loadImages) {
                guard !Task.isCancelled else { return }
                formatted = message
            } else {
                let result = await MailBody.render(html: html, plain: plain)
                guard !Task.isCancelled else { return }
                rendered = result
            }
        }
    }
}
