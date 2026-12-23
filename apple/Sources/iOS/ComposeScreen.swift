import SwiftUI
import UIKit

enum ComposeField: Hashable { case to, cc, bcc, subject, body, wish }

/// A page to write on. The addresses take three lines and the message gets the rest.
struct ComposeScreen: View {
    @Bindable var model: MailModel
    @Bindable var compose: ComposeDraft
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.buttonSide) private var side
    @FocusState private var focus: ComposeField?
    @State private var showCopies: Bool
    @State private var showQuote = false
    @State private var confirmExit = false
    @State private var writer = DraftWriter()
    /// How far the message is pulled aside, and whether letting go opens the bar for AI.
    @State private var pull: CGFloat = 0
    @State private var armed = false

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
                    attachments(compose.data.attachments ?? [], leftOut: compose.data.leftOut ?? [])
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
            .safeAreaBar(edge: .bottom, spacing: 0) { if side == nil { tools.frame(maxWidth: .infinity) } }
            .scrollEdgeEffectStyle(.soft, for: .bottom)   // Text fades before it reaches the buttons. An empty page shows nothing.
            .navigationTitle(title)
            .navigationSubtitle(status)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { bar }
            // Above a keyboard, a closed iPhone Duo has no height to spare for a title.
            .toolbar(removing: side == nil ? nil : .title)
            .overlay(alignment: .bottom) { NoticeBar(model: model).padding(.bottom, side == nil ? 68 : 12) }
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
        .onDisappear { writer.close() }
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
        VStack(alignment: .leading, spacing: 0) {
            if writer.isOpen {
                WishBar(writer: writer, changes: compose.fields.body.nonEmpty != nil, focus: $focus, write: write)
                    .padding(.top, 14)
                    .transition(.asymmetric(insertion: .move(edge: .leading).combined(with: .opacity), removal: AnyTransition(.blurReplace)))
            }
            page.offset(x: pull)
                .background(alignment: .topLeading) { spark }
                // The bar takes its space from the empty page, so nothing below it moves.
                .frame(minHeight: writer.isOpen ? 18 : 80, alignment: .topLeading)
                .padding(.vertical, 16)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture {
            writer.arrived()   // Someone who wants to type does not wait for the last words to land.
            focus = .body
        }
        .gesture(RightSwipe(enabled: !writer.isOpen && compose.action == nil, overCursor: compose.fields.body.isEmpty, moved: drag, ended: release))
        .animation(.smooth(duration: 0.34), value: writer.isOpen)
        .sensoryFeedback(.impact(weight: .medium), trigger: armed) { _, armed in armed }
        .sensoryFeedback(.success, trigger: writer.phase) { _, phase in phase == .arriving }
        .onChange(of: writer.phase, announce)
    }

    private func announce(_: DraftWriter.Phase, _ phase: DraftWriter.Phase) {
        guard phase == .arriving else { return }
        AccessibilityNotification.Announcement("Draft ready").post()
    }

    /// The text field, and in its place the hint or the words that are still arriving
    private var page: some View {
        ZStack(alignment: .topLeading) {
            // Grows with the text, so the whole page scrolls as one.
            TextField("Message", text: $compose.fields.body, prompt: Text(verbatim: ""), axis: .vertical)
                .focused($focus, equals: .body)
                .opacity(writer.phase == .arriving ? 0 : 1)
                .animation(nil, value: writer.phase)   // It trades places with the arriving words at once.
                .disabled(writer.phase == .writing)
                .accessibilityLabel("Message body")
                .accessibilityAction(named: "Draft with AI", openWriter)
            if compose.fields.body.isEmpty, !writer.isOpen {
                Text("Write, or swipe right to draft with AI").foregroundStyle(.ink3)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .transition(.asymmetric(insertion: .opacity, removal: .offset(x: 90).combined(with: .opacity)))
            }
            if writer.phase == .arriving { ArrivingText(text: compose.fields.body) { writer.arrived() } }
        }
        .font(.pigeon(.body)).lineSpacing(6).foregroundStyle(.ink)
    }

    /// Shows up in the gap that a swipe opens
    private var spark: some View {
        let progress = min(pull / Self.reach, 1)
        return Image(systemName: "sparkles").font(.system(size: 17, weight: .medium)).foregroundStyle(armed ? Color.ink : .ink3)
            .scaleEffect(armed ? 1 : 0.55 + 0.3 * progress)
            .opacity(progress)
            .offset(x: pull / 2 - 10, y: 1)
            .animation(.snappy(duration: 0.18), value: armed)
            .accessibilityHidden(true)
    }

    // The message follows the finger, then resists.
    private func drag(_ distance: CGFloat) {
        pull = min(distance, Self.reach) + max(0, distance - Self.reach) * 0.25
        armed = distance >= Self.reach
    }

    private func release(_ distance: CGFloat, _ speed: CGFloat) {
        let opens = distance >= Self.reach || distance > 24 && speed > 700
        armed = false
        withAnimation(.spring(duration: 0.38, bounce: 0.15)) {
            pull = 0
            if opens { writer.open() }
        }
    }

    /// How far a swipe has to go
    private static let reach: CGFloat = 72

    private func openWriter() { withAnimation(.smooth(duration: 0.34)) { writer.open() } }

    private func write() {
        guard writer.phase == .asking, writer.wish.nonEmpty != nil else { return }
        focus = nil   // The page is for reading now.
        writer.write(in: compose) { try await model.write($0, for: compose) }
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

    @ViewBuilder private func attachments(_ files: [DraftAttachment], leftOut: [String]) -> some View {
        if !files.isEmpty || !leftOut.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(files, id: \.id) { file in
                    Label(file.name ?? "Attachment", systemImage: "paperclip")
                        .font(.pigeon(.footnote, weight: .medium)).foregroundStyle(.ink2)
                }
                if !leftOut.isEmpty {
                    Text("\(leftOut.map { "“\($0)”" }.joined(separator: ", ")) \(leftOut.count == 1 ? "isn’t" : "aren’t") included. Files can add up to 10 MB in one message.")
                        .font(.pigeon(.footnote)).foregroundStyle(.ink3).fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.bottom, 16)
        }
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
                writer.close()
                if compose.hasChanges && !compose.error.isEmpty && compose.saving == nil { confirmExit = true } else {
                    Task { await model.finishCompose(compose, action: .close) }
                }
            }
            .labelStyle(.iconOnly)
            .disabled(compose.action != nil)
        }
        ToolbarItem(placement: .confirmationAction) {
            Button { Task { await model.sendWithUndo(compose) } } label: {
                let color = ready && writer.phase != .writing ? Color.black : .ink3
                if compose.action == .send { ProgressView().controlSize(.small).tint(.black) }
                else if side == nil { Text("Send").font(.pigeon(.callout, weight: .semibold)).foregroundStyle(color) }
                else { Label("Send", systemImage: "paperplane.fill").foregroundStyle(color) }
            }
            .buttonStyle(.glassProminent)
            .tint(ready && writer.phase != .writing ? Color.ink : .control)
            .keyboardShortcut(.return, modifiers: .command)
            .disabled(compose.action != nil || !ready || writer.phase == .writing)
        }
        if side != nil, #available(iOS 27.1, *) { sideTools }
    }

    /// The same buttons as in `tools`. The system stacks them along the side of a closed iPhone Duo.
    @available(iOS 27.1, *)
    @ToolbarContentBuilder private var sideTools: some ToolbarContent {
        ToolbarItemGroup(placement: .bottomBar) {
            Button(writerTitle, systemImage: "sparkles", action: toggleWriter)
            if writer.canUndo(in: compose) { Button("Undo draft", systemImage: "arrow.uturn.backward", action: undoDraft) }
            Button("Track opens", systemImage: compose.fields.trackOpens ? "eye.fill" : "eye", action: toggleTracking)
                .accessibilityValue(compose.fields.trackOpens ? "On" : "Off")
        }
        ToolbarItem(placement: .bottomBar) { Button("Discard draft", systemImage: "trash", action: discard) }.visibilityPriority(.low)
    }

    private var writerTitle: String { writer.isOpen ? "Close the bar for AI" : "Draft with AI" }

    private func toggleWriter() {
        guard writer.isOpen else { return openWriter() }
        withAnimation(.smooth(duration: 0.34)) { writer.close() }
        focus = .body
    }

    private func undoDraft() { withAnimation(.smooth(duration: 0.3)) { writer.undo(in: compose) } }

    private func toggleTracking() {
        compose.fields.trackOpens.toggle()
        if compose.fields.trackOpens { model.show("The first open will show in Tracked") }
    }

    private func discard() { Task { await model.discardWithUndo(compose) } }

    private var ready: Bool {
        let all = [compose.fields.to, compose.fields.cc, compose.fields.bcc].flatMap(RecipientList.parse)
        return !RecipientList.parse(compose.fields.to).isEmpty && all.allSatisfy(RecipientDraft.isAddress)
    }

    /// Glass that floats over the message, right above the keyboard.
    private var tools: some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                HStack(spacing: 0) {
                    tool(writerTitle, "sparkles", run: toggleWriter)
                    if writer.canUndo(in: compose) {
                        tool("Undo draft", "arrow.uturn.backward", run: undoDraft).transition(.blurReplace)
                    }
                }
                .glassEffect(.regular.interactive(), in: .capsule)
                Button(action: toggleTracking) {
                    let on = compose.fields.trackOpens
                    HStack(spacing: 7) {
                        Image(systemName: on ? "eye.fill" : "eye").font(.system(size: 15, weight: .medium))
                            .contentTransition(.symbolEffect(.replace))
                        Text(on ? "Tracking opens" : "Track opens").font(.pigeon(.footnote, weight: .medium))
                    }
                    .foregroundStyle(on ? Color.black : .ink)
                    .padding(.horizontal, 15)
                    .frame(height: 46)
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .glassEffect(compose.fields.trackOpens ? .regular.tint(.ink).interactive() : .regular.interactive(), in: .capsule)
                .sensoryFeedback(.selection, trigger: compose.fields.trackOpens)
                .accessibilityLabel("Track opens")
                .accessibilityValue(compose.fields.trackOpens ? "On" : "Off")
                Spacer(minLength: 0)
                tool("Discard draft", "trash", run: discard)
                    .glassEffect(.regular.interactive(), in: .circle)
            }
        }
        .animation(.smooth(duration: 0.3), value: writer.canUndo(in: compose))
        .animation(.snappy(duration: 0.2), value: compose.fields.trackOpens)
        .disabled(compose.action != nil)
        .padding(.horizontal, 16)
        .padding(.top, 6).padding(.bottom, 8)
        .frame(maxWidth: 720)
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    }

    private func tool(_ title: String, _ symbol: String, run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: symbol).font(.system(size: 17, weight: .medium)).foregroundStyle(.ink)
                .frame(width: 46, height: 46).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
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
