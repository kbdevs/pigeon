import SwiftUI

@main
struct PigeonApp: App {
    @State private var model = MailModel()
    @State private var showingCommandPalette = false

    var body: some Scene {
        WindowGroup {
            PigeonRootView(model: model, showingCommandPalette: $showingCommandPalette)
                .tint(.gray)
                .preferredColorScheme(.dark)
        }
        #if os(macOS)
        .commands { PigeonCommands(model: model, showingPalette: $showingCommandPalette) }
        #endif
    }
}

struct PigeonRootView: View {
    @Bindable var model: MailModel
    @Binding var showingCommandPalette: Bool
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            switch model.screen {
            case .loading:
                ProgressView("Connecting to Pigeon")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .signIn:
                SignInView(model: model)
            case .mail:
                MailWorkspace(model: model)
            }
        }
        #if os(iOS)
        .privacySensitive()
        .overlay {
            if scenePhase == .background {
                Color.black.ignoresSafeArea()
            }
        }
        #endif
        .task { await model.start() }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                if model.compose == nil { await model.refresh() }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, model.screen == .mail {
                Task { await model.refresh() }
            }
        }
        .sheet(item: composeBinding) { draft in
            ComposeView(model: model, compose: draft)
                #if os(macOS)
                .frame(minWidth: 480, minHeight: 540)
                #endif
        }
        #if os(macOS)
        .overlay {
            if showingCommandPalette {
                CommandPalette(model: model, isPresented: $showingCommandPalette)
                    .transition(.opacity)
                    .zIndex(1)
            }
        }
        #endif
    }

    private var composeBinding: Binding<ComposeDraft?> {
        Binding(
            get: { model.compose },
            set: { value in
                if value == nil, model.compose != nil {
                    Task { await model.closeCompose() }
                }
            }
        )
    }
}

private struct MailWorkspace: View {
    @Bindable var model: MailModel
    @State private var selection: String? = "@inboxes"
    @State private var column: NavigationSplitViewColumn = .detail

    var body: some View {
        NavigationSplitView(preferredCompactColumn: $column) {
            MailSidebar(model: model, selection: $selection)
                .navigationSplitViewColumnWidth(min: 210, ideal: 250, max: 320)
        } detail: {
            NavigationStack {
                MailListScreen(model: model)
                    .navigationDestination(for: MailKey.self) { key in
                        ReaderScreen(model: model, key: key)
                    }
            }
        }
        .navigationSplitViewStyle(.balanced)
        .onChange(of: selection) { _, newValue in
            guard let newValue else { return }
            column = .detail
            Task { await model.selectScope(newValue) }
        }
        .onChange(of: model.scope) { _, newValue in
            selection = newValue
        }
    }
}

private struct MailSidebar: View {
    @Bindable var model: MailModel
    @Binding var selection: String?

    var body: some View {
        List(selection: $selection) {
            Section {
                Label("Inbox", systemImage: "tray.full")
                    .tag("@inboxes")
                    .badge(model.directory?.inbox?.unread ?? 0)
                Label("Starred", systemImage: "star")
                    .tag("@starred")
                    .badge(model.directory?.starred?.unread ?? 0)
                Label("Drafts", systemImage: "doc")
                    .tag("@drafts")
                    .badge(model.draftRows.count)
            }

            let common = (model.directory?.unified ?? [])
                .filter { !["@inboxes", "@starred", "@drafts"].contains($0.id) && !$0.isHidden }
            if !common.isEmpty {
                Section("Mail") {
                    ForEach(common) { box in
                        Label(box.title, systemImage: symbol(for: box.role))
                            .tag(box.id)
                            .badge(box.count?.unread ?? 0)
                    }
                }
            }

            ForEach(model.accounts) { account in
                Section(account.title) {
                    ForEach((model.directory?.boxes ?? []).filter {
                        $0.account == account.info?.id && !$0.isHidden && $0.role != "all" && $0.role != "flagged"
                    }) { box in
                        Label(box.title, systemImage: symbol(for: box.role))
                            .tag(box.id)
                            .badge(box.count?.unread ?? 0)
                    }
                }
            }
        }
        .listStyle(.sidebar)
        .navigationTitle("Pigeon")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Task { await model.startDraft() }
                } label: {
                    Label("New Message", systemImage: "square.and.pencil")
                }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(!model.canCompose)
            }
        }
    }

    private func symbol(for role: String?) -> String {
        switch role {
        case "inbox": "tray"
        case "sent": "paperplane"
        case "drafts": "doc"
        case "trash": "trash"
        case "junk": "exclamationmark.shield"
        default: "folder"
        }
    }
}

