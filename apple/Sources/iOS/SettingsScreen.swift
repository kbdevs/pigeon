import SwiftUI
#if DEBUG || PIGEON_TESTFLIGHT
import Debuggah
#endif

struct SettingsScreen: View {
    let model: MailModel
    @Environment(\.dismiss) private var dismiss
    @AppStorage("loadMailImages") private var loadImages = true
    @State private var addingAccount = false
    @State private var renewing: AccountEntry?
    @State private var unsaved: String?

    var body: some View {
        NavigationStack {
            Page {
                let several = model.accounts.count > 1
                Block("Accounts", trailing: several ? "In Inbox" : nil, note: several
                      ? "Turn an account off to keep its mail out of Inbox. You’ll still find it in its group and in search." : nil) {
                    ForEach(model.accounts) {
                        AccountRow(model: model, account: $0, inInbox: several ? inInbox($0) : nil, unsaved: unsaved == $0.id) { renewing = $0 }
                    }
                    Button { addingAccount = true } label: { Item("Add account", symbol: "plus") }.buttonStyle(.plain)
                }
                if !model.accounts.isEmpty { OwnerName(model: model) }
                Block("Reading", note: "Senders can see when you open a message with images.") {
                    Toggle(isOn: $loadImages) { Text("Load images").font(.pigeon(.callout)).foregroundStyle(.ink) }
                        .toggleStyle(PigeonToggleStyle())
                        .frame(minHeight: 52)
                }
                Block("Filters") {
                    NavigationLink { SortingRulesScreen(model: model) } label: { Item("Sorting rules", symbol: "chevron.right") }
                        .buttonStyle(.plain)
                    NavigationLink { SortingScreen(model: model) } label: { Item("Sort earlier mail", symbol: "chevron.right") }
                        .buttonStyle(.plain)
                }
                #if DEBUG || PIGEON_TESTFLIGHT
                Block("Testing", note: "Recordings can include visible mail and your voice. They stay on this iPhone unless you share them.") {
                    Button {
                        installTestRecorder()
                        if !Debuggah.present() { model.show("Close other panels, then open Debuggah again.") }
                    } label: { Item("Open Debuggah", symbol: "record.circle") }
                    .buttonStyle(.plain)
                }
                #endif
                Block {
                    Button { Task { await model.signOut(); dismiss() } } label: { Item("Sign out") }.buttonStyle(.plain)
                }
                Text(version).font(.pigeon(.caption)).foregroundStyle(.ink3)
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }.labelStyle(.iconOnly)
                }
            }
            .navigationDestination(isPresented: $addingAccount) { AddAccountScreen(model: model) }
            .navigationDestination(item: $renewing) { AddAccountScreen(model: model, renewing: $0) }
            // Removing an account offers Undo right here.
            .overlay(alignment: .bottom) { NoticeBar(model: model).padding(.bottom, 12) }
        }
    }

    private func inInbox(_ account: AccountEntry) -> Binding<Bool> {
        Binding(get: { model.inInbox(account) }, set: { shown in
            unsaved = nil
            Task { if await !model.setInInbox(shown, for: account) { unsaved = account.id } }
        })
    }

    private var version: String {
        let info = Bundle.main.infoDictionary
        return "Pigeon \(info?["CFBundleShortVersionString"] as? String ?? "") (\(info?["CFBundleVersion"] as? String ?? ""))"
    }
}

/// What people read next to the address on everything the owner sends. It saves itself.
private struct OwnerName: View {
    let model: MailModel
    @State private var name = ""
    @State private var problem = ""
    @FocusState private var typing: Bool

    var body: some View {
        Block("Your name", note: problem.nonEmpty ?? "People see it next to your address. Leave it empty to show only the address.") {
            TextField("Your name", text: $name, prompt: Text("Not set").foregroundStyle(.ink3))
                .font(.pigeon(.callout)).foregroundStyle(.ink).tint(.blue)
                .textContentType(.name).textInputAutocapitalization(.words).autocorrectionDisabled()
                .submitLabel(.done)
                .focused($typing)
                .frame(minHeight: 52)
        }
        .onChange(of: model.ownerName, initial: true) { if !typing { name = model.ownerName } }
        .onChange(of: typing) { if !typing { save() } }
        .onDisappear { save() }
    }

    private func save() {
        let name = name
        Task {
            do {
                try await model.setOwnerName(name)
                problem = ""
            } catch { problem = "Couldn’t save your name. \(error.localizedDescription)" }
        }
    }
}

