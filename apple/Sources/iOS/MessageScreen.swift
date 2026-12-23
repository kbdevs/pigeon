import SwiftUI
import QuickLook

struct MessageScreen: View {
    let model: MailModel
    let reading: Reading
    /// Opens another message, or none.
    let go: (Reading?) -> Void
    @Environment(\.buttonSide) private var side
    @State private var plainText = false
    @State private var details: ReaderMessageHeader?
    @State private var replying = false
    /// Where the owner moved this message while it is open. It has left the list, so the list no longer says.
    @State private var category: String?
    @State private var viewport: CGFloat = 0
    @State private var pastSubject = false
    @State private var backdrop: Paper?

    private var key: MailKey { reading.key }
    private var reader: ReaderWithBodies? { model.readerKey == key ? model.reader : nil }
    private var messages: [ReaderMessage] { reader?.page?.messages ?? [] }
    // What the list already knew, so the top of the page never waits for the body.
    private var row: ThreadRow? { model.row(key) ?? reading.row }
    private var account: AccountEntry? { model.accounts.first { $0.info?.id == key.account } }
    private var starred: Bool { row?.facts?.starred == true }
    private var subject: String { (reader?.page?.title ?? row?.facts?.subject)?.nonEmpty ?? "No subject" }
    private var isForward: Bool { subject.lowercased().hasPrefix("fw") }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Text(subject)
                    .font(.pigeon(.title2, weight: .semibold)).tracking(-0.4).lineSpacing(2)
                    .foregroundStyle(.ink)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                    .padding(.horizontal, 20).padding(.top, 4).padding(.bottom, 16)
                if messages.isEmpty {
                    waiting
                } else {
                    ForEach(messages) { message in
                        if message.id != messages.first?.id {
                            Rectangle().fill(.line).frame(height: 1).padding(.top, 24).padding(.bottom, 16)
                        }
                        part(message)
                    }
                }
            }
            .frame(maxWidth: 720, minHeight: viewport, alignment: .top)
            .frame(maxWidth: .infinity)
            .blueSelection()
        }
        .id(key)
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 44 } action: { _, past in
            withAnimation(.easeOut(duration: 0.15)) { pastSubject = past }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height - $0.safeAreaInsets.top - $0.safeAreaInsets.bottom } action: { viewport = $0 }
        .background(.page)
        .background { Bars(top: true, bottom: side != nil).accessibilityHidden(true) }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if side == nil {
                // The message fades into its own color before it reaches the buttons.
                let color = backdrop?.color ?? .page
                bar.frame(maxWidth: .infinity)
                    .background(alignment: .bottom) {
                        LinearGradient(stops: [.init(color: color.opacity(0), location: 0), .init(color: color.opacity(0.92), location: 0.5),
                                               .init(color: color, location: 1)], startPoint: .top, endPoint: .bottom)
                            .padding(.top, -26).ignoresSafeArea(edges: .bottom).allowsHitTesting(false)
                    }
                    .animation(.easeOut(duration: 0.18), value: backdrop)
            }
        }
        .refreshable { await model.openReader(key, reload: true) }
        .task(id: key) {
            await model.openReader(key)
            if let next = reading.neighbor(1) { model.prepare(next.key) }
        }
        .onChange(of: key) {
            plainText = false
            category = nil
            pastSubject = false
            backdrop = nil
        }
        .navigationTitle(subject)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { topBar }
        // Without a bar along the top, the subject is only needed once.
        .toolbar(removing: side == nil ? nil : .title)
        .sheet(isPresented: Binding(get: { details != nil }, set: { if !$0 { details = nil } })) {
            if let details { MessageDetails(model: model, header: details, account: account) }
        }
        .sensoryFeedback(.impact(weight: .light), trigger: starred)
    }

    // MARK: One message

    private func part(_ message: ReaderMessage) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            SenderLine(model: model, name: message.header?.from?.title ?? row?.sender ?? "Unknown sender",
                       address: message.header?.from?.address, icon: message.header?.senderIcon,
                       date: message.header?.date, recipients: recipients(of: message.header)) { details = message.header }
            if let code = message.code ?? row?.code { CodeStrip(code: code).padding(.top, 14) }
            let files = (message.header?.attachments ?? []).filter { $0.inline != true }
            if !files.isEmpty { AttachmentStrip(model: model, key: key, files: files) }
            Letter(html: plainText ? nil : reader?.bodies[message.id]?.html,
                   plain: message.text?.nonEmpty ?? message.header?.text?.nonEmpty ?? message.header?.preview ?? "",
                   folds: !isForward, backdrop: message.id == messages.last?.id ? $backdrop : .constant(nil))
                .id("\(message.id)|\(plainText)")
                .padding(.top, 14)
            if message.header?.clipped == true {
                Text("This message is longer than Pigeon can show. Open it with your mail provider to read the rest.")
                    .font(.pigeon(.footnote)).foregroundStyle(.ink2)
                    .padding(20)
            }
        }
    }

    @ViewBuilder private var waiting: some View {
        if let row {
            SenderLine(model: model, name: row.sender, address: row.facts?.senderAddress, icon: row.facts?.senderIcon,
                       date: row.facts?.date, recipients: account.map { "to " + $0.label } ?? " ") {}
                .disabled(true)
            if let code = row.code { CodeStrip(code: code).padding(.top, 14) }
        }
        if model.readerKey == key, !model.loadingReader {
            VStack(spacing: 14) {
                Text(model.readerError.nonEmpty ?? "This message has no content.")
                    .font(.pigeon(.subheadline)).foregroundStyle(.ink2).multilineTextAlignment(.center)
                Button("Try again") { Task { await model.openReader(key, reload: true) } }.buttonStyle(QuietButtonStyle())
            }
            .padding(24)
            .frame(maxWidth: .infinity)
        } else {
            ProgressView().tint(.ink3).frame(maxWidth: .infinity).padding(.top, 48)
        }
    }

    private func recipients(of header: ReaderMessageHeader?) -> String {
        let people = (header?.to ?? []) + (header?.cc ?? [])
        guard !people.isEmpty else { return account.map { "to " + $0.label } ?? "Details" }
        let mine = Set(model.accounts.flatMap { [$0.address.lowercased()] + ($0.identities ?? []).map { $0.address.lowercased() } })
        // Say which account received it first. Everyone else is a name.
        let sorted = people.filter { mine.contains($0.address?.lowercased() ?? "") } + people.filter { !mine.contains($0.address?.lowercased() ?? "") }
        let names = sorted.map { person in
            mine.contains(person.address?.lowercased() ?? "") ? AccountEntry.label(for: person.address ?? "")
                : person.title.split(separator: " ").first.map(String.init) ?? person.title
        }
        return "to " + names.prefix(2).joined(separator: ", ") + (names.count > 2 ? " and \(names.count - 2) more" : "")
    }

    // MARK: Bars

    @ToolbarContentBuilder private var topBar: some ToolbarContent {
        if side == nil {
            ToolbarItem(placement: .principal) {
                Text(subject).font(.pigeon(.footnote, weight: .medium)).foregroundStyle(.ink).lineLimit(1)
                    .opacity(pastSubject ? 1 : 0)
                    .accessibilityHidden(true)
            }
        }
        if #available(iOS 27.0, *) { steps.visibilityPriority(.low) } else { steps }
        ToolbarItem(placement: .topBarTrailing) {
            Button(starred ? "Remove star" : "Star", systemImage: starred ? "star.fill" : "star") {
                Task { await model.toggleStar(key, currentValue: starred) }
            }
        }
        if side != nil, #available(iOS 27.1, *) { sideBar }
    }

    private var steps: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            if reading.list.count > 1 {
                Button("Previous message", systemImage: "chevron.up") { go(reading.neighbor(-1)) }.disabled(reading.neighbor(-1) == nil)
                Button("Next message", systemImage: "chevron.down") { go(reading.neighbor(1)) }.disabled(reading.neighbor(1) == nil)
            }
        }
    }

    /// The same buttons as in `bar`. The system stacks them along the side of an iPhone Duo, and puts what doesn’t fit into the menu.
    @available(iOS 27.1, *)
    @ToolbarContentBuilder private var sideBar: some ToolbarContent {
        ToolbarItemGroup(placement: .bottomBar) {
            Button("Archive", systemImage: "archivebox") { leave(.archive) }
            Button("Move to Trash", systemImage: "trash") { leave(.trash) }
        }
        ToolbarOverflowMenu { more }
        if severalPeople {
            ToolbarItem(placement: .bottomBar) { replyAll }.visibilityPriority(.init(lowerThan: .low))
        }
        ToolbarItem(placement: .bottomBar) {
            Button { reply("Reply") } label: { Label("Reply", systemImage: "arrowshape.turn.up.left.fill") }
                .buttonStyle(.glassProminent).tint(.ink).foregroundStyle(.black)
        }
        .visibilityPriority(.high)
    }

    private var bar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 0) {
                icon("Archive", "archivebox") { leave(.archive) }
                icon("Move to Trash", "trash") { leave(.trash) }
                Menu { more } label: {
                    Image(systemName: "ellipsis").font(.system(size: 17, weight: .medium)).frame(width: 48, height: 48)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("More")
            }
            .foregroundStyle(.ink)
            .glassEffect(.regular.tint(Color(white: 0.08).opacity(0.72)).interactive(), in: .capsule)
            Spacer(minLength: 0)
            if severalPeople {
                icon("Reply all", "arrowshape.turn.up.left.2") { reply("ReplyAll") }
                    .foregroundStyle(.ink)
                    .glassEffect(.regular.tint(Color(white: 0.08).opacity(0.72)).interactive(), in: .circle)
            }
            Button { reply("Reply") } label: {
                HStack(spacing: 8) {
                    if replying { ProgressView().controlSize(.small).tint(backdrop?.isLight == true ? .white : .black) }
                    else { Image(systemName: "arrowshape.turn.up.left.fill").font(.system(size: 14, weight: .semibold)) }
                    Text("Reply")
                }
                .frame(minWidth: 72)
            }
            .buttonStyle(SolidButtonStyle(inverted: backdrop?.isLight == true))
        }
        .disabled(messages.isEmpty)
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 4)
        .frame(maxWidth: 720)
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    }

    @ViewBuilder private var more: some View {
        Button("Mark as unread", systemImage: "envelope.badge") {
            Task { await model.applyAction(.read(false), to: key) }
            go(nil)
        }
        if messages.contains(where: { reader?.bodies[$0.id] != nil }) {
            Button(plainText ? "Show original layout" : "Show plain text", systemImage: "text.alignleft") { plainText.toggle() }
        }
        CategoryMenu(current: category ?? row?.facts?.category) { choice in
            category = choice
            model.applyWithUndo(.file(choice), to: [key]) { category = nil }
        }
        Divider()
        Button("Forward", systemImage: "arrowshape.turn.up.right") { reply("Forward") }
        // Where the system fills this menu, it adds a button that did not fit by itself.
        if side == nil || !severalPeople { replyAll }
    }

    private var replyAll: some View {
        Button("Reply all", systemImage: "arrowshape.turn.up.left.2") { reply("ReplyAll") }
    }

    private func icon(_ title: String, _ symbol: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: symbol).font(.system(size: 17, weight: .medium)).frame(width: 48, height: 48)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
    }

    private var severalPeople: Bool {
        guard let header = messages.last?.header else { return false }
        return (header.to?.count ?? 0) + (header.cc?.count ?? 0) > 1
    }

    // MARK: Actions

    private func leave(_ action: MessageAction) {
        model.applyWithUndo(action, to: [key])
        go(nil)
    }

    private func reply(_ mode: String) {
        guard let parent = messages.last?.header?.id, !replying else { return }
        replying = true
        Task {
            await model.startDraft(mode: mode, account: key.account, parent: parent)
            replying = false
        }
    }
}