private struct MailListScreen: View {
    @Bindable var model: MailModel
    @State private var showingAddAccount = false

    var body: some View {
        List {
            if model.scope == "@inboxes", let tabs = model.viewData?.tabs, !tabs.isEmpty {
                Section {
                    Picker("Inbox", selection: tabBinding) {
                        ForEach(tabs) { tab in
                            Text(tab.name).tag(tab.id)
                        }
                    }
                    .pickerStyle(.segmented)
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                }
            }

            if model.isDraftsScope {
                let drafts = model.draftsForCurrentScope()
                if drafts.isEmpty && threadRows.isEmpty {
                    emptyState("No drafts", detail: "Messages you start and save appear here.")
                } else if !drafts.isEmpty {
                    Section("Saved Drafts") {
                        ForEach(drafts) { draft in
                            Button {
                                Task { await model.openDraft(draft) }
                            } label: {
                                DraftRowView(draft: draft)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            } else if threadRows.isEmpty {
                if model.isLoading {
                    ProgressView().frame(maxWidth: .infinity).listRowSeparator(.hidden)
                }
            }

            ForEach(model.viewData?.rows ?? []) { row in
                switch row {
                case let .heading(_, label):
                    Text(label)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .padding(.top, 8)
                        .listRowSeparator(.hidden)
                case let .thread(thread):
                    NavigationLink(value: thread.key) {
                        ThreadRowView(thread: thread, clock: model.viewData?.clock)
                    }
                    .listRowInsets(EdgeInsets(top: 7, leading: 16, bottom: 7, trailing: 16))
                }
            }

            if model.viewData?.next != nil {
                Button {
                    Task { await model.loadMore() }
                } label: {
                    HStack {
                        Spacer()
                        if model.isLoading { ProgressView() } else { Text("Load more") }
                        Spacer()
                    }
                }
                .disabled(model.isLoading)
                .listRowSeparator(.hidden)
            }

            if let error = model.errorMessage.nonEmpty {
                Text(error)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .listRowSeparator(.hidden)
            }
            if let status = model.statusMessage.nonEmpty {
                Text(status)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .listRowSeparator(.hidden)
            }
        }
        .listStyle(.plain)
        .overlay {
            if !model.isDraftsScope && threadRows.isEmpty && !model.isLoading && model.errorMessage.isEmpty {
                mailboxEmptyState
            }
        }
        .navigationTitle(model.title(for: model.scope))
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Task { await model.startDraft() }
                } label: {
                    Label("New Message", systemImage: "square.and.pencil")
                }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(!model.canCompose)
            }
            ToolbarItem {
                Button {
                    showingAddAccount = true
                } label: {
                    Label("Add account", systemImage: "person.badge.plus")
                }
            }
            ToolbarItem {
                Menu {
                    Button("Refresh", systemImage: "arrow.clockwise") { Task { await model.refresh() } }
                    Button("Sign Out", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) {
                        Task { await model.signOut() }
                    }
                    .foregroundStyle(.white)
                } label: {
                    Label("Account", systemImage: "person.crop.circle")
                }
            }
        }
        .refreshable { await model.refresh() }
        .sheet(isPresented: $showingAddAccount) {
            AddAccountView(model: model)
        }
        .onReceive(NotificationCenter.default.publisher(for: .pigeonShowAddAccount)) { _ in
            showingAddAccount = true
        }
    }

    private var threadRows: [ThreadRow] {
        (model.viewData?.rows ?? []).compactMap {
            if case let .thread(thread) = $0 { thread } else { nil }
        }
    }

    private var tabBinding: Binding<String> {
        Binding(
            get: { model.tab ?? model.viewData?.tabs?.first?.id ?? "" },
            set: { value in Task { await model.selectTab(value) } }
        )
    }

    @ViewBuilder
    private var mailboxEmptyState: some View {
        if model.accounts.isEmpty {
            ContentUnavailableView {
                Label("Connect an email account", systemImage: "tray")
            } description: {
                Text("Your inbox will appear here after you add an account.")
            } actions: {
                Button("Add account", systemImage: "person.badge.plus") {
                    showingAddAccount = true
                }
                .buttonStyle(.borderedProminent)
            }
            .padding(.horizontal, 24)
        } else {
            ContentUnavailableView("No mail here", systemImage: "tray", description: Text("Pull down to refresh this mailbox."))
                .padding(.horizontal, 24)
        }
    }

    private func emptyState(_ title: String, detail: String) -> some View {
        ContentUnavailableView(title, systemImage: "tray", description: Text(detail))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }
}

private struct ThreadRowView: View {
    let thread: ThreadRow
    let clock: ViewClock?

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Circle()
                .fill(thread.facts?.unread == true ? Color.white : Color.clear)
                .frame(width: 8, height: 8)
                .padding(.top, 6)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(thread.sender)
                        .fontWeight(thread.facts?.unread == true ? .semibold : .regular)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    Text(dateLabel(thread.facts?.date, clock: clock))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .fixedSize()
                }
                HStack(spacing: 6) {
                    Text(thread.title)
                        .font(.body.weight(thread.facts?.unread == true ? .semibold : .regular))
                        .lineLimit(1)
                    if thread.facts?.starred == true {
                        Image(systemName: "star.fill").font(.caption2).foregroundStyle(.white)
                    }
                    if thread.facts?.attachment == true {
                        Image(systemName: "paperclip").font(.caption2).foregroundStyle(.secondary)
                    }
                }
                if let preview = thread.facts?.preview?.nonEmpty {
                    Text(preview)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func dateLabel(_ value: Double?, clock: ViewClock?) -> String {
        guard let value, value > 0 else { return "" }
        let date = Date(timeIntervalSince1970: value / 1000)
        let now = clock?.nowMS.map { Date(timeIntervalSince1970: $0 / 1000) } ?? Date()
        if Calendar.current.isDate(date, inSameDayAs: now) {
            return date.formatted(date: .omitted, time: .shortened)
        }
        if Calendar.current.isDate(date, equalTo: now, toGranularity: .year) {
            return date.formatted(.dateTime.month(.abbreviated).day())
        }
        return date.formatted(.dateTime.month(.abbreviated).day().year())
    }
}

private struct DraftRowView: View {
    let draft: DraftRow

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(draft.recipients)
                .fontWeight(.medium)
                .lineLimit(1)
            Text(draft.title).lineLimit(1)
            if let preview = draft.preview?.nonEmpty {
                Text(preview).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        .padding(.vertical, 5)
        .contentShape(Rectangle())
    }
}

private struct ReaderScreen: View {
    @Bindable var model: MailModel
    let key: MailKey

