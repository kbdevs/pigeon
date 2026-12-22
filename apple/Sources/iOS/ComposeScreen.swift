import SwiftUI
import UIKit

enum ComposeField: Hashable { case to, cc, bcc, subject, body }

/// A page to write on. The addresses take three lines and the message gets the rest.
struct ComposeScreen: View {
    @Bindable var model: MailModel
    @Bindable var compose: ComposeDraft
    @Environment(\.scenePhase) private var scenePhase
    @FocusState private var focus: ComposeField?
    @State private var showCopies: Bool
    @State private var showQuote = false
    @State private var confirmExit = false

    init(model: MailModel, compose: ComposeDraft) {
        self.model = model
        self.compose = compose
        _showCopies = State(initialValue: !compose.fields.cc.isEmpty || !compose.fields.bcc.isEmpty)
    }

    private var title: String {
        switch compose.data.mode {
        case "Reply": "Reply"
        case "ReplyAll": "Reply all"
        case "Forward": "Forward"
        default: "New message"
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if let error = compose.error.nonEmpty { problem(error) }
                    HStack(alignment: .top, spacing: 8) {
                        RecipientField(label: "To", text: $compose.fields.to, field: .to, next: .subject,
                                       model: model, focus: $focus)
                        if !showCopies {
                            Button("Cc") {
                                showCopies = true
                                focus = .cc
                            }
                            .font(.pigeon(.callout)).foregroundStyle(.ink3)
                            .frame(minWidth: 44, minHeight: 48)
                            .buttonStyle(.plain)
                            .accessibilityLabel("Add Cc or Bcc")
                        }
                    }
                    .padding(.trailing, showCopies ? 0 : -8)
                    rule
                    if showCopies {
                        RecipientField(label: "Cc", text: $compose.fields.cc, field: .cc, next: .bcc,
                                       model: model, focus: $focus)
                        rule
                        RecipientField(label: "Bcc", text: $compose.fields.bcc, field: .bcc, next: .subject,
                                       model: model, focus: $focus)
                        rule
                    }
                    sender
                    rule
                    TextField("Subject", text: $compose.fields.subject, prompt: Text("Subject").foregroundStyle(.ink3))
                        .font(.pigeon(.body, weight: .medium)).foregroundStyle(.ink)
                        .focused($focus, equals: .subject)
                        .submitLabel(.next)
                        .onSubmit { focus = .body }
                        .frame(minHeight: 48)
                    rule
                    message
                    if let files = compose.data.attachments, !files.isEmpty { attachments(files) }
                    if let quote = compose.data.quote?.nonEmpty { quoted(quote) }
                }
                .padding(.horizontal, 20)
                .frame(maxWidth: 720)
                .frame(maxWidth: .infinity)
                .tint(.blue).blueSelection()   // The cursor, and selected text.
            }
            .scrollDismissesKeyboard(.interactively)
            .disabled(compose.action != nil)
            .background(.page)
            .safeAreaInset(edge: .bottom, spacing: 0) { tools.frame(maxWidth: .infinity).background(.page) }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { bar }
            .overlay(alignment: .bottom) { NoticeBar(model: model).padding(.bottom, 60) }
            .confirmationDialog("Changes not saved", isPresented: $confirmExit, titleVisibility: .visible) {
                Button("Try to save again") { Task { await model.finishCompose(compose, action: .close) } }
                if compose.data.attachments?.isEmpty != false {
                    Button("Save as a new message") { Task { await model.finishCompose(compose, action: .copy) } }
                }
                Button("Close without saving") { model.closeWithoutSaving(compose) }.disabled(compose.saving != nil)
                Button("Keep writing", role: .cancel) {}
            } message: {
                Text("If you close now, you lose what you wrote since the last save.")
            }
        }
        .interactiveDismissDisabled(compose.hasChanges || compose.saving != nil || compose.action != nil)
        .task {
            rememberNames()
            for list in [\ComposeDraft.Fields.to, \.cc, \.bcc] {
                compose.fields[keyPath: list] = RecipientDraft.finished(compose.fields[keyPath: list])
            }
            focus = compose.fields.to.isEmpty ? .to : .body
        }
        .task(id: compose.fields) {
            guard compose.hasChanges || compose.saving != nil else { return }
            do { try await Task.sleep(for: .milliseconds(750)) } catch { return }
            await model.saveCompose(compose, automatically: true)
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active, compose.hasChanges || compose.saving != nil else { return }
            Task { await model.saveCompose(compose, automatically: true) }
        }
    }

    private var rule: some View { Rectangle().fill(.line).frame(height: 1) }

    // MARK: Fields

    private struct Sender: Identifiable {
        let address: String
        let group: MailboxGroup
        var id: String { address.lowercased() }
    }

    private var senders: [Sender] {
        let accounts = compose.data.mode == "New"
            ? model.accounts.filter { $0.info?.id != nil && $0.rights?.canSend == true }
            : model.accounts.filter { $0.info?.id == compose.data.account }
        let all = accounts.flatMap { account in
            (account.identities ?? []).filter { $0.verified && !$0.address.isEmpty }
                .map { Sender(address: $0.address, group: model.group(for: account)) }
        }
        let counts = Dictionary(grouping: all, by: \.id).mapValues(\.count)
        return all.filter { counts[$0.id] == 1 }
    }

    @ViewBuilder private var sender: some View {
        let senders = senders
        let row = HStack(spacing: 8) {
            Text("From").foregroundStyle(.ink3)
            Text(compose.fields.from.nonEmpty ?? "Choose an address").foregroundStyle(.ink)
                .lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 0)
            if senders.count > 1 {
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold)).foregroundStyle(.ink3)
            }
        }
        .font(.pigeon(.callout))
        .frame(minHeight: 48)
        .contentShape(Rectangle())
        if senders.count > 1 {
            Menu {
                Picker("From", selection: $compose.fields.from) {
                    ForEach(MailboxGroup.allCases, id: \.self) { group in
                        let members = senders.filter { $0.group == group }
                        if !members.isEmpty {
                            Section(group.rawValue) { ForEach(members) { Text($0.address).tag($0.address) } }
                        }
                    }
                }
            } label: { row }
            .buttonStyle(.plain)
            .accessibilityLabel("From, \(compose.fields.from)")
        } else {
            row
        }
    }

    private var message: some View {
        // Grows with the text, so the whole page scrolls as one.
        TextField("Message", text: $compose.fields.body, prompt: Text("Write something").foregroundStyle(.ink3), axis: .vertical)
            .font(.pigeon(.body)).lineSpacing(6).foregroundStyle(.ink)
            .focused($focus, equals: .body)
            .frame(minHeight: 160, alignment: .topLeading)
            .padding(.vertical, 16)
            .contentShape(Rectangle())
            .onTapGesture { focus = .body }
            .accessibilityLabel("Message body")
    }

    private func quoted(_ quote: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Button { withAnimation(.snappy(duration: 0.2)) { showQuote.toggle() } } label: {
                Image(systemName: "ellipsis").font(.system(size: 15, weight: .bold)).foregroundStyle(.ink2)
                    .frame(width: 42, height: 24)
                    .background(.control, in: Capsule())
                    .frame(minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(showQuote ? "Hide the message below" : "Show the message below")
            if showQuote {
                Text(quote).font(.pigeon(.subheadline)).foregroundStyle(.ink3).lineSpacing(4)
                    .textSelection(.enabled)
            }
        }
        .padding(.bottom, 24)
    }

    private func attachments(_ files: [DraftAttachment]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(files, id: \.id) { file in
                Label(file.name ?? "Attachment", systemImage: "paperclip")
                    .font(.pigeon(.footnote, weight: .medium)).foregroundStyle(.ink2)
            }
        }
        .padding(.bottom, 16)
    }

    private func problem(_ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: "exclamationmark.circle.fill").font(.system(size: 15))
            Text(text).font(.pigeon(.subheadline)).lineSpacing(3)
                .frame(maxWidth: .infinity, alignment: .leading)
            if compose.hasChanges {
                Button("Options") { confirmExit = true }.buttonStyle(.plain)
                    .font(.pigeon(.subheadline, weight: .semibold))
                    .disabled(compose.saving != nil)
            }
        }
        .foregroundStyle(.ink)
        .padding(14)
        .background(.raised, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .padding(.vertical, 8)
    }

    // MARK: Bars

    @ToolbarContentBuilder private var bar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button("Close", systemImage: "xmark") {
                if compose.hasChanges && !compose.error.isEmpty && compose.saving == nil { confirmExit = true } else {
                    Task { await model.finishCompose(compose, action: .close) }
                }
            }
            .labelStyle(.iconOnly)
            .disabled(compose.action != nil)
        }
        ToolbarItem(placement: .confirmationAction) {
            Button { Task { await model.sendWithUndo(compose) } } label: {
                if compose.action == .send { ProgressView().controlSize(.small).tint(.black) } else {
                    Text("Send").font(.pigeon(.callout, weight: .semibold)).foregroundStyle(ready ? Color.black : .ink3)
                }
            }
            .buttonStyle(.glassProminent)
            .tint(ready ? Color.ink : .control)
            .keyboardShortcut(.return, modifiers: .command)
            .disabled(compose.action != nil || !ready)
        }
    }

    private var ready: Bool {
        let all = [compose.fields.to, compose.fields.cc, compose.fields.bcc].flatMap(RecipientList.parse)
        return !RecipientList.parse(compose.fields.to).isEmpty && all.allSatisfy(RecipientDraft.isAddress)
    }

    private var tools: some View {
        HStack(spacing: 12) {
            Button {
                compose.fields.trackOpens.toggle()
                if compose.fields.trackOpens { model.show("The first open will show in Tracked") }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: compose.fields.trackOpens ? "eye.fill" : "eye")
                        .font(.system(size: 14, weight: .medium))
                        .contentTransition(.symbolEffect(.replace))
                    Text(compose.fields.trackOpens ? "Tracking opens" : "Track opens")
                }
            }
            .buttonStyle(QuietButtonStyle(on: compose.fields.trackOpens))
            .sensoryFeedback(.selection, trigger: compose.fields.trackOpens)
            .accessibilityLabel("Track opens")
            .accessibilityValue(compose.fields.trackOpens ? "On" : "Off")
            Spacer(minLength: 0)
            Text(status).font(.pigeon(.caption)).foregroundStyle(.ink3)
                .contentTransition(.opacity)
                .animation(.easeOut(duration: 0.15), value: status)
            Button { Task { await model.discardWithUndo(compose) } } label: {
                Image(systemName: "trash").font(.system(size: 16, weight: .medium)).foregroundStyle(.ink2)
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.trailing, -10)
            .accessibilityLabel("Discard draft")
        }
        .disabled(compose.action != nil)
        .padding(.horizontal, 20)
        .padding(.top, 6).padding(.bottom, 6)
        .frame(maxWidth: 720)
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    }

    private var status: String {
        if compose.saving != nil { return "Saving…" }
        return !compose.isFresh && !compose.hasChanges ? "Saved" : ""
    }

    // A reply starts from people the reader already named.
    private func rememberNames() {
        for message in model.reader?.page?.messages ?? [] {
            for person in [message.header?.from].compactMap({ $0 }) + (message.header?.to ?? []) + (message.header?.cc ?? []) {
                model.remember(person)
            }
        }
    }
}

