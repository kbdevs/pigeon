import SwiftUI

struct InboxScreen: View {
    @Bindable var model: MailModel
    @Binding var sheet: HomeSheet?
    @Binding var open: MailKey?
    /// The open message is next to the list.
    let wide: Bool
    let choose: (String) -> Void
    @Environment(\.buttonSide) private var side
    @Binding var searching: Bool
    /// The search is put away for a moment and keeps its words.
    let rearranging: Bool
    @State private var selecting = false
    @State private var selection: Set<MailKey> = []
    @AppStorage("seenUnread") private var seenUnread = Data()

    private var tabs: [ViewTab] {
        guard model.isInboxScope else { return [] }
        if let tabs = model.viewData?.tabs, !tabs.isEmpty { return tabs }
        // The names never change, so the filters are on screen before the first answer.
        return ["Primary", "Transactions", "Updates", "Promotions", "All Mail"]
            .map { ViewTab(id: $0 == "All Mail" ? "all" : $0.lowercased(), name: $0, unread: nil) }
    }
    private var tab: String { model.tab ?? model.viewData?.activeTab ?? "primary" }
    /// Nil until the first answer arrives.
    private var unread: Int? { tabs.first { $0.id == tab }?.unread ?? model.viewData?.count?.unread }

    var body: some View {
        list
            .safeAreaBar(edge: .top, spacing: 0) { if !searching { header } }
            .overlay(alignment: .bottom) {
                // Mail fades out before it reaches the search field.
                if side == nil {
                    LinearGradient(stops: [.init(color: .page.opacity(0), location: 0), .init(color: .page.opacity(0.94), location: 0.55),
                                           .init(color: .page, location: 1)], startPoint: .top, endPoint: .bottom)
                        .frame(height: 118).ignoresSafeArea(.container, edges: .bottom).allowsHitTesting(false)
                }
            }
            .overlay { placeholder }
            .background(.page)
            .toolbarVisibility(.hidden, for: .navigationBar)
            .background { Bars(top: false, bottom: true).accessibilityHidden(true) }
            .navigationTitle(model.title(for: model.scope))
            // The system field sits above the keyboard, where a thumb can reach it.
            .searchable(text: Binding { rearranging || ownSearch ? "" : model.searchText } set: { if !rearranging, !ownSearch { model.searchText = $0 } },
                        isPresented: $searching, prompt: "Search mail")
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
            .toolbar { bottomBar }
            .toolbar(removing: .sidebarToggle)
            .onChange(of: model.scope) { searching = false; stopSelecting() }
            .onChange(of: model.tab) { stopSelecting() }
            .onChange(of: searching) { stopSelecting() }
            .onChange(of: model.showingSearch) { _, active in if active, !ownSearch { searching = true } }
            // A message that opens next to its search result needs the room that the keyboard takes.
            .onChange(of: open) {
                if wide, open != nil { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
            }
            .onChange(of: tabs.map(\.unread), initial: true) { markSeen() }
            .onChange(of: tab) { markSeen() }
            .sensoryFeedback(.selection, trigger: model.tab)
            .sensoryFeedback(.selection, trigger: selection)
    }

    // MARK: Header

    private var header: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                if selecting {
                    Text(selection.isEmpty ? "Select messages" : "\(selection.count) selected")
                        .font(.pigeon(.title, weight: .semibold)).tracking(-0.6)
                        .lineLimit(1).minimumScaleFactor(0.7)
                        .contentTransition(.numericText())
                    Spacer(minLength: 8)
                    Button("Cancel") { stopSelecting() }.buttonStyle(QuietButtonStyle())
                } else {
                    title
                    Spacer(minLength: 8)
                    if !model.showingSearch, model.unreadOnly || (unread ?? 0) > 0 {
                        Button(unread.map { "\($0.formatted()) unread" } ?? "Unread") { Task { await model.toggleUnreadOnly() } }
                            .buttonStyle(QuietButtonStyle(on: model.unreadOnly))
                            .monospacedDigit()
                            .fixedSize()
                            .accessibilityLabel("Show only unread" + (unread.map { ", \($0)" } ?? ""))
                            .accessibilityAddTraits(model.unreadOnly ? .isSelected : [])
                    }
                    more
                }
            }
            .frame(minHeight: 48)
            if ownSearch { search }
            if !tabs.isEmpty, !model.showingSearch {
                CategoryTabs(tabs: tabs, selected: tab, fresh: freshTabs) { id in
                    Task { await model.selectTab(id) }
                }
            }
        }
        .padding(.horizontal, 16)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    private var title: some View {
        Button { sheet = .mailboxes } label: {
            HStack(spacing: 7) {
                Text(accountLabel(for: model.scope) ?? model.title(for: model.scope)).font(.pigeon(.title, weight: .semibold)).tracking(-0.6)
                    .lineLimit(1).truncationMode(.middle).minimumScaleFactor(0.7)
                Image(systemName: "chevron.down").font(.system(size: 13, weight: .bold)).foregroundStyle(.ink3)
                    .offset(y: 1.5)
            }
            .foregroundStyle(.ink)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Switch mailbox")
        .popover(isPresented: Binding { wide && sheet == .mailboxes } set: { if !$0, sheet == .mailboxes { sheet = nil } }) {
            MailboxList(model: model, sheet: $sheet, choose: choose)
                .frame(width: 340).frame(idealHeight: 600)
                .presentationBackground(.raised)
        }
    }

    /// iPadOS does not put the system’s search field at the bottom, so an iPad gets a plain one under the title.
    private let ownSearch = UIDevice.current.userInterfaceIdiom == .pad

    private var search: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").font(.system(size: 14, weight: .medium)).foregroundStyle(.ink3)
            TextField("Search mail", text: $model.searchText, prompt: Text("Search mail").foregroundStyle(.ink3))
                .font(.pigeon(.subheadline)).foregroundStyle(.ink).tint(.blue)
                .autocorrectionDisabled().textInputAutocapitalization(.never)
                .submitLabel(.search)
                .onSubmit { if model.viewData == nil { model.search() } }
            if !model.searchText.isEmpty {
                Button("Clear search", systemImage: "xmark.circle.fill") { model.searchText = "" }
                    .labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(.ink3)
            }
        }
        .padding(.horizontal, 13)
        .frame(minHeight: 36)
        .background(.control, in: Capsule())
        .padding(.vertical, 4)
    }

    private var composeButton: some View {
        Button { Task { await model.startDraft() } } label: { Label("New message", systemImage: "square.and.pencil").labelStyle(.iconOnly) }
            .keyboardShortcut("n", modifiers: .command)
            .disabled(!model.canCompose)
    }

    private var more: some View {
        Menu {
            Button("Select messages", systemImage: "checkmark.circle") { selecting = true }
            Button("Check for new mail", systemImage: "arrow.clockwise") { Task { await model.refresh(force: true) } }
            Button("Settings", systemImage: "gearshape") { sheet = .settings }
        } label: {
            Image(systemName: "ellipsis").font(.system(size: 15, weight: .semibold)).foregroundStyle(.ink)
                .frame(width: 34, height: 34)
                .background(.control, in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .padding(.trailing, -5)
        .accessibilityLabel("More")
    }

    private func accountLabel(for scope: String) -> String? {
        model.accounts.first { model.inboxID(of: $0) == scope }?.label
    }

    // MARK: List

    private var list: some View {
        List(selection: $open) {
            if model.isDraftsScope && !model.showingSearch {
                ForEach(model.draftsForCurrentScope()) { DraftRowView(model: model, draft: $0) }
                    .plainRow()
            }
            let items = InboxItem.items(model.viewData?.rows ?? [], now: .now)
            let count = items.count
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                switch item.kind {
                case let .title(text):
                    GroupTitle(text).padding(.top, 16).padding(.bottom, 4)
                        .plainRow(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                case let .thread(thread, date):
                    MailRow(model: model, thread: thread, date: date, account: accountName(of: thread),
                            selecting: selecting, selected: selection.contains(thread.key), open: wide && open == thread.key,
                            leave: { leave($0, [thread.key]) }) { toggle(thread.key) }
                        .plainRow()
                        .onAppear { if index > count - 12 { loadMore() } }
                }
            }
            if model.viewData?.next != nil, model.errorMessage.isEmpty, model.searchFailure == nil {
                ProgressView().frame(maxWidth: .infinity, minHeight: 60)
                    .plainRow()
                    .onAppear { loadMore() }
                    .accessibilityLabel("Loading more messages")
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .environment(\.defaultMinListRowHeight, 1)
        .contentMargins(.top, 4, for: .scrollContent)
        // A new list starts at the top. On an iPad that would take the cursor out of the search field above it.
        .id("\(model.scope)|\(model.tab ?? "")|\(model.unreadOnly)|\(model.showingSearch && !ownSearch)")
        .refreshable { await model.refresh(force: true) }
        .scrollDismissesKeyboard(.immediately)
        .scrollEdgeEffectStyle(searching ? .hard : .soft, for: .bottom)
    }

    // Only a list that mixes accounts needs to say which one received a message.
    private func accountName(of thread: ThreadRow) -> String? {
        let mixed = model.scope == "@inboxes" && !model.showingSearch ? model.inboxAccounts : model.accounts
        guard mixed.count > 1, accountLabel(for: model.scope) == nil else { return nil }
        return model.accounts.first { $0.info?.id == thread.key.account }.map(model.shortName)
    }

    private func loadMore() {
        guard model.viewData?.next != nil, !model.listIsLoading else { return }
        Task { await model.loadMore() }
    }

    // MARK: Empty, loading and failed

    @ViewBuilder private var placeholder: some View {
        let hasRows = model.viewData?.rows?.isEmpty == false
        if model.showingSearch, !hasRows {
            SearchPlaceholder(model: model)
        } else if model.isDraftsScope {
            if model.draftsForCurrentScope().isEmpty, !model.isLoading {
                EmptyNest(title: "No drafts", detail: "A message you start and close is saved here.")
            }
        } else if !hasRows {
            if model.viewData?.rows == nil {
                if let error = model.errorMessage.nonEmpty {
                    EmptyNest(title: "Couldn’t load your mail", detail: error) {
                        Button(model.isRefreshing ? "Trying…" : "Try again") { Task { await model.refresh(force: true) } }
                            .buttonStyle(QuietButtonStyle()).disabled(model.isRefreshing)
                    }
                } else {
                    ProgressView().tint(.ink3)
                }
            } else if model.directory != nil, model.accounts.isEmpty {
                EmptyNest(title: "Add your first account", detail: "Mail from every account arrives in one inbox.") {
                    Button("Add account") { sheet = .addAccount }.buttonStyle(SolidButtonStyle())
                }
            } else if model.errorMessage.isEmpty {
                emptyMailbox
            }
        }
    }

    @ViewBuilder private var emptyMailbox: some View {
        let name = tab == "all" ? nil : tabs.first { $0.id == tab }?.name
        if model.scope == "@inboxes", model.inboxAccounts.isEmpty {
            EmptyNest(title: "Every account is off", detail: "Turn one on in Settings to see its mail here.") {
                Button("Open Settings") { sheet = .settings }.buttonStyle(QuietButtonStyle())
            }
        } else if model.unreadOnly {
            EmptyNest(title: name.map { "Nothing unread in \($0)" } ?? "No unread mail") {
                Button("Show everything") { Task { await model.toggleUnreadOnly() } }.buttonStyle(QuietButtonStyle())
            }
        } else if model.scope == "@starred" {
            EmptyNest(title: "No starred mail", detail: "Star a message to keep it here.")
        } else if let name {
            EmptyNest(title: "Nothing in \(name)", detail: "Mail that isn’t sorted yet is in All Mail.") {
                Button("Show All Mail") { Task { await model.selectTab("all") } }.buttonStyle(QuietButtonStyle())
            }
        } else {
            EmptyNest(title: "No mail yet", detail: "New messages appear here as they arrive.")
        }
    }

    // MARK: Bottom bar

    @ToolbarContentBuilder private var bottomBar: some ToolbarContent {
        if selecting {
            ToolbarItemGroup(placement: .bottomBar) {
                let anyUnread = selection.contains { model.row($0)?.facts?.unread == true }
                act("Archive", "archivebox", .archive)
                Spacer()
                act("Move to Trash", "trash", .trash)
                Spacer()
                act(anyUnread ? "Mark as read" : "Mark as unread", anyUnread ? "envelope.open" : "envelope.badge", .read(anyUnread))
                Spacer()
                act("Star", "star", .star(true))
            }
        } else {
            if ownSearch {
                ToolbarSpacer(.flexible, placement: .bottomBar)
            } else {
                DefaultToolbarItem(kind: .search, placement: .bottomBar)
                ToolbarSpacer(.fixed, placement: .bottomBar)
            }
            ToolbarItem(placement: .bottomBar) {
                composeButton.buttonStyle(.glassProminent).tint(.ink).foregroundStyle(.black)
            }
        }
    }

    private func act(_ title: String, _ symbol: String, _ action: MessageAction) -> some View {
        Button(title, systemImage: symbol) {
            leave(action, model.threads.map(\.key).filter(selection.contains))
            stopSelecting()
        }
        .tint(.ink)
        .disabled(selection.isEmpty)
    }

    private func leave(_ action: MessageAction, _ keys: [MailKey]) {
        withAnimation(.snappy(duration: 0.25)) { model.applyWithUndo(action, to: keys) }
        // A message that left the list does not stay open next to it.
        if let key = open, keys.contains(key) {
            switch action {
            case .archive, .trash: open = nil
            default: break
            }
        }
    }

    private func toggle(_ key: MailKey) {
        withAnimation(.snappy(duration: 0.18)) {
            selecting = true
            if selection.remove(key) == nil { selection.insert(key) }
        }
    }

    private func stopSelecting() {
        guard selecting || !selection.isEmpty else { return }
        withAnimation(.snappy(duration: 0.18)) {
            selecting = false
            selection = []
        }
    }

    // MARK: New since the last look

    private var seen: [String: Int] { (try? JSONDecoder().decode([String: Int].self, from: seenUnread)) ?? [:] }

    /// A dot means mail arrived since this filter was last open, not that something is unread.
    private var freshTabs: Set<String> {
        guard model.scope == "@inboxes" else { return [] }
        let seen = seen
        return Set(tabs.filter { $0.id != "all" && $0.id != tab && ($0.unread ?? 0) > (seen[$0.id] ?? .max) }.map(\.id))
    }

    private func markSeen() {
        guard model.scope == "@inboxes", tabs.contains(where: { $0.unread != nil }) else { return }
        let old = seen
        var next = old
        for item in tabs {
            guard let unread = item.unread else { continue }
            next[item.id] = item.id == tab ? unread : min(old[item.id] ?? unread, unread)
        }
        if next != old, let data = try? JSONEncoder().encode(next) { seenUnread = data }
    }
}

private extension View {
    func plainRow(_ insets: EdgeInsets = EdgeInsets()) -> some View {
        listRowInsets(insets).listRowSeparator(.hidden).listRowBackground(Color.clear)
    }
}

/// Mail grouped by age.
struct InboxItem: Identifiable {
    enum Kind { case title(String), thread(ThreadRow, String) }
    let id: String
    let kind: Kind

    static func items(_ rows: [ViewRow], now: Date) -> [InboxItem] {
        var items: [InboxItem] = [], last: InboxSection = .today
        for case let .thread(thread) in rows {
            guard let time = thread.facts?.date, time > 0 else {
                items.append(InboxItem(id: thread.id, kind: .thread(thread, "")))
                continue
            }
            let date = Date(timeIntervalSince1970: time / 1000)
            let section = InboxSection(date, now: now)
            if section != last, let title = section.title(now: now) {
                items.append(InboxItem(id: "title:\(title)", kind: .title(title)))
            }
            last = section
            items.append(InboxItem(id: thread.id, kind: .thread(thread, section.rowDate(date))))
        }
        return items
    }
}

/// Five fixed labels. None of them resizes, so choosing one cannot move the others.
struct CategoryTabs: View {
    let tabs: [ViewTab]
    let selected: String
    let fresh: Set<String>
    let choose: (String) -> Void
    @Namespace private var line

    var body: some View {
        ViewThatFits(in: .horizontal) {
            row(.pigeon(.subheadline, weight: .medium), gap: 13)
            row(.pigeon(.footnote, weight: .medium), gap: 7)
            ScrollView(.horizontal, showsIndicators: false) {
                row(.pigeon(.footnote, weight: .medium), gap: 18).padding(.trailing, 16)
            }
        }
    }

    private func row(_ font: Font, gap: CGFloat) -> some View {
        HStack(spacing: 0) {
            ForEach(tabs) { tab in
                let isSelected = tab.id == selected
                Button { choose(tab.id) } label: {
                    Text(tab.name).font(font).foregroundStyle(isSelected ? Color.ink : .ink3)
                        .fixedSize()
                        .overlay(alignment: .topTrailing) {
                            if fresh.contains(tab.id) {
                                // It belongs to the label it follows, also where the next one is close.
                                Circle().fill(.ink).frame(width: 5, height: 5).offset(x: min(7, gap - 2), y: 1)
                            }
                        }
                        .frame(height: 40)
                        .overlay(alignment: .bottom) {
                            if isSelected {
                                Capsule().fill(.ink).frame(height: 2).matchedGeometryEffect(id: "line", in: line)
                            }
                        }
                        .contentShape(Rectangle().inset(by: -6))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(label(tab))
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                if tab.id != tabs.last?.id { Spacer(minLength: gap) }
            }
        }
        .animation(.snappy(duration: 0.2), value: selected)
    }

    private func label(_ tab: ViewTab) -> String {
        let count = tab.unread.map { $0 > 0 ? ", \($0) unread" : "" } ?? ""
        return tab.name + count + (fresh.contains(tab.id) ? ", new mail" : "")
    }
}

private struct SearchPlaceholder: View {
    let model: MailModel

    var body: some View {
        switch model.searchFailure {
        case .tooLong:
            EmptyNest(title: "Search is too long", detail: "Try a name or a short phrase.")
        case .request:
            EmptyNest(title: "Couldn’t search", detail: "Check your connection and try again.") {
                Button("Try again") { model.search() }.buttonStyle(QuietButtonStyle())
            }
        case nil:
            if model.listIsLoading {
                ProgressView().tint(.ink3)
            } else {
                EmptyNest(title: "No matches for “\(model.searchText.trimmingCharacters(in: .whitespaces))”",
                          detail: "Search covers the sender, subject and first lines of synced mail.")
            }
        }
    }
}
