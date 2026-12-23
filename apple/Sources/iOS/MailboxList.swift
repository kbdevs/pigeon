import SwiftUI

/// Every place mail can be. A group is an inbox of its own, and its accounts sit under it.
struct MailboxList: View {
    let model: MailModel
    @Binding var sheet: HomeSheet?
    let choose: (String) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 2) {
                row("Inbox", "tray.full", "@inboxes", model.inboxUnread)
                row("Starred", "star", "@starred", model.directory?.starred?.unread)
                row("Drafts", "pencil", "@drafts", model.draftRows.count)
                Button { sheet = .tracked } label: { line("Tracked", "eye", nil) }.buttonStyle(RowButtonStyle())
                ForEach(MailboxGroup.allCases, id: \.self) { group in
                    let members = model.accounts(in: group)
                    if !members.isEmpty {
                        row(group.rawValue, symbol(group), group.scope, members.reduce(0) { $0 + model.unread(in: $1) })
                            .padding(.top, 14)
                        ForEach(members) { account($0) }
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 24)
        }
        .safeAreaBar(edge: .top, spacing: 0) {
            HStack(spacing: 10) {
                Image("PigeonMark").resizable().frame(width: 32, height: 32).clipShape(Circle())
                    .accessibilityHidden(true)
                Text("Pigeon").font(.pigeon(.title3, weight: .semibold)).foregroundStyle(.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                Button { sheet = .settings } label: {
                    Image(systemName: "gearshape").font(.system(size: 17, weight: .medium)).foregroundStyle(.ink2)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Settings")
            }
            .padding(.leading, 22).padding(.trailing, 12).padding(.top, 14).padding(.bottom, 6)
        }
        .toolbarVisibility(.hidden, for: .navigationBar)
    }

    private func row(_ name: String, _ icon: String, _ id: String, _ count: Int?) -> some View {
        Button { choose(id) } label: { line(name, icon, count) }
            .buttonStyle(RowButtonStyle(selected: model.scope == id))
            .accessibilityAddTraits(model.scope == id ? .isSelected : [])
    }

    private func line(_ name: String, _ icon: String, _ count: Int?) -> some View {
        HStack(spacing: 14) {
            Image(systemName: icon).font(.system(size: 17, weight: .regular)).foregroundStyle(.ink2).frame(width: 26)
            Text(name).font(.pigeon(.body, weight: .medium)).foregroundStyle(.ink).lineLimit(1)
            Spacer(minLength: 8)
            number(count)
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 46)
    }

    @ViewBuilder private func account(_ account: AccountEntry) -> some View {
        let id = model.inboxID(of: account) ?? ""
        Button { choose(id) } label: {
            HStack(spacing: 14) {
                Color.clear.frame(width: 26, height: 1)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: account.address.nonEmpty ?? account.title)
                        .font(.pigeon(.callout)).foregroundStyle(model.scope == id ? Color.ink : .ink2)
                        .lineLimit(1).minimumScaleFactor(0.82)
                    if let trouble = account.trouble?.nonEmpty {
                        Label(trouble, systemImage: "exclamationmark.circle").font(.pigeon(.caption)).foregroundStyle(.ink3)
                    }
                    if !model.inInbox(account) {
                        Text("Not in Inbox").font(.pigeon(.caption)).foregroundStyle(.ink3)
                    }
                }
                Spacer(minLength: 8)
                number(model.unread(in: account))
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
        }
        .buttonStyle(RowButtonStyle(selected: model.scope == id))
        .accessibilityAddTraits(model.scope == id ? .isSelected : [])
        .contextMenu {
            Picker("Group", selection: Binding(get: { model.group(for: account) }, set: { model.setGroup($0, for: account) })) {
                ForEach(MailboxGroup.allCases, id: \.self) { Text($0.rawValue).tag($0) }
            }
            if model.accounts.count > 1 {
                Toggle("Show in Inbox", systemImage: "tray", isOn: Binding(get: { model.inInbox(account) }, set: { shown in
                    Task { if await !model.setInInbox(shown, for: account) { model.show("Couldn’t change Inbox. Check your connection and try again.") } }
                }))
            }
            if account.trouble != nil {
                Button("Check again", systemImage: "arrow.clockwise") { Task { await model.refresh(force: true) } }
            }
            if account.needsSignIn == true, account.passwordProvider != nil {
                Button("New app password", systemImage: "key") { sheet = .newPassword(account) }
            }
        }
    }

    @ViewBuilder private func number(_ count: Int?) -> some View {
        if let count, count > 0 {
            Text(count.formatted()).font(.pigeon(.subheadline)).monospacedDigit().foregroundStyle(.ink3).fixedSize()
        }
    }

    private func symbol(_ group: MailboxGroup) -> String {
        switch group {
        case .personal: "house"
        case .work: "briefcase"
        case .school: "graduationcap"
        }
    }
}
