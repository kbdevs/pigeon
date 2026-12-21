import SwiftUI

extension Notification.Name {
    static let pigeonShowAddAccount = Notification.Name("Pigeon.ShowAddAccount")
}

#if os(macOS)
struct PigeonCommands: Commands {
    @Bindable var model: MailModel
    @Binding var showingPalette: Bool

    var body: some Commands {
        CommandMenu("Mail") {
            Button("Search Commands…") { showingPalette = true }
                .keyboardShortcut("k", modifiers: .command)
                .disabled(model.screen != .mail || model.compose != nil)
            Button("New Message") { Task { await model.startDraft() } }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(!model.canCompose || model.compose != nil)
            Divider()
            Button("Inbox") { Task { await model.selectScope("@inboxes") } }
                .keyboardShortcut("1", modifiers: .command)
            Button("Starred") { Task { await model.selectScope("@starred") } }
                .keyboardShortcut("2", modifiers: .command)
            Button("Drafts") { Task { await model.selectScope("@drafts") } }
                .keyboardShortcut("3", modifiers: .command)
            Button("Refresh") { Task { await model.refresh(force: true) } }
                .keyboardShortcut("r", modifiers: .command)
            Divider()
            Button("Add Account…") {
                NotificationCenter.default.post(name: .pigeonShowAddAccount, object: nil)
            }
            .keyboardShortcut("a", modifiers: [.command, .shift])
            .disabled(model.screen != .mail || model.compose != nil)
        }
    }
}

private struct CommandAction: Identifiable {
    let title: String
    let detail: String
    let symbol: String
    let run: () -> Void
    var id: String { title + detail }
}

struct CommandPalette: View {
    @Bindable var model: MailModel
    @Binding var isPresented: Bool
    @State private var query = ""
    @State private var selection = 0
    @FocusState private var searchFocused: Bool

    private var actions: [CommandAction] {
        var result = [
            CommandAction(title: "New Message", detail: "Compose", symbol: "square.and.pencil") {
                Task { await model.startDraft() }
            },
            CommandAction(title: "Inbox", detail: "Show mailbox", symbol: "tray.full") {
                Task { await model.selectScope("@inboxes") }
            },
            CommandAction(title: "Starred", detail: "Show mailbox", symbol: "star") {
                Task { await model.selectScope("@starred") }
            },
            CommandAction(title: "Drafts", detail: "Show mailbox", symbol: "doc") {
                Task { await model.selectScope("@drafts") }
            },
            CommandAction(title: "Add account", detail: "Connect a mailbox", symbol: "person.badge.plus") {
                NotificationCenter.default.post(name: .pigeonShowAddAccount, object: nil)
            },
            CommandAction(title: "Refresh", detail: "Sync mail", symbol: "arrow.clockwise") {
                Task { await model.refresh(force: true) }
            }
        ]
        if !model.canCompose { result.removeFirst() }
        let boxes = (model.directory?.unified ?? []) + (model.directory?.boxes ?? [])
        for box in boxes where !box.isHidden && !["@inboxes", "@starred", "@drafts"].contains(box.id) {
            let account = model.accounts.first { $0.info?.id == box.account }?.info?.address
            result.append(CommandAction(title: account ?? box.title, detail: account == nil ? "Mailbox" : box.title, symbol: "folder") {
                Task { await model.selectScope(box.id) }
            })
        }
        return result
    }

    private var matches: [CommandAction] {
        guard !query.isEmpty else { return actions }
        return actions.filter { "\($0.title) \($0.detail)".localizedCaseInsensitiveContains(query) }
    }

    var body: some View {
        ZStack(alignment: .top) {
            Color.black.opacity(0.42).ignoresSafeArea()
                .onTapGesture { isPresented = false }
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("Search commands and mailboxes", text: $query)
                        .textFieldStyle(.plain)
                        .focused($searchFocused)
                        .onSubmit(runSelection)
                    Text("ESC").font(.caption2).foregroundStyle(.tertiary)
                }
                .padding(14)
                Divider()
                if matches.isEmpty {
                    Text("No matching commands")
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, minHeight: 68)
                } else {
                    ScrollViewReader { proxy in
                        ScrollView {
                            VStack(spacing: 2) {
                                ForEach(Array(matches.enumerated()), id: \.element.id) { index, action in
                                    Button {
                                        action.run()
                                        isPresented = false
                                    } label: {
                                        HStack(spacing: 11) {
                                            Image(systemName: action.symbol).frame(width: 18)
                                            Text(action.title)
                                            Spacer()
                                            Text(action.detail).font(.caption).foregroundStyle(.secondary)
                                        }
                                        .padding(.horizontal, 12).padding(.vertical, 9)
                                        .contentShape(Rectangle())
                                        .background(index == selection ? Color.white.opacity(0.1) : .clear, in: RoundedRectangle(cornerRadius: 6))
                                    }
                                    .buttonStyle(.plain)
                                    .id(index)
                                    .onHover { if $0 { selection = index } }
                                }
                            }
                            .padding(6)
                        }
                        .onChange(of: selection) { _, index in proxy.scrollTo(index) }
                    }
                    .frame(maxHeight: 340)
                }
            }
            .frame(width: 520)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(.white.opacity(0.12)))
            .shadow(color: .black.opacity(0.3), radius: 24, y: 12)
            .padding(.top, 90)
            .onMoveCommand { direction in
                guard !matches.isEmpty else { return }
                switch direction {
                case .down: selection = min(selection + 1, matches.count - 1)
                case .up: selection = max(selection - 1, 0)
                default: break
                }
            }
            .onKeyPress(.escape) { isPresented = false; return .handled }
            .onChange(of: query) { _, _ in selection = 0 }
        }
        .onAppear { searchFocused = true }
    }

    private func runSelection() {
        guard matches.indices.contains(selection) else { return }
        matches[selection].run()
        isPresented = false
    }
}
#endif
