import SwiftUI
import UniformTypeIdentifiers

struct AttachmentRequest {
    let key: MailKey
    let message: String
    let part: ReaderAttachment
}

extension ReaderAttachment {
    static let byteLimit: Int64 = 1_048_576

    var unavailableReason: String? {
        if let size, size > Self.byteLimit {
            return "This file exceeds 1 MiB. Save it with your mail provider."
        }
        guard downloadable == true, inline != true, id.nonEmpty != nil, let size, size >= 0 else {
            return "Open this message with your mail provider to save the file."
        }
        return nil
    }
}

struct AttachmentFile {
    let name: String
    let data: Data

    static func filename(_ value: String?) -> String {
        let leaf = value?.components(separatedBy: CharacterSet(charactersIn: "/\\")).last ?? ""
        let unsafe = CharacterSet.controlCharacters.union(.newlines).union(CharacterSet(charactersIn: ":"))
        let name = leaf.components(separatedBy: unsafe).joined(separator: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        return name.isEmpty || name.utf8.count > 255 ? "Attachment" : name
    }
}

struct AttachmentResponse: Decodable {
    private struct Payload: Decodable {
        let name: String?
        let bytes: Int64
        let data: String
    }
    private let payload: Payload
    private enum CodingKeys: String, CodingKey { case payload = "Attachment" }

    func file(for part: ReaderAttachment) throws -> AttachmentFile {
        guard (0...ReaderAttachment.byteLimit).contains(payload.bytes), payload.bytes == part.size,
              payload.data.utf8.count == (payload.bytes + 2) / 3 * 4,
              let data = Data(base64Encoded: payload.data), data.count == payload.bytes else {
            throw MailClientError.invalidResponse
        }
        return AttachmentFile(name: AttachmentFile.filename(payload.name?.nonEmpty ?? part.name), data: data)
    }
}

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
