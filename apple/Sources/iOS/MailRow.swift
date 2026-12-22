import SwiftUI

/// Three lines: who, what, and the first words. Brightness carries read and unread.
struct MailRow: View {
    let model: MailModel
    let thread: ThreadRow
    let date: String
    let account: String?
    let selecting: Bool
    let selected: Bool
    let toggle: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    private var unread: Bool { thread.facts?.unread == true }
    private var starred: Bool { thread.facts?.starred == true }
    private var large: Bool { typeSize.isAccessibilitySize }
    private var code: String? { selecting ? nil : thread.freshCode(now: .now) }

    var body: some View {
        Group {
            if selecting {
                Button(action: toggle) { content }.buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? .isSelected : [])
            } else {
                NavigationLink(value: thread.key) { content }
                    .navigationLinkIndicatorVisibility(.hidden)
            }
        }
        .listRowBackground(selected ? Color.raised : .clear)
        .swipeActions(edge: .leading) {
            readButton.labelStyle(.iconOnly).tint(Color(white: 0.4))
            starButton.labelStyle(.iconOnly).tint(Color(white: 0.26))
        }
        .swipeActions(edge: .trailing) {
            archiveButton.labelStyle(.iconOnly).tint(Color(white: 0.4))
            trashButton.labelStyle(.iconOnly).tint(Color(white: 0.26))
        }
        .contextMenu {
            if let code = thread.code {
                Button { copy(code) } label: {
                    Text("Copy code")
                    Text(MailText.spaced(code: code))
                    Image(systemName: "doc.on.doc")
                }
                Divider()
            }
            readButton
            starButton
            CategoryMenu(current: thread.facts?.category) { category in
                withAnimation(.snappy(duration: 0.25)) { model.applyWithUndo(.file(category), to: [thread.key]) }
            }
            Button("Select", systemImage: "checkmark.circle", action: toggle)
            Divider()
            archiveButton
            trashButton
        }
    }

    private var content: some View {
        HStack(alignment: .top, spacing: 12) {
            Button(action: toggle) {
                Avatar(model: model, path: thread.facts?.senderIcon, address: thread.facts?.senderAddress, name: thread.sender)
                    .opacity(selecting && !selected ? 0.45 : 1)
                    .overlay {
                        if selected {
                            Circle().fill(.ink)
                            Image(systemName: "checkmark").font(.system(size: 16, weight: .bold)).foregroundStyle(.black)
                        }
                    }
            }
            .buttonStyle(.plain)
            .padding(.top, 2)
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(thread.sender).font(.pigeon(.body, weight: unread ? .semibold : .regular))
                        .foregroundStyle(unread ? Color.ink : .ink2)
                        .lineLimit(large ? 2 : 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if !large { trailing }
                }
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(thread.title).font(.pigeon(.callout, weight: unread ? .medium : .regular))
                            .foregroundStyle(unread ? Color.ink : .ink2)
                            .lineLimit(large ? 3 : 1)
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            // The code button already says what the preview would. The account tells two logins apart.
                            Text(code == nil ? preview : account ?? preview).font(.pigeon(.subheadline)).foregroundStyle(.ink3)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if let account, code == nil, !large {
                                Text(account).font(.pigeon(.caption)).foregroundStyle(.ink3)
                                    .lineLimit(1).truncationMode(.middle)
                                    .frame(maxWidth: 112, alignment: .trailing)
                                    .fixedSize()
                            }
                        }
                    }
                    if let code, !large { CodePill(code: code, onCopy: read) }
                }
                if large {
                    trailing
                    if let code { CodePill(code: code, onCopy: read).padding(.top, 6) }
                }
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, 16)
        .padding(.vertical, 10)
        .overlay(alignment: .topLeading) {
            if unread, !selecting {
                Circle().fill(.ink).frame(width: 7, height: 7).offset(x: 5, y: 28)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
        .accessibilityActions { if let code = thread.code { Button("Copy code") { copy(code) } } }
    }

    private var trailing: some View {
        HStack(spacing: 6) {
            if starred { Image(systemName: "star.fill").foregroundStyle(.ink2) }
            if thread.facts?.attachment == true { Image(systemName: "paperclip") }
            Text(date).monospacedDigit()
        }
        .font(.pigeon(.caption))
        .imageScale(.small)
        .foregroundStyle(.ink3)
        .fixedSize()
    }

    private var preview: String { MailText.preview(thread.facts?.preview ?? "", subject: thread.facts?.subject ?? "") }

    private var spoken: String {
        [unread ? "Unread" : nil, thread.sender, thread.title, preview.nonEmpty, date.nonEmpty,
         starred ? "Starred" : nil, thread.facts?.attachment == true ? "Has attachment" : nil,
         account.map { "Sent to \($0)" }].compactMap { $0 }.joined(separator: ", ")
    }

    private func copy(_ code: String) {
        UIPasteboard.general.string = code
        model.show("Code copied")
        read()
    }

    /// Whoever took the code is done with the message.
    private func read() {
        if unread { Task { await model.applyAction(.read(true), to: thread.key) } }
    }

    private var readButton: some View {
        Button(unread ? "Mark as read" : "Mark as unread", systemImage: unread ? "envelope.open" : "envelope.badge") {
            Task { await model.applyAction(.read(unread), to: thread.key) }
        }
    }

    private var starButton: some View {
        Button(starred ? "Remove star" : "Star", systemImage: starred ? "star.slash" : "star") {
            Task { await model.toggleStar(thread.key, currentValue: starred) }
        }
    }

    private var archiveButton: some View {
        Button("Archive", systemImage: "archivebox") { leave(.archive) }
    }

    private var trashButton: some View {
        Button("Move to Trash", systemImage: "trash") { leave(.trash) }
    }

    private func leave(_ action: MessageAction) {
        withAnimation(.snappy(duration: 0.25)) { model.applyWithUndo(action, to: [thread.key]) }
    }
}

