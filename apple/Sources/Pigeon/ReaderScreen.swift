import SwiftUI

struct ReaderScreen: View {
    let model: MailModel
    @Environment(\.dismiss) private var dismiss
    @State private var key: MailKey
    @State private var order: [MailKey]
    @State private var busy = false
    @State private var plainText = false
    @State private var attachmentRequest: AttachmentRequest?

    init(model: MailModel, key: MailKey) {
        self.model = model
        _key = State(initialValue: key)
        // Keep the order the user opened, even if new mail arrives while reading.
        _order = State(initialValue: (model.viewData?.rows ?? []).compactMap { row in
            if case let .thread(thread) = row { thread.key } else { nil }
        })
    }

    private var reader: ReaderWithBodies? { model.readerKey == key ? model.reader : nil }
    private var messages: [ReaderMessage] { reader?.page?.messages ?? [] }
    private var account: AccountEntry? { model.accounts.first { $0.info?.id == key.account } }
    private var canReply: Bool { account?.canDraft == true && !busy }
    private var starred: Bool { model.isStarred(key) }

    var body: some View {
        ScrollView {
            if model.readerKey != key || (model.loadingReader && reader == nil) {
                ProgressView().padding(.top, 36)
            } else if messages.isEmpty {
                ContentUnavailableView {
                    Label(model.readerError.isEmpty ? "No message content" : "Couldn’t open this message",
                          systemImage: "envelope")
                } description: {
                    Text(model.readerError)
                } actions: {
                    Button("Try again") { Task { await model.openReader(key) } }
                }
            } else {
                conversation
            }
        }
        .modifier(AttachmentExporter(model: model, request: $attachmentRequest))
        .id(key)
        .refreshable { await model.openReader(key) }
        .task(id: key) { await model.openReader(key) }
        .safeAreaInset(edge: .bottom) {
            if let error = model.readerError.nonEmpty ?? model.errorMessage.nonEmpty,
               model.readerKey == key, !messages.isEmpty {
                Text(error).font(.pigeon(.callout)).padding()
                    .frame(maxWidth: .infinity)
                    .background(.bar)
            }
        }
        #if os(iOS)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        #else
        .navigationTitle(reader?.page?.title?.nonEmpty ?? "Message")
        #endif
        .toolbar {
            if busy {
                ToolbarItem(placement: .principal) {
                    ProgressView().controlSize(.small)
                }
            }
            ToolbarItemGroup(placement: .primaryAction) {
                if order.count > 1 {
                    navigationButton(-1)
                    navigationButton(1)
                }
                if !messages.isEmpty {
                    Button(starred ? "Remove star" : "Star", systemImage: starred ? "star.fill" : "star") {
                        perform { await model.toggleStar(key, currentValue: starred) }
                    }
                    .disabled(busy)
                    Menu {
                        Button("Mark as unread", systemImage: "envelope") { apply(.read(false)) }
                        if messages.contains(where: { message in
                            reader?.bodies[message.id] != nil &&
                                (message.text?.nonEmpty ?? message.header?.text?.nonEmpty) != nil
                        }) {
                            Button(plainText ? "Show formatted message" : "Show plain text",
                                   systemImage: "text.alignleft") { plainText.toggle() }
                        }
                    } label: {
                        Label("Message options", systemImage: "ellipsis")
                    }
                    .disabled(busy)
                }
            }
            #if os(iOS)
            ToolbarItemGroup(placement: .bottomBar) {
                if !messages.isEmpty {
                    archive
                    Spacer()
                    trash
                    Spacer()
                    replyButtons
                }
            }
            #else
            ToolbarItemGroup {
                if !messages.isEmpty {
                    archive
                    trash
                    replyButtons
                }
            }
            #endif
        }
    }

    private var conversation: some View {
        VStack(alignment: .leading, spacing: 20) {
            Text(reader?.page?.title?.nonEmpty ?? "(No subject)")
                .font(.pigeon(.title2, weight: .semibold))
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .accessibilityAddTraits(.isHeader)
            ForEach(messages) { message in
                if message.id != messages.first?.id { Divider() }
                HStack(alignment: .top) {
                    SenderHeader(model: model, header: message.header,
                                 account: account?.address.nonEmpty, clock: model.viewData?.clock)
                    if messages.count > 1, let id = message.header?.id {
                        Menu {
                            replyActions(parent: id)
                        } label: {
                            Label("Reply to this message", systemImage: "arrowshape.turn.up.left")
                                .labelStyle(.iconOnly)
                                .frame(minWidth: 44, minHeight: 44)
                        }
                        .disabled(!canReply)
                    }
                }
                Divider()
                MessageBodyView(
                    html: plainText ? nil : reader?.bodies[message.id]?.html,
                    plain: message.text?.nonEmpty ?? message.header?.text?.nonEmpty ?? message.header?.preview ?? ""
                )
                .id(plainText ? nil : reader?.bodies[message.id]?.html)
                if message.header?.clipped == true {
                    Label("Open this message with your mail provider to read the rest.", systemImage: "scissors")
                        .font(.pigeon(.footnote))
                        .foregroundStyle(.secondary)
                }
                ForEach((message.header?.attachments ?? []).filter { $0.inline != true }) { attachment in
                    AttachmentRow(key: key, message: message.header?.id, part: attachment,
                                  request: $attachmentRequest)
                }
            }
        }
        .frame(maxWidth: 660, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.top, 10)
        .padding(.bottom, 28)
        .frame(maxWidth: .infinity)
    }

