import SwiftUI
import UIKit
#if DEBUG || PIGEON_TESTFLIGHT
import Debuggah
#endif

@main
struct PigeonApp: App {
    @State private var model = MailModel()

    init() { configureMailTypography() }

    var body: some Scene {
        WindowGroup {
            PigeonRoot(model: model)
                .font(.pigeon(.body))
                .tint(.ink)
                .preferredColorScheme(.dark)
        }
    }
}

enum HomeSheet: Hashable, Identifiable {
    case mailboxes, settings, addAccount, tracked, newPassword(AccountEntry)
    var id: Self { self }
}

struct PigeonRoot: View {
    @Bindable var model: MailModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var leftScreen = false

    var body: some View {
        ZStack {
            Color.page.ignoresSafeArea()
            switch model.screen {
            case .loading: EmptyView()
            case .signIn: SignInScreen(model: model)
            case .mail: MailHome(model: model)
            }
        }
        .overlay(alignment: .bottom) {
            if model.screen != .mail { NoticeBar(model: model).padding(.bottom, 64) }
        }
        .privacySensitive(scenePhase == .background)
        .overlay {
            // The app switcher shows the bird, never the mail.
            if scenePhase == .background {
                Color.page.overlay { Image("PigeonMark").resizable().frame(width: 84, height: 84).clipShape(Circle()) }
                    .ignoresSafeArea()
            }
        }
        .sheet(item: composing) { ComposeScreen(model: model, compose: $0) }
        .task {
            HTMLMessageView.prepare()
            await model.start()
        }
        .task(id: "\(scenePhase)|\(model.screen)") {
            guard scenePhase == .active, model.screen == .mail else { return }
            await model.listen()
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                if model.compose == nil { await model.refreshIfStale() }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .background:
                leftScreen = true
                finishBeforeSuspension()
            case .active where model.screen == .mail:
                #if DEBUG || PIGEON_TESTFLIGHT
                if !model.enteringCredentials { installTestRecorder() }
                #endif
                if leftScreen {
                    leftScreen = false
                    Task { await model.refresh() }
                }
            default: break
            }
        }
        #if DEBUG || PIGEON_TESTFLIGHT
        .onChange(of: model.screen == .mail && !model.enteringCredentials, initial: true) { _, allowed in
            if allowed { installTestRecorder() } else { Debuggah.uninstall() }
        }
        .onDisappear { Debuggah.uninstall() }
        #endif
    }

    private var composing: Binding<ComposeDraft?> {
        Binding(get: { model.compose }, set: { if $0 == nil, model.compose != nil { Task { await model.closeCompose() } } })
    }

    /// Save the draft and send whatever is still waiting on an Undo.
    private func finishBeforeSuspension() {
        var id = UIBackgroundTaskIdentifier.invalid
        func end() {
            guard id != .invalid else { return }
            UIApplication.shared.endBackgroundTask(id)
            id = .invalid
        }
        id = UIApplication.shared.beginBackgroundTask(withName: "Finish mail") { end() }
        Task {
            if let draft = model.compose {
                if draft.action != nil { _ = await draft.saving?.value } else { await model.saveCompose(draft, automatically: true) }
            }
            await model.flush()
            end()
        }
    }
}

/// The open message, and its neighbors in the order the person saw them.
/// Mail that arrives while they read does not change where the arrows lead.
struct Reading {
    let key: MailKey
    let list: [ThreadRow]

    var row: ThreadRow? { list.first { $0.key == key } }

    func neighbor(_ step: Int) -> Reading? {
        guard let index = list.firstIndex(where: { $0.key == key }), list.indices.contains(index + step) else { return nil }
        return Reading(key: list[index + step].key, list: list)
    }
}

extension MailModel {
    /// The messages in the list, top to bottom
    var threads: [ThreadRow] { (viewData?.rows ?? []).compactMap { if case let .thread(thread) = $0 { thread } else { nil } } }
}