    var body: some View {
        ScrollView {
            if model.loadingReader {
                ProgressView().padding(.top, 36)
            } else if let error = model.readerError.nonEmpty {
                ContentUnavailableView("Couldn’t open this message", systemImage: "exclamationmark.mail", description: Text(error))
            } else if model.readerMessages.isEmpty {
                ContentUnavailableView("No message content", systemImage: "envelope")
            } else {
                LazyVStack(alignment: .leading, spacing: 14) {
                    ForEach(model.readerMessages) { message in
                        MessageCard(message: message)
                    }
                }
                .frame(maxWidth: 860, alignment: .leading)
                .padding()
                .frame(maxWidth: .infinity)
            }
        }
        .navigationTitle(model.reader?.page?.title ?? "Message")
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    Task { await model.toggleStar(key, currentValue: model.isStarred(key)) }
                } label: {
                    Label(model.isStarred(key) ? "Remove Star" : "Star", systemImage: model.isStarred(key) ? "star.fill" : "star")
                }
                Menu {
                    Button("Reply", systemImage: "arrowshape.turn.up.left") { reply("Reply") }
                    Button("Reply All", systemImage: "arrowshape.turn.up.left.2") { reply("ReplyAll") }
                    Button("Forward", systemImage: "arrowshape.turn.up.right") { reply("Forward") }
                } label: {
                    Label("Reply", systemImage: "arrowshape.turn.up.left")
                }
            }
        }
        .task(id: key.id) { await model.openReader(key) }
        .refreshable { await model.openReader(key) }
    }

    private func reply(_ mode: String) {
        let parent = model.readerMessages.last?.header?.id
        Task { await model.startDraft(mode: mode, account: key.account, parent: parent) }
    }
}