/// Finished addresses become chips. The rest is a normal text field with suggestions from your own mail.
private struct RecipientField: View {
    let label: String
    @Binding var text: String
    let field: ComposeField
    let next: ComposeField
    let model: MailModel
    var focus: FocusState<ComposeField?>.Binding
    @State private var suggestions: [MailAddress] = []

    // A software keyboard only reports Delete when there is something to delete.
    private static let anchor = "\u{200B}"

    private var draft: RecipientDraft { RecipientDraft(text) }
    private var active: Bool { focus.wrappedValue == field }

    var body: some View {
        let draft = draft
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 10) {
                Text(label).font(.pigeon(.callout)).foregroundStyle(.ink3).frame(minHeight: 48)
                    .accessibilityHidden(true)
                Flow(spacing: 6) {
                    ForEach(Array(draft.done.enumerated()), id: \.offset) { index, address in chip(address, at: index) }
                    TextField("", text: typing)
                        .font(.pigeon(.callout)).foregroundStyle(.ink)
                        .focused(focus, equals: field)
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.next)
                        .onSubmit(submit)
                        .frame(minHeight: 34)
                        .accessibilityLabel(label)
                }
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .contentShape(Rectangle())
            .onTapGesture { focus.wrappedValue = field }
            if active, !suggestions.isEmpty {
                VStack(spacing: 0) {
                    ForEach(suggestions, id: \.self) { person in
                        Button { choose(person) } label: {
                            HStack(spacing: 12) {
                                Avatar(model: model, path: nil, address: person.address, name: person.title, size: 34)
                                VStack(alignment: .leading, spacing: 0) {
                                    Text(person.title).font(.pigeon(.callout, weight: .medium)).foregroundStyle(.ink)
                                    if person.title != person.address {
                                        Text(verbatim: person.address ?? "").font(.pigeon(.footnote)).foregroundStyle(.ink2)
                                    }
                                }
                                .lineLimit(1)
                            }
                            .padding(.vertical, 7)
                        }
                        .buttonStyle(RowButtonStyle())
                    }
                }
                .padding(.bottom, 8)
            }
        }
        .task(id: draft.typing) {
            guard active else { return }
            do { try await Task.sleep(for: .milliseconds(140)) } catch { return }
            let found = await model.people(matching: draft.typing)
            guard !Task.isCancelled else { return }
            suggestions = found.filter { person in !draft.done.contains { $0.caseInsensitiveCompare(person.address ?? "") == .orderedSame } }
        }
        .onChange(of: active) { _, active in
            if !active {
                if RecipientDraft.isAddress(self.draft.typing) { finish(self.draft.typing) }
                suggestions = []
            }
        }
    }

    private var typing: Binding<String> {
        Binding {
            draft.done.isEmpty ? draft.typing : Self.anchor + draft.typing
        } set: { value in
            var draft = draft
            if !draft.done.isEmpty, !value.hasPrefix(Self.anchor) {
                draft.done.removeLast()
                draft.typing = ""
                text = draft.text
                return
            }
            let entered = value.replacingOccurrences(of: Self.anchor, with: "")
            // A space ends an address, but a name can contain one.
            if entered.hasSuffix(" "), RecipientDraft.isAddress(entered.trimmingCharacters(in: .whitespaces)) {
                return finish(entered.trimmingCharacters(in: .whitespaces))
            }
            text = draft.done.map { $0 + ", " }.joined() + entered
        }
    }

    private func chip(_ address: String, at index: Int) -> some View {
        let valid = RecipientDraft.isAddress(address)
        return Menu {
            Button("Copy address", systemImage: "doc.on.doc") { UIPasteboard.general.string = address }
            Button("Remove", systemImage: "xmark") {
                var draft = draft
                draft.done.remove(at: index)
                text = draft.text
            }
        } label: {
            HStack(spacing: 5) {
                if !valid { Image(systemName: "exclamationmark.circle.fill").font(.system(size: 12)) }
                Text(model.names[address.lowercased()] ?? address).lineLimit(1).truncationMode(.middle)
            }
            .font(.pigeon(.subheadline, weight: .medium))
            .foregroundStyle(valid ? Color.ink : .ink3)
            .padding(.horizontal, 12)
            .frame(minHeight: 34)
            .background(.control, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(valid ? address : "\(address), not a full address")
    }

    private func submit() {
        let typing = draft.typing
        if let first = suggestions.first, !typing.isEmpty, !RecipientDraft.isAddress(typing) { choose(first) }
        else if !typing.isEmpty { finish(typing) }
        else { focus.wrappedValue = next }
        if !typing.isEmpty { focus.wrappedValue = field }
    }

    private func choose(_ person: MailAddress) {
        guard let address = person.address else { return }
        model.remember(person)
        finish(address)
    }

    private func finish(_ address: String) {
        var draft = draft
        if !draft.done.contains(where: { $0.caseInsensitiveCompare(address) == .orderedSame }) { draft.done.append(address) }
        draft.typing = ""
        text = draft.text
        suggestions = []
    }
}

/// Wraps chips. The last item, the text field, takes what is left of its line.
private struct Flow: Layout {
    let spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 320
        return CGSize(width: width, height: frames(in: width, subviews).last?.maxY ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, frame) in zip(subviews, frames(in: bounds.width, subviews)) {
            view.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY), proposal: ProposedViewSize(frame.size))
        }
    }

    private func frames(in width: CGFloat, _ subviews: Subviews) -> [CGRect] {
        var x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0
        return subviews.indices.map { index in
            let last = index == subviews.indices.last
            var size = subviews[index].sizeThatFits(.unspecified)
            size.width = min(last ? max(24, size.width + 6) : size.width, width)
            if x > 0, x + size.width > width {
                x = 0
                y += line + spacing
                line = 0
            }
            if last { size.width = width - x }
            let frame = CGRect(origin: CGPoint(x: x, y: y), size: size)
            x += size.width + spacing
            line = max(line, size.height)
            return frame
        }
    }
}