/// Who sent it, to which account, and when. Opens the full list of people.
private struct SenderLine: View {
    let model: MailModel
    let name: String
    let address: String?
    let icon: String?
    let date: Double?
    let recipients: String
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 12) {
                Avatar(model: model, path: icon, address: address, name: name)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(name).font(.pigeon(.body, weight: .semibold)).foregroundStyle(.ink).lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Text(when).font(.pigeon(.caption)).monospacedDigit().foregroundStyle(.ink3).fixedSize()
                    }
                    HStack(spacing: 4) {
                        Text(recipients).font(.pigeon(.subheadline)).foregroundStyle(.ink2).lineLimit(1)
                        Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold)).foregroundStyle(.ink3)
                    }
                }
            }
            .padding(.horizontal, 20)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Show everyone on this message")
    }

    private var when: String {
        guard let date, date > 0 else { return "" }
        let time = Date(timeIntervalSince1970: date / 1000)
        return switch InboxSection(time, now: .now) {
        case .today: time.formatted(date: .omitted, time: .shortened)
        case .yesterday: "Yesterday, " + time.formatted(date: .omitted, time: .shortened)
        case .week: time.formatted(.dateTime.weekday(.abbreviated).hour().minute())
        case .month: time.formatted(.dateTime.month(.abbreviated).day().year())
        }
    }
}