private struct MessageCard: View {
    let message: ReaderMessage

    var body: some View {
        let header = message.header
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 5) {
                Text(header?.from?.displayName ?? "Unknown sender")
                    .font(.headline)
                if let to = header?.to, !to.isEmpty {
                    Text("To: \(to.map(\.displayName).joined(separator: ", "))")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                if let cc = header?.cc, !cc.isEmpty {
                    Text("Cc: \(cc.map(\.displayName).joined(separator: ", "))")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                if let date = header?.date, date > 0 {
                    Text(Date(timeIntervalSince1970: date / 1000).formatted(date: .long, time: .shortened))
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                }
            }
            Divider()
            Text(header?.text?.nonEmpty ?? header?.preview ?? "No readable text in this message.")
                .font(.body)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(18)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(.quaternary, lineWidth: 1)
        }
    }
}

private struct ComposeView: View {
    @Bindable var model: MailModel
    @Bindable var compose: ComposeDraft
    @State private var confirmDiscard = false

    var body: some View {
        NavigationStack {
            Form {
                Section("Recipients") {
                    if !compose.from.isEmpty { LabeledContent("From", value: compose.from) }
                    TextField("To", text: $compose.to)
                    TextField("Cc", text: $compose.cc)
                    TextField("Bcc", text: $compose.bcc)
                }
                Section {
                    TextField("Subject", text: $compose.subject)
                    TextEditor(text: $compose.body)
                        .frame(minHeight: 230)
                        .accessibilityLabel("Message body")
                }
                if let quote = compose.data.quote?.nonEmpty {
                    Section("Quoted message") {
                        Text(quote)
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                }
                if let attachments = compose.data.attachments, !attachments.isEmpty {
                    Section("Attachments") {
                        ForEach(attachments, id: \.id) { attachment in
                            Label(attachment.name ?? "Attachment", systemImage: "paperclip")
                        }
                        Text("Existing attachments stay with this draft.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                if let error = compose.error.nonEmpty {
                    Text(error).font(.callout).foregroundStyle(.secondary)
                }
            }
            .disabled(compose.isSending || compose.isSaving)
            .navigationTitle(compose.data.mode == "Reply" ? "Reply" : compose.data.mode == "Forward" ? "Forward" : "New Message")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { Task { await model.closeCompose() } }
                        .disabled(compose.isSaving || compose.isSending)
                }
                ToolbarItem {
                    Menu {
                        Button("Save Draft", systemImage: "square.and.arrow.down") {
                            Task { _ = await model.saveCompose() }
                        }
                        Button("Discard Draft", systemImage: "trash", role: .destructive) {
                            confirmDiscard = true
                        }
                        .foregroundStyle(.white)
                    } label: {
                        Label("Draft options", systemImage: "ellipsis.circle")
                    }
                    .disabled(compose.isSaving || compose.isSending)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await model.sendCompose() }
                    } label: {
                        if compose.isSending { ProgressView().controlSize(.small) }
                        else { Text("Send") }
                    }
                    .disabled(compose.isSaving || compose.isSending)
                }
            }
            .confirmationDialog("Discard this draft?", isPresented: $confirmDiscard, titleVisibility: .visible) {
                Button("Discard Draft", role: .destructive) { Task { await model.discardCompose() } }
                    .foregroundStyle(.white)
                Button("Keep Editing", role: .cancel) { }
            } message: {
                Text("This removes the draft from all your devices.")
            }
        }
        .interactiveDismissDisabled()
    }
}