/// Which group an account belongs to, whether its mail reaches the Inbox, and everything else about it.
private struct AccountRow: View {
    let model: MailModel
    let account: AccountEntry
    let inInbox: Binding<Bool>?
    let unsaved: Bool
    let renew: (AccountEntry) -> Void

    var body: some View {
        let name = account.address.nonEmpty ?? account.title
        VStack(alignment: .leading, spacing: 0) {
            options(name)
            if let trouble = account.trouble?.nonEmpty {
                Label(trouble, systemImage: "exclamationmark.circle").font(.pigeon(.footnote)).foregroundStyle(.ink2)
                    .padding(.bottom, account.needsSignIn == true ? 4 : 14)
                if account.needsSignIn == true, account.passwordProvider != nil {
                    Button("New app password") { renew(account) }.buttonStyle(QuietButtonStyle()).padding(.bottom, 8)
                }
            }
        }
    }

    private func options(_ name: String) -> some View {
        HStack(spacing: 16) {
            Menu {
                Picker("Group", selection: Binding(get: { model.group(for: account) }, set: { model.setGroup($0, for: account) })) {
                    ForEach(MailboxGroup.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
                Section {
                    if account.passwordProvider != nil { Button("New app password", systemImage: "key") { renew(account) } }
                    Button("Remove account", systemImage: "trash") { model.removeWithUndo(account) }
                }
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: name).font(.pigeon(.callout)).foregroundStyle(.ink)
                        .lineLimit(1).truncationMode(.middle)
                    HStack(spacing: 5) {
                        Text(model.group(for: account).rawValue).font(.pigeon(.footnote))
                        Image(systemName: "chevron.up.chevron.down").font(.system(size: 9, weight: .semibold))
                    }
                    .foregroundStyle(.ink3)
                    if unsaved { Text("Couldn’t save that. Try again.").font(.pigeon(.footnote)).foregroundStyle(.ink2) }
                }
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Options for \(name)")
            .accessibilityValue(model.group(for: account).rawValue)
            if let inInbox {
                Toggle("Show \(name) in Inbox", isOn: inInbox).toggleStyle(PigeonToggleStyle(bare: true))
            }
        }
    }
}

/// A plain scrolling page. Titles and space do the grouping, so nothing needs a card.
struct Page<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 30) { content }
                .frame(maxWidth: 640, alignment: .leading)
                .padding(.horizontal, 20).padding(.top, 14).padding(.bottom, 40)
                .frame(maxWidth: .infinity)
        }
        .background(.page)
    }
}

struct Block<Content: View>: View {
    var title: String?
    /// Names the column of switches at the right edge.
    var trailing: String?
    var note: String?
    @ViewBuilder let content: Content

    init(_ title: String? = nil, trailing: String? = nil, note: String? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.trailing = trailing
        self.note = note
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let title {
                HStack {
                    GroupTitle(title)
                    Spacer(minLength: 12)
                    if let trailing { GroupTitle(trailing).accessibilityHidden(true) }
                }
                .padding(.bottom, 6)
            }
            Rectangle().fill(.line).frame(height: 1)
            Group(subviews: content) { rows in
                ForEach(rows) { row in
                    row
                    Rectangle().fill(.line).frame(height: 1)
                }
            }
            if let note {
                Text(note).font(.pigeon(.footnote)).foregroundStyle(.ink3).lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 10)
            }
        }
    }
}

struct Item: View {
    let title: String
    var symbol: String?
    var value: String?

    init(_ title: String, symbol: String? = nil, value: String? = nil) {
        self.title = title
        self.symbol = symbol
        self.value = value
    }

    var body: some View {
        HStack(spacing: 12) {
            Text(title).font(.pigeon(.callout)).foregroundStyle(.ink)
            Spacer(minLength: 0)
            if let value { Text(value).font(.pigeon(.callout)).monospacedDigit().foregroundStyle(.ink2) }
            if let symbol { Image(systemName: symbol).font(.system(size: 14, weight: .medium)).foregroundStyle(.ink3) }
        }
        .frame(minHeight: 48)
        .contentShape(Rectangle())
    }
}

/// Sorting costs money, so the count and the price come before the button that starts it.
struct SortingScreen: View {
    let model: MailModel
    @State private var since = Calendar.current.date(byAdding: .day, value: -29, to: .now) ?? .now
    @State private var status: CategoryHistoryStatus?
    @State private var working = false
    @State private var problem = ""

    private var running: Bool { status?.state == .running }