private struct MessageDetails: View {
    let model: MailModel
    let header: ReaderMessageHeader
    let account: AccountEntry?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                people("From", header.from.map { [$0] } ?? [])
                people("To", header.to ?? [])
                people("Cc", header.cc ?? [])
                if let date = header.date, date > 0 {
                    VStack(alignment: .leading, spacing: 8) {
                        GroupTitle("Date")
                        Text(Date(timeIntervalSince1970: date / 1000).formatted(date: .complete, time: .shortened))
                            .font(.pigeon(.callout)).foregroundStyle(.ink)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 20).padding(.top, 28).padding(.bottom, 24)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(.raised)
    }

    @ViewBuilder private func people(_ title: String, _ list: [MailAddress]) -> some View {
        if !list.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                GroupTitle(title)
                ForEach(Array(list.enumerated()), id: \.offset) { _, person in
                    Menu {
                        if let address = person.address?.nonEmpty {
                            Button("Copy address", systemImage: "doc.on.doc") {
                                UIPasteboard.general.string = address
                                dismiss()
                                model.show("Address copied")
                            }
                            Button("New message", systemImage: "square.and.pencil") {
                                dismiss()
                                Task {
                                    await model.startDraft(account: account?.info?.id)
                                    model.compose?.fields.to = address + ", "
                                }
                            }
                            Button("Find mail from this address", systemImage: "magnifyingglass") {
                                dismiss()
                                model.searchText = address
                            }
                        }
                    } label: {
                        HStack(spacing: 12) {
                            Avatar(model: model, path: title == "From" ? header.senderIcon : nil, address: person.address,
                                   name: person.title, size: 36)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(person.title).font(.pigeon(.callout, weight: .medium)).foregroundStyle(.ink)
                                if let address = person.address?.nonEmpty, address != person.title {
                                    Text(verbatim: address).font(.pigeon(.footnote)).foregroundStyle(.ink2)
                                }
                            }
                            .lineLimit(1).truncationMode(.middle)
                            Spacer(minLength: 0)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

private struct AttachmentStrip: View {
    let model: MailModel
    let key: MailKey
    let files: [ReaderAttachment]
    /// The file on its way, and how much of it is here
    @State private var loading: (id: String, here: Double)?
    @State private var task: Task<Void, Never>?
    @State private var preview: URL?

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(files) { file in
                    let here = loading?.id == file.id ? loading?.here : nil
                    Button { here == nil ? open(file) : stop() } label: { card(file, here: here) }
                        .buttonStyle(.plain)
                        .accessibilityHint(here == nil ? "" : "Stops loading")
                }
            }
            .padding(.horizontal, 20)
        }
        .padding(.top, 14)
        .quickLookPreview($preview)
        .onChange(of: preview) { old, new in
            // A preview needs a real file. Do not keep it afterwards.
            if new == nil, let old { try? FileManager.default.removeItem(at: old.deletingLastPathComponent()) }
        }
        .onDisappear(perform: stop)
    }

    private func card(_ file: ReaderAttachment, here: Double?) -> some View {
        HStack(spacing: 10) {
            ZStack {
                if let here {
                    Circle().stroke(.line, lineWidth: 2)
                    Circle().trim(from: 0, to: max(0.03, here)).stroke(.ink, style: StrokeStyle(lineWidth: 2, lineCap: .round)).rotationEffect(.degrees(-90))
                    RoundedRectangle(cornerRadius: 1.5).fill(.ink).frame(width: 6, height: 6)
                } else {
                    Image(systemName: symbol(file.name)).font(.system(size: 16, weight: .medium)).foregroundStyle(.ink2)
                }
            }
            .frame(width: 20, height: 20)
            .padding(.horizontal, 1)
            VStack(alignment: .leading, spacing: 1) {
                Text(AttachmentFile.filename(file.name)).font(.pigeon(.footnote, weight: .medium)).foregroundStyle(.ink)
                    .lineLimit(1).truncationMode(.middle)
                Text(here.map { $0.formatted(.percent.precision(.fractionLength(0))) } ?? (file.unavailableReason == nil ? size(file) : "Too large to open here"))
                    .font(.pigeon(.caption)).monospacedDigit().foregroundStyle(.ink3)
            }
        }
        .frame(maxWidth: 210, alignment: .leading)
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func size(_ file: ReaderAttachment) -> String { (file.size ?? 0).formatted(.byteCount(style: .file)) }

    private func symbol(_ name: String?) -> String {
        switch (name ?? "").split(separator: ".").last?.lowercased() {
        case "png", "jpg", "jpeg", "gif", "heic", "webp": "photo"
        case "pdf": "doc.richtext"
        case "zip", "gz", "tar": "archivebox"
        case "xls", "xlsx", "csv", "numbers": "tablecells"
        case "ics": "calendar"
        case "mp4", "mov": "film"
        case "mp3", "m4a", "wav": "waveform"
        default: "doc"
        }
    }

    private func stop() {
        task?.cancel()
        loading = nil
    }

    private func open(_ file: ReaderAttachment) {
        if let reason = file.unavailableReason { return model.show(reason, for: 6) }
        stop()
        loading = (file.id, 0)
        task = Task {
            do {
                let url = try await model.downloadAttachment(AttachmentRequest(key: key, part: file)) { here in
                    if loading?.id == file.id { loading?.here = here }
                }
                guard !Task.isCancelled else { return try FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
                preview = url
            } catch is CancellationError { return
            } catch { model.show("Couldn’t open \(AttachmentFile.filename(file.name)). \(error.localizedDescription)", for: 6) }
            if !Task.isCancelled { loading = nil }
        }
    }
}
