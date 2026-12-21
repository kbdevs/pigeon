import SwiftUI
#if os(iOS) && (DEBUG || PIGEON_TESTFLIGHT)
import Debuggah
#endif
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

@main
struct PigeonApp: App {
    @State private var model = MailModel()
    @State private var showingCommandPalette = false

    #if os(iOS)
    init() {
        configureMailTypography()
    }
    #endif

    var body: some Scene {
        WindowGroup {
            PigeonRootView(model: model, showingCommandPalette: $showingCommandPalette)
                #if os(iOS)
                .font(.pigeon(.body))
                #endif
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
    @State private var wasInBackground = false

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
        .privacySensitive(scenePhase == .background)
        .overlay {
            if scenePhase == .background {
                Color.black.ignoresSafeArea()
            }
        }
        #endif
        .task { await model.start() }
        #if os(iOS) && (DEBUG || PIGEON_TESTFLIGHT)
        .onChange(of: model.screen == .mail && !model.enteringCredentials, initial: true) { _, allowed in
            if allowed { installTestRecorder() } else { Debuggah.uninstall() }
        }
        .onDisappear { Debuggah.uninstall() }
        #endif
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                if model.compose == nil { await model.refresh() }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { wasInBackground = true }
            if phase == .active, model.screen == .mail {
                #if os(iOS) && (DEBUG || PIGEON_TESTFLIGHT)
                if !model.enteringCredentials { installTestRecorder() }
                #endif
                if wasInBackground {
                    wasInBackground = false
                    Task { await model.refresh() }
                }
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

#if os(iOS) && (DEBUG || PIGEON_TESTFLIGHT)
@MainActor
func installTestRecorder() {
    if let window = try? PasskeyAuthenticator.activeWindow() { Debuggah.install(in: window) }
}
#endif

private struct MailWorkspace: View {
    @Bindable var model: MailModel
    @State private var column: NavigationSplitViewColumn = .detail
    @State private var path: [MailKey] = []

    var body: some View {
        NavigationSplitView(preferredCompactColumn: $column) {
            MailSidebar(model: model) { scope in
                path.removeAll()
                column = .detail
                Task { await model.selectScope(scope) }
            }
            .navigationSplitViewColumnWidth(min: 210, ideal: 250, max: 320)
        } detail: {
            NavigationStack(path: $path) {
                MailListScreen(model: model)
                    .navigationDestination(for: MailKey.self) { key in
                        ReaderScreen(model: model, key: key)
                    }
            }
        }
        .navigationSplitViewStyle(.balanced)
        .onChange(of: model.scope) {
            path.removeAll()
            column = .detail
        }
    }
}

private struct MailSidebar: View {
    let model: MailModel
    let open: (String) -> Void

    var body: some View {
        List {
            Section {
                mailbox("Inbox", "tray.full", "@inboxes", model.directory?.inbox?.unread)
                mailbox("Starred", "star", "@starred", model.directory?.starred?.unread)
                mailbox("Drafts", "doc", "@drafts", model.draftRows.count)
                TrackedMailButton(model: model)
            }
            let common = (model.directory?.unified ?? [])
                .filter { !["@inboxes", "@starred", "@drafts"].contains($0.id) && !$0.isHidden }
            if !common.isEmpty {
                Section("Mail") {
                    ForEach(common) { box in
                        mailbox(box.title, symbol(for: box.role), box.id, box.count?.unread)
                    }
                }
            }
            ForEach(MailboxGroup.allCases, id: \.self) { group in
                let members = model.accounts.filter { model.group(for: $0) == group }
                if !members.isEmpty {
                    Section(group.rawValue) {
                        ForEach(members) { account in
                            accountRows(account)
                        }
                    }
                }
            }
        }
        .listStyle(.sidebar)
        .navigationTitle("Pigeon")
        #if os(iOS)
        .toolbarTitleDisplayMode(.inlineLarge)
        .contentMargins(.top, 10, for: .scrollContent)
        #endif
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

    @ViewBuilder private func accountRows(_ account: AccountEntry) -> some View {
        ForEach((model.directory?.boxes ?? []).filter {
            $0.account == account.info?.id && !$0.isHidden && $0.role != "all" && $0.role != "flagged"
        }) { box in
            let name = account.address.nonEmpty ?? account.title
            mailbox(box.role == "inbox" ? name : "\(name) · \(box.title)", symbol(for: box.role), box.id, box.count?.unread)
                .contextMenu { MailboxGroupPicker(model: model, account: account) }
        }
        if let trouble = account.trouble?.nonEmpty {
            Button {
                Task { await model.refresh(force: true) }
            } label: {
                Label("\(trouble). Retry", systemImage: "arrow.clockwise")
                    .font(.pigeon(.subheadline))
            }
            .disabled(model.isRefreshing)
        }
    }

    private func mailbox(_ name: String, _ icon: String, _ id: String, _ unread: Int?) -> some View {
        Button { open(id) } label: {
            HStack {
                Image(systemName: icon).frame(width: 24).foregroundStyle(.secondary)
                Text(name).font(.pigeon(.callout)).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                if let unread, unread > 0 {
                    Text(unread.formatted()).font(.pigeon(.subheadline)).monospacedDigit()
                        .foregroundStyle(.secondary).fixedSize()
                }
            }
            .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(model.scope == id ? .isSelected : [])
        #if os(macOS)
        .listRowBackground(model.scope == id ? Color.secondary.opacity(0.2) : Color.clear)
        #endif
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
    @State private var showingSettings = false
    @State private var searchPresented = false

    private var searchPlacement: SearchFieldPlacement {
        #if os(iOS)
        .navigationBarDrawer(displayMode: .always)
        #else
        .toolbar
        #endif
    }

    var body: some View {
        List {
            if !model.showingSearch, !model.accounts.isEmpty, let tabs = model.viewData?.tabs, !tabs.isEmpty {
                InboxCategories(tabs: tabs, selection: tabBinding)
                    .listRowInsets(EdgeInsets())
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
            }

            if model.isDraftsScope && !model.showingSearch {
                let drafts = model.draftsForCurrentScope()
                if drafts.isEmpty && !hasThreads {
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
            } else if !model.showingSearch && !hasThreads && model.isLoading {
                ProgressView().frame(maxWidth: .infinity).listRowSeparator(.hidden)
            }

            ForEach(model.viewData?.rows ?? []) { row in
                switch row {
                case let .heading(_, label):
                    Text(label)
                        .font(.pigeon(.subheadline, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .padding(.top, 8)
                        .listRowSeparator(.hidden)
                case let .thread(thread):
                    ThreadRowView(model: model, thread: thread)
                        .listRowInsets(EdgeInsets(top: 11, leading: 16, bottom: 11, trailing: 16))
                }
            }

            if let cursor = model.viewData?.next, model.searchFailure == nil, model.errorMessage.isEmpty {
                ProgressView()
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .accessibilityLabel("Loading more messages")
                    .listRowSeparator(.hidden)
                    .onChange(of: model.listIsLoading ? nil : cursor, initial: true) { _, next in
                        guard let next else { return }
                        Task {
                            if model.viewData?.next == next { await model.loadMore() }
                        }
                    }
            }

            if !model.showingSearch, let status = model.statusMessage.nonEmpty {
                Text(status)
                    .font(.pigeon(.footnote))
                    .foregroundStyle(.secondary)
                    .listRowSeparator(.hidden)
            }
        }
        .listStyle(.plain)
        .safeAreaInset(edge: .bottom) {
            if case let .request(after) = model.searchFailure, hasThreads {
                HStack {
                    Text(after == nil ? "Couldn’t refresh results." : "Couldn’t load more results.")
                        .font(.pigeon(.callout))
                    Spacer()
                    Button("Try again") { model.search(after: after) }
                }
                .padding()
                .background(.bar)
            } else if let error = model.errorMessage.nonEmpty {
                HStack {
                    Text(error).font(.pigeon(.callout))
                    Spacer()
                    Button("Refresh") { Task { await model.refresh(force: true) } }
                        .disabled(model.isRefreshing)
                }
                .padding()
                .background(.bar)
            }
        }
        .overlay {
            if model.showingSearch && !hasThreads {
                MailSearchStatus(model: model)
            } else if !model.isDraftsScope && !hasThreads && !model.isLoading && model.errorMessage.isEmpty {
                mailboxEmptyState
            }
        }
        .navigationTitle(model.showingSearch ? "Synced inboxes" : model.title(for: model.scope))
        .searchable(text: $model.searchText, isPresented: $searchPresented,
                    placement: searchPlacement, prompt: "Search synced inboxes")
        .autocorrectionDisabled()
        .onSubmit(of: .search) {
            if model.viewData == nil { model.search() }
        }
        .onChange(of: model.scope) { searchPresented = false }
        #if os(iOS)
        .textInputAutocapitalization(.never)
        .toolbarTitleDisplayMode(.inlineLarge)
        #endif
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
                Menu {
                    Button("Search mail", systemImage: "magnifyingglass") { searchPresented = true }
                        .keyboardShortcut("f", modifiers: .command)
                    Button("Settings", systemImage: "gearshape") { showingSettings = true }
                    Button("Refresh", systemImage: "arrow.clockwise") { Task { await model.refresh(force: true) } }
                    Button("Sign out", systemImage: "rectangle.portrait.and.arrow.right") {
                        Task { await model.signOut() }
                    }
                } label: {
                    Label("More", systemImage: "ellipsis")
                }
            }
        }
        .refreshable { await model.refresh(force: true) }
        .onChange(of: showingAddAccount) { _, showing in model.enteringCredentials = showing }
        .sheet(isPresented: $showingAddAccount) {
            AddAccountView(model: model)
        }
        .sheet(isPresented: $showingSettings) {
            SortEarlierMailView(model: model)
                #if os(macOS)
                .frame(minWidth: 460, minHeight: 520)
                #endif
        }
        .onReceive(NotificationCenter.default.publisher(for: .pigeonShowAddAccount)) { _ in
            showingAddAccount = true
        }
    }

    private var hasThreads: Bool {
        (model.viewData?.rows ?? []).contains {
            if case .thread = $0 { true } else { false }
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
        } else if let selected = model.tab, selected != "all",
                  let tab = model.viewData?.tabs?.first(where: { $0.id == selected }) {
            ContentUnavailableView {
                Label("No mail in \(tab.name)", systemImage: "tray")
            } description: {
                Text("All Mail includes every synced message in this inbox, even if it hasn’t been sorted yet.")
            } actions: {
                Button("Show All Mail") { Task { await model.selectTab("all") } }
                Button("Sort earlier mail", systemImage: "sparkles") { showingSettings = true }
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

private struct MailSearchStatus: View {
    let model: MailModel

    var body: some View {
        switch model.searchFailure {
        case .tooLong:
            ContentUnavailableView("Search text is too long", systemImage: "magnifyingglass",
                                   description: Text("Try a shorter name or phrase."))
        case .request:
            ContentUnavailableView {
                Label("Couldn’t search synced inboxes", systemImage: "magnifyingglass")
            } actions: {
                Button("Try again") { model.search() }
            }
        case nil:
            if model.listIsLoading {
                ProgressView("Searching synced inboxes…")
            } else {
                ContentUnavailableView("No matches in synced inboxes", systemImage: "magnifyingglass",
                                       description: Text("Try a different sender, subject, or phrase from a message preview."))
            }
        }
    }
}

private struct ThreadRowView: View {
    let model: MailModel
    let thread: ThreadRow
    @Environment(\.dynamicTypeSize) private var typeSize

    private var unread: Bool { thread.facts?.unread == true }
    private var starred: Bool { thread.facts?.starred == true }

    var body: some View {
        NavigationLink(value: thread.key) {
            HStack(alignment: .top, spacing: 12) {
                SenderIcon(model: model, path: thread.facts?.senderIcon, unread: unread)
                VStack(alignment: .leading, spacing: 3) {
                    let layout = typeSize.isAccessibilitySize
                        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 3))
                        : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 6))
                    layout {
                        Text(thread.sender)
                            .font(.pigeon(.body, weight: unread ? .bold : .medium))
                            .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        HStack(spacing: 6) {
                            if let count = thread.facts?.messages, count > 1 {
                                Text("\(count)").accessibilityLabel("\(count) messages")
                            }
                            if starred {
                                Image(systemName: "star.fill").foregroundStyle(.primary)
                                    .accessibilityLabel("Starred")
                            }
                            if thread.facts?.attachment == true {
                                Image(systemName: "paperclip").accessibilityLabel("Attachment")
                            }
                            Text(mailDate(thread.facts?.date, clock: model.clock))
                                .monospacedDigit()
                        }
                        .font(.pigeon(.footnote))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: !typeSize.isAccessibilitySize, vertical: true)
                    }
                    Text(thread.title)
                        .font(.pigeon(.subheadline, weight: unread ? .semibold : .regular))
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                    if let preview = thread.facts?.preview?.nonEmpty {
                        Text(MailBody.preview(preview))
                            .font(.pigeon(.subheadline))
                            .foregroundStyle(.secondary)
                            .lineLimit(model.accounts.count > 1 ? 1 : 2)
                    }
                    if model.accounts.count > 1,
                       let account = model.accounts.first(where: { $0.info?.id == thread.key.account }) {
                        Label(account.address.nonEmpty ?? account.title, systemImage: "tray")
                            .labelStyle(.titleAndIcon)
                            .font(.pigeon(.footnote))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .padding(.top, 1)
                    }
                }
            }
            .contentShape(Rectangle())
            .accessibilityElement(children: .combine)
            .accessibilityValue(unread ? "Unread" : "Read")
        }
        .navigationLinkIndicatorVisibility(.hidden)
        .swipeActions(edge: .leading) {
            readButton
            starButton
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            archiveButton
            trashButton
        }
        .contextMenu {
            readButton
            starButton
            Divider()
            archiveButton
            trashButton
        }
    }

    private var readButton: some View {
        Button(unread ? "Mark as read" : "Mark as unread", systemImage: unread ? "envelope.open" : "envelope") {
            apply(.read(unread))
        }
    }

    private var starButton: some View {
        Button(starred ? "Remove star" : "Star", systemImage: starred ? "star.slash" : "star") {
            Task { await model.toggleStar(thread.key, currentValue: starred) }
        }
    }

    private var archiveButton: some View {
        Button("Archive", systemImage: "archivebox") { apply(.archive) }
    }

    private var trashButton: some View {
        Button("Move to Trash", systemImage: "trash", role: .destructive) { apply(.trash) }
    }

    private func apply(_ action: MessageAction) {
        Task { await model.applyAction(action, to: thread.key) }
    }
}

struct SenderIcon: View {
    let model: MailModel
    let path: String?
    var unread = false
    @ScaledMetric(relativeTo: .body) private var diameter = 44.0
    @State private var iconData: Data?
    @State private var loadedPath: String?

    var body: some View {
        let size = min(diameter, 52)
        Circle()
            .fill(Color(white: 0.2))
            .overlay {
                if loadedPath == path, let iconData, let image = senderPlatformImage(iconData) {
                    image.renderingMode(.original).resizable().scaledToFit()
                        .padding(path == "/sender-icons/testflight.png" ? 0 : size * 0.035)
                        .background(.white)
                } else {
                    Image(systemName: "person.fill").foregroundStyle(.secondary)
                }
            }
            .clipShape(Circle())
            .frame(width: size, height: size)
            .overlay(alignment: .topLeading) {
                if unread {
                    Circle().fill(.white).frame(width: 9, height: 9)
                        .background(.black, in: Circle().inset(by: -2))
                }
            }
            .accessibilityHidden(true)
            .task(id: path) {
                guard let path, loadedPath != path || iconData == nil else { return }
                let data = await model.senderIconData(path: path)
                guard !Task.isCancelled else { return }
                iconData = data
                loadedPath = path
            }
    }
}

private func senderPlatformImage(_ data: Data) -> Image? {
    #if canImport(UIKit)
    guard let image = UIImage(data: data) else { return nil }
    return Image(uiImage: image)
    #elseif canImport(AppKit)
    guard let image = NSImage(data: data) else { return nil }
    return Image(nsImage: image)
    #else
    return nil
    #endif
}

func mailDate(_ value: Double?, clock: ViewClock?) -> String {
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

private struct DraftRowView: View {
    let draft: DraftRow

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(draft.recipients)
                .fontWeight(.medium)
                .lineLimit(1)
            Text(draft.title).lineLimit(1)
            if let preview = draft.preview?.nonEmpty {
                Text(preview).font(.pigeon(.subheadline)).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        .padding(.vertical, 5)
        .contentShape(Rectangle())
    }
}

private struct ComposeSenderOption: Identifiable {
    let account: AccountEntry
    let address: String

    var id: String { address.lowercased() }
}

private struct ComposeView: View {
    @Bindable var model: MailModel
    @Bindable var compose: ComposeDraft
    @Environment(\.scenePhase) private var scenePhase
    @State private var confirmExit = false
    @State private var showCopies: Bool
    @FocusState private var focusedField: String?

    init(model: MailModel, compose: ComposeDraft) {
        self.model = model
        self.compose = compose
        _showCopies = State(initialValue: !compose.fields.cc.isEmpty || !compose.fields.bcc.isEmpty)
    }

    private var title: String {
        switch compose.data.mode {
        case "Reply": "Reply"
        case "ReplyAll": "Reply All"
        case "Forward": "Forward"
        default: "New Message"
        }
    }

    private var senders: [String] {
        let account = model.accounts.first { $0.info?.id == compose.data.account }
        return account?.identities?.filter(\.verified).map(\.address) ?? []
    }

    private var newSenders: [ComposeSenderOption] {
        let choices: [ComposeSenderOption] = model.accounts.filter { $0.info?.id != nil && $0.rights?.canSend == true }.flatMap { account in
            (account.identities ?? []).filter { $0.verified && !$0.address.isEmpty }
                .map { ComposeSenderOption(account: account, address: $0.address) }
        }
        let counts = Dictionary(grouping: choices, by: { $0.address.lowercased() }).mapValues(\.count)
        return choices.filter { counts[$0.address.lowercased()] == 1 }
            .sorted { $0.address.localizedCaseInsensitiveCompare($1.address) == .orderedAscending }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    let senders = self.senders
                    if compose.data.mode == "New", !newSenders.isEmpty {
                        Menu {
                            ForEach(newSenders) { choice in
                                let name = choice.address == choice.account.title ? choice.address : "\(choice.address) · \(choice.account.title)"
                                Button {
                                    compose.fields.from = choice.address
                                } label: {
                                    if compose.fields.from.caseInsensitiveCompare(choice.address) == .orderedSame {
                                        Label(name, systemImage: "checkmark")
                                    } else {
                                        Text(name)
                                    }
                                }
                            }
                        } label: {
                            HStack {
                                Text("From").foregroundStyle(.secondary)
                                Spacer()
                                Text(compose.fields.from.nonEmpty ?? "Choose sender")
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .foregroundStyle(.primary)
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.pigeon(.footnote))
                                    .foregroundStyle(.secondary)
                            }
                            .contentShape(Rectangle())
                        }
                        .tint(.primary)
                    } else if senders.count > 1, senders.contains(compose.fields.from) {
                        Picker("From", selection: $compose.fields.from) {
                            ForEach(senders, id: \.self) { Text($0) }
                        }
                    } else if !compose.fields.from.isEmpty {
                        LabeledContent("From", value: compose.fields.from)
                    }
                    HStack {
                        recipient("To", text: $compose.fields.to)
                        if !showCopies {
                            Button("Cc/Bcc") {
                                showCopies = true
                                focusedField = "Cc"
                            }
                                .buttonStyle(.borderless)
                                .accessibilityLabel("Show Cc and Bcc")
                        }
                    }
                    if showCopies {
                        recipient("Cc", text: $compose.fields.cc)
                        recipient("Bcc", text: $compose.fields.bcc)
                    }
                }
                Section {
                    TextField("Subject", text: $compose.fields.subject)
                    TextEditor(text: $compose.fields.body)
                        .focused($focusedField, equals: "Body")
                        .frame(minHeight: 230)
                        .accessibilityLabel("Message body")
                }
                if let quote = compose.data.quote?.nonEmpty {
                    Section("Quoted message") {
                        Text(quote)
                            .font(.pigeon(.callout))
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                }
                Section {
                    Toggle("Track opens", systemImage: "eye", isOn: $compose.fields.trackOpens)
                        .toggleStyle(.switch)
                    if compose.fields.trackOpens {
                        Text("Recipients see a tracking notice. Pigeon records the first image load. Mail apps can block the image or load it through a proxy.")
                            .font(.pigeon(.footnote))
                            .foregroundStyle(.secondary)
                    }
                }
                if let error = compose.error.nonEmpty {
                    Section {
                        Label(error, systemImage: "exclamationmark.circle")
                            .font(.pigeon(.callout))
                        if compose.hasChanges {
                            Button("Review Draft Options") { confirmExit = true }
                                .disabled(compose.saving != nil)
                        }
                    }
                }
                if let attachments = compose.data.attachments, !attachments.isEmpty {
                    Section("Attachments") {
                        ForEach(attachments, id: \.id) { attachment in
                            Label(attachment.name ?? "Attachment", systemImage: "paperclip")
                        }
                        Text("Existing attachments stay with this draft.")
                            .font(.pigeon(.footnote))
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .defaultFocus($focusedField, compose.fields.to.isEmpty ? "To" : "Body")
            .disabled(compose.action != nil)
            .navigationTitle(title)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        if compose.hasChanges && !compose.error.isEmpty && compose.saving == nil {
                            confirmExit = true
                        } else {
                            Task { await model.finishCompose(compose, action: .close) }
                        }
                    }
                    .disabled(compose.action != nil)
                }
                ToolbarItem {
                    Menu {
                        Button("Save Draft", systemImage: "square.and.arrow.down") {
                            Task { await model.saveCompose(compose) }
                        }
                        .keyboardShortcut("s", modifiers: .command)
                        Button("Discard Draft", systemImage: "trash") {
                            Task { await model.finishCompose(compose, action: .discard) }
                        }
                    } label: {
                        Label("Draft options", systemImage: "ellipsis.circle")
                    }
                    .disabled(compose.action != nil)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await model.finishCompose(compose, action: .send) }
                    } label: {
                        if compose.action == .send { ProgressView().controlSize(.small) }
                        else { Text("Send") }
                    }
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(compose.action != nil)
                }
            }
            .confirmationDialog("Unsaved changes", isPresented: $confirmExit, titleVisibility: .visible) {
                Button("Retry Save and Close") {
                    Task { await model.finishCompose(compose, action: .close) }
                }
                if compose.data.attachments?.isEmpty != false {
                    Button("Save as New Message") {
                        Task { await model.finishCompose(compose, action: .copy) }
                    }
                }
                Button("Close Without Saving", role: .destructive) { model.closeWithoutSaving(compose) }
                    .disabled(compose.saving != nil)
                Button("Keep Editing", role: .cancel) { }
            } message: {
                Text("If you close without saving, you lose your unsaved changes. The draft on the server stays as it is.")
            }
        }
        .interactiveDismissDisabled()
        .task(id: compose.fields) {
            guard compose.hasChanges || compose.saving != nil else { return }
            do { try await Task.sleep(for: .milliseconds(750)) } catch { return }
            await model.saveCompose(compose, automatically: true)
        }
        .onChange(of: scenePhase) { _, phase in
            guard compose.hasChanges || compose.saving != nil else { return }
            if phase == .background {
                saveInBackground()
            } else if phase == .active {
                Task { await model.saveCompose(compose, automatically: true) }
            }
        }
    }

    private func saveInBackground() {
        #if os(iOS)
        let app = UIApplication.shared
        var identifier = UIBackgroundTaskIdentifier.invalid
        func finish() {
            guard identifier != .invalid else { return }
            app.endBackgroundTask(identifier)
            identifier = .invalid
        }
        identifier = app.beginBackgroundTask(withName: "Save draft") { finish() }
        #endif
        Task {
            if compose.action != nil {
                _ = await compose.saving?.value
            } else {
                await model.saveCompose(compose, automatically: true)
            }
            #if os(iOS)
            finish()
            #endif
        }
    }

    private func recipient(_ label: String, text: Binding<String>) -> some View {
        HStack {
            Text(label).foregroundStyle(.secondary).accessibilityHidden(true)
            TextField("", text: text)
                .focused($focusedField, equals: label)
                .accessibilityLabel(label)
                .autocorrectionDisabled()
                #if os(iOS)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                #endif
        }
    }
}
