import SwiftUI
import UniformTypeIdentifiers

struct AttachmentRow: View {
    let key: MailKey
    let message: String?
    let part: ReaderAttachment
    @Binding var request: AttachmentRequest?

    var body: some View {
        let reason = part.unavailableReason ?? (message?.nonEmpty == nil ? "Refresh this message to save the file." : nil)
        let saving = request?.message == message && request?.part.id == part.id
        Button {
            guard let message, request == nil else { return }
            request = AttachmentRequest(key: key, message: message, part: part)
        } label: {
            HStack {
                Image(systemName: "paperclip")
                VStack(alignment: .leading, spacing: 3) {
                    Text(AttachmentFile.filename(part.name)).lineLimit(2).truncationMode(.middle)
                    if let size = part.size, size >= 0 {
                        Text(size.formatted(.byteCount(style: .file))).foregroundStyle(.secondary)
                    }
                    if let reason { Text(reason).foregroundStyle(.secondary) }
                }
                Spacer()
                if saving {
                    ProgressView().controlSize(.small).accessibilityLabel("Downloading")
                } else if reason == nil {
                    Label("Save attachment", systemImage: "arrow.down.to.line")
                        .labelStyle(.iconOnly).foregroundStyle(.tint)
                }
            }
            .font(.pigeon(.subheadline))
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(reason != nil || request != nil)
    }
}

struct AttachmentExporter: ViewModifier {
    let model: MailModel
    @Binding var request: AttachmentRequest?
    @State private var file: AttachmentFile?
    @State private var exporting = false
    @State private var failure = ""

    func body(content: Content) -> some View {
        content
            .task(id: request?.part.id) {
                guard let request, file == nil else { return }
                do {
                    file = try await model.downloadAttachment(request)
                    exporting = true
                } catch {
                    self.request = nil
                    guard !Task.isCancelled, !(error is CancellationError) else { return }
                    failure = error.localizedDescription
                }
            }
            .fileExporter(isPresented: $exporting, item: file?.data, contentTypes: [.data],
                          defaultFilename: file?.name) { result in
                clear()
                if case let .failure(error) = result { failure = error.localizedDescription }
            } onCancellation: {
                clear()
            }
            .alert("Couldn’t save attachment", isPresented: Binding(
                get: { !failure.isEmpty }, set: { if !$0 { failure = "" } }
            )) {
                Button("OK", role: .cancel) {}
            } message: {
                Text("\(failure)\n\nYou can also try to save the file with your mail provider.")
            }
    }

    private func clear() {
        file = nil
        request = nil
    }
}