    private func navigationButton(_ step: Int) -> some View {
        let index = order.firstIndex(of: key).map { $0 + step }
        let target = index.flatMap { order.indices.contains($0) ? order[$0] : nil }
        return Button(step < 0 ? "Previous message" : "Next message",
                      systemImage: step < 0 ? "chevron.up" : "chevron.down") {
            guard let target else { return }
            plainText = false
            key = target
        }
        .disabled(target == nil || busy || attachmentRequest != nil)
    }

    private var archive: some View {
        Button("Archive", systemImage: "archivebox") { apply(.archive) }.disabled(busy)
    }

    private var trash: some View {
        Button("Move to Trash", systemImage: "trash") { apply(.trash) }.disabled(busy)
    }

    @ViewBuilder private var replyButtons: some View {
        if let parent = messages.last?.header?.id {
            replyActions(parent: parent).disabled(!canReply)
        }
    }

    @ViewBuilder private func replyActions(parent: String) -> some View {
        Button("Reply", systemImage: "arrowshape.turn.up.left") { reply("Reply", parent) }
        Button("Reply all", systemImage: "arrowshape.turn.up.left.2") { reply("ReplyAll", parent) }
        Button("Forward", systemImage: "arrowshape.turn.up.right") { reply("Forward", parent) }
    }

    private func reply(_ mode: String, _ parent: String) {
        perform { await model.startDraft(mode: mode, account: key.account, parent: parent) }
    }

    private func apply(_ action: MessageAction) {
        perform {
            if await model.applyAction(action, to: key), model.readerKey == key { dismiss() }
        }
    }

    private func perform(_ operation: @escaping @MainActor () async -> Void) {
        guard !busy else { return }
        busy = true
        Task {
            await operation()
            busy = false
        }
    }
}

private struct SenderHeader: View {
    let model: MailModel
    let header: ReaderMessageHeader?
    let account: String?
    let clock: ViewClock?
    @State private var expanded = false
    @Environment(\.dynamicTypeSize) private var typeSize

    private var name: String? {
        header?.from?.name?.nonEmpty ?? header?.from?.address?.nonEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Button { expanded.toggle() } label: {
                HStack(alignment: .top, spacing: 12) {
                    SenderIcon(model: model, path: header?.senderIcon)
                    VStack(alignment: .leading, spacing: 4) {
                        let layout = typeSize.isAccessibilitySize
                            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 3))
                            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
                        layout {
                            Text(name ?? "Unknown sender")
                                .font(.pigeon(.headline))
                                .lineLimit(expanded ? nil : 2)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Text(mailDate(header?.date, clock: clock))
                                .font(.pigeon(.footnote).monospacedDigit())
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: !typeSize.isAccessibilitySize, vertical: true)
                        }
                        HStack(spacing: 5) {
                            if let account {
                                Image(systemName: "tray").accessibilityLabel("Account")
                                Text(account).lineLimit(1).truncationMode(.middle)
                            } else if let address = header?.to?.first?.address?.nonEmpty {
                                Text("To \(address)").lineLimit(1).truncationMode(.middle)
                            } else {
                                Text("Details")
                            }
                            Image(systemName: expanded ? "chevron.up" : "chevron.down")
                                .font(.pigeon(.caption2, weight: .semibold))
                        }
                        .font(.pigeon(.subheadline))
                        .foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(expanded ? "Hide message details" : "Show message details")
            if expanded {
                VStack(alignment: .leading, spacing: 12) {
                    contacts("From", header?.from.map { [$0] } ?? [])
                    contacts("To", header?.to ?? [])
                    contacts("Cc", header?.cc ?? [])
                    if let date = header?.date, date > 0 {
                        detail("Date") {
                            Text(Date(timeIntervalSince1970: date / 1000).formatted(date: .long, time: .shortened))
                        }
                    }
                }
                .font(.pigeon(.subheadline))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private func contacts(_ label: String, _ addresses: [MailAddress]) -> some View {
        if !addresses.isEmpty {
            detail(label) {
                ForEach(addresses.indices, id: \.self) { index in
                    let contact = addresses[index]
                    VStack(alignment: .leading, spacing: 2) {
                        if let name = contact.name?.nonEmpty, name != contact.address {
                            Text(name)
                        }
                        if let address = contact.address?.nonEmpty {
                            Text(verbatim: address).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
    }

    private func detail<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10))
        return layout {
            Text(label)
                .foregroundStyle(.secondary)
                .frame(width: typeSize.isAccessibilitySize ? nil : 48, alignment: .leading)
            VStack(alignment: .leading, spacing: 8) { content() }
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