    var body: some View {
        Page {
            if let status, status.state != .estimated { progress(status) }
            if !running {
                Block(note: "Pigeon counts mail that has no filter yet, in every account. Counting is free.") {
                    DatePicker(selection: $since, in: ...Date.now, displayedComponents: .date) {
                        Text("Mail since").font(.pigeon(.callout)).foregroundStyle(.ink)
                    }
                    .frame(minHeight: 52)
                    .disabled(working)
                }
                if let status, status.state == .estimated { estimate(status) }
                if status?.state != .estimated {
                    Button { Task { await run { try await model.categoryHistory(action: "estimate", since: CategoryHistoryStatus.day(since)) } } } label: {
                        HStack(spacing: 10) {
                            if working { ProgressView().tint(.black) }
                            Text(working ? "Counting…" : "Count messages")
                        }
                    }
                    .buttonStyle(SolidButtonStyle(wide: true))
                    .disabled(working)
                }
            }
            if let problem = problem.nonEmpty {
                Text(problem).font(.pigeon(.subheadline)).foregroundStyle(.ink2)
            }
            Text("Sorting sends the sender’s domain, a filtered subject and a short preview to OpenRouter, which keeps nothing.")
                .font(.pigeon(.footnote)).foregroundStyle(.ink3).lineSpacing(3)
        }
        .navigationTitle("Sort earlier mail")
        .navigationBarTitleDisplayMode(.inline)
        .task { await poll() }
        .task(id: running) {
            while running, !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                await poll()
            }
        }
        .onChange(of: since) { if !running && status?.since != CategoryHistoryStatus.day(since) { status = nil } }
    }

    private func progress(_ status: CategoryHistoryStatus) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(running ? "\(status.done.formatted()) of \(status.total.formatted()) sorted"
                 : status.state == .completed ? "\(status.done.formatted()) messages sorted" : "Stopped after \(status.done.formatted()) messages")
                .font(.pigeon(.title3, weight: .semibold)).monospacedDigit().foregroundStyle(.ink)
                .contentTransition(.numericText())
            if running {
                GeometryReader { space in
                    Capsule().fill(.control).overlay(alignment: .leading) {
                        Capsule().fill(.ink).frame(width: max(6, space.size.width * Double(status.done) / Double(max(status.total, 1))))
                    }
                }
                .frame(height: 6)
                .accessibilityHidden(true)
                Text("Sorting continues while Pigeon is open on any device.").font(.pigeon(.footnote)).foregroundStyle(.ink3)
                Button("Stop sorting") { Task { await run { try await model.categoryHistory(action: "cancel", id: status.id) } } }
                    .buttonStyle(QuietButtonStyle()).disabled(working)
            }
            if status.failed > 0 {
                Text("\(status.failed.formatted()) couldn’t be sorted. Count again to retry them.")
                    .font(.pigeon(.footnote)).foregroundStyle(.ink2)
            }
        }
        .animation(.default, value: status.done)
    }

    private func estimate(_ status: CategoryHistoryStatus) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            Block(note: status.unavailable > 0
                  ? "\(status.unavailable) \(status.unavailable == 1 ? "account" : "accounts") couldn’t be reached, so this count leaves \(status.unavailable == 1 ? "it" : "them") out." : nil) {
                Item("Messages", value: status.total.formatted())
                Item("Estimated cost", value: CategoryHistoryStatus.cost(status.estimatedUSD))
            }
            if status.total > 0 {
                Button("Sort \(status.total.formatted()) \(status.total == 1 ? "message" : "messages")") {
                    Task { await run { try await model.categoryHistory(action: "start", id: status.id) } }
                }
                .buttonStyle(SolidButtonStyle(wide: true)).disabled(working)
            } else {
                Text("Everything since then is already sorted.").font(.pigeon(.subheadline)).foregroundStyle(.ink2)
            }
        }
    }

    private func run(_ request: () async throws -> CategoryHistoryStatus) async {
        working = true
        problem = ""
        defer { working = false }
        do { status = try await request() } catch { problem = error.localizedDescription }
    }

    private func poll() async {
        guard !working else { return }
        let before = status?.state
        do {
            let latest = try await model.categoryHistory(action: "status")
            guard !working, !Task.isCancelled, before == status?.state else { return }
            problem = ""
            guard latest.state != .idle else { status = nil; return }
            if let date = CategoryHistoryStatus.dayFormatter.date(from: latest.since), latest.state == .estimated { since = date }
            status = latest
            if before == .running && latest.state != .running { await model.refresh() }
        } catch { problem = error.localizedDescription }
    }
}