struct MailHome: View {
    @Bindable var model: MailModel
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.buttonSide) private var side
    @State private var reading: Reading?
    @State private var sheet: HomeSheet?
    @State private var searching = false
    /// Whether a message still gets a comfortable line length beside the list. An iPhone Duo in portrait is open, but too narrow for both.
    @State private var roomy = true
    /// The list and a message are next to each other, as on an open iPhone Duo.
    @State private var wide = false
    @State private var rearranging = false

    var body: some View {
        // One view for every size, so whatever is open stays open when an iPhone Duo folds.
        NavigationSplitView(columnVisibility: .constant(.all), preferredCompactColumn: front) {
            InboxScreen(model: model, sheet: $sheet, open: open, wide: wide, choose: choose, searching: $searching, rearranging: rearranging)
                .navigationSplitViewColumnWidth(min: 340, ideal: 376, max: 480)
        } detail: {
            if let reading {
                MessageScreen(model: model, reading: reading) { self.reading = $0 }
            } else {
                EmptyNest(title: "Nothing open").frame(maxWidth: .infinity, maxHeight: .infinity).background(.page)
            }
        }
        .navigationSplitViewStyle(.balanced)
        .environment(\.horizontalSizeClass, wide ? .regular : .compact)
        // Above the search field, and on the wide layout never across the fold of an iPhone Duo.
        .overlay(alignment: wide ? .bottomLeading : .bottom) {
            if model.compose == nil { NoticeBar(model: model).frame(maxWidth: wide ? 376 : nil).padding(.bottom, wide || side == nil ? 64 : 12) }
        }
        .onGeometryChange(for: Bool.self) { $0.size.width >= 780 } action: { roomy = $0 }
        .onChange(of: width == .regular && roomy, initial: true) { _, fits in arrange(beside: fits) }
        // Beside a message, the mailboxes hang from the title instead of covering both.
        .sheet(item: Binding { wide && sheet == .mailboxes ? nil : sheet } set: { sheet = $0 }) { item in
            switch item {
            case .mailboxes:
                MailboxList(model: model, sheet: $sheet, choose: choose)
                    .presentationDetents([.fraction(0.78), .large])
                    .presentationDragIndicator(.visible)
                    .presentationBackground(.raised)
            case .settings: SettingsScreen(model: model)
            case .addAccount: form(nil)
            case let .newPassword(account): form(account)
            case .tracked: TrackedScreen(model: model)
            }
        }
        // Beside the list, a message stays open while the person looks for another one.
        .onChange(of: model.scope) { if !wide { reading = nil } }
        .onChange(of: model.searchText) { if !wide, !model.searchText.isEmpty { reading = nil } }
    }

    private func form(_ renewing: AccountEntry?) -> some View {
        NavigationStack {
            AddAccountScreen(model: model, renewing: renewing).toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { sheet = nil }.labelStyle(.iconOnly)
                }
            }
        }
    }

    private func arrange(beside: Bool) {
        // A menu that hangs from the title has no place to go.
        if sheet == .mailboxes, beside != wide { sheet = nil }
        guard searching, beside else { return wide = beside }
        // The system’s search does not survive the way into another column. It stops for that moment and starts again with the same words.
        rearranging = true
        searching = false
        Task {
            try? await Task.sleep(for: .milliseconds(400))
            wide = width == .regular && roomy
            try? await Task.sleep(for: .milliseconds(400))
            rearranging = false
            searching = true
        }
    }

    /// What is on top when there is room for one of them
    private var front: Binding<NavigationSplitViewColumn> {
        Binding { reading == nil ? .sidebar : .detail } set: { if $0 == .sidebar { reading = nil } }
    }

    private var open: Binding<MailKey?> {
        Binding { reading?.key } set: { key in reading = key.map { Reading(key: $0, list: model.threads) } }
    }

    private func choose(_ scope: String) {
        sheet = nil
        if !wide { reading = nil }
        Task { await model.selectScope(scope) }
    }
}

/// SwiftUI sets the bars of a screen once. When an iPhone Duo opens or closes, the screen moves into another column
/// and arrives there with the wrong bars: no way back, no search. This sets them again.
struct Bars: UIViewControllerRepresentable {
    let top: Bool
    let bottom: Bool

    final class Keeper: UIViewController {
        /// On most iPhones the columns never change, and there is nothing to repair.
        private static var needed = false
        private var collapsed: Bool?
        var bars = Bars(top: true, bottom: true)

        override func viewIsAppearing(_ animated: Bool) {
            super.viewIsAppearing(animated)
            set()
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            set()
        }

        func set() {
            guard let split = splitViewController else { return }
            if collapsed != nil, collapsed != split.isCollapsed { Self.needed = true }
            collapsed = split.isCollapsed
            // Only the screen in front decides. In a closed iPhone Duo the list sits behind the message.
            guard Self.needed, let stack = navigationController, let front = stack.topViewController,
                  viewIfLoaded?.isDescendant(of: front.view) == true else { return }
            if stack.isNavigationBarHidden == bars.top { stack.setNavigationBarHidden(!bars.top, animated: false) }
            if stack.isToolbarHidden == bars.bottom { stack.setToolbarHidden(!bars.bottom, animated: false) }
        }
    }

    func makeUIViewController(context: Context) -> Keeper { Keeper() }
    func updateUIViewController(_ keeper: Keeper, context: Context) {
        keeper.bars = self
        keeper.set()
    }
}

#if DEBUG || PIGEON_TESTFLIGHT
@MainActor
func installTestRecorder() {
    if let window = try? PasskeyAuthenticator.activeWindow() { Debuggah.install(in: window) }
}
#endif