/// Where mail belongs is the owner’s call. The sorter learns from every move.
struct CategoryMenu: View {
    let current: String?
    let move: (String) -> Void

    var body: some View {
        Menu {
            Picker("Category", selection: Binding(get: { current ?? "" }, set: { if $0 != current { move($0) } })) {
                ForEach(MailCategory.all, id: \.self) { Text($0).tag($0) }
            }
        } label: {
            Text("Change category")
            if let current { Text(current) }
            Image(systemName: "tag")
        }
    }
}

struct DraftRowView: View {
    let model: MailModel
    let draft: DraftRow

    var body: some View {
        Button { Task { await model.openDraft(draft) } } label: {
            HStack(alignment: .top, spacing: 12) {
                Circle().fill(.control).frame(width: 40, height: 40)
                    .overlay { Image(systemName: "pencil").font(.system(size: 15, weight: .medium)).foregroundStyle(.ink2) }
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(draft.to?.joined(separator: ", ").nonEmpty ?? "No recipients")
                            .font(.pigeon(.body)).foregroundStyle(draft.to?.isEmpty == false ? Color.ink : .ink3)
                            .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                        if let time = draft.date, time > 0 {
                            let date = Date(timeIntervalSince1970: time / 1000)
                            Text(InboxSection(date, now: .now).rowDate(date)).font(.pigeon(.caption)).foregroundStyle(.ink3)
                        }
                    }
                    Text(draft.title).font(.pigeon(.callout)).foregroundStyle(.ink2).lineLimit(1)
                    if let preview = draft.preview?.nonEmpty {
                        Text(MailText.preview(preview)).font(.pigeon(.subheadline)).foregroundStyle(.ink3).lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .swipeActions(edge: .trailing) {
            Button("Discard draft", systemImage: "trash") { Task { await model.discardDraft(draft) } }
                .labelStyle(.iconOnly).tint(Color(white: 0.26))
        }
    }
}
