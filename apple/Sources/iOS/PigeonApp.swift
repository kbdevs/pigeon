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

enum HomeSheet: String, Identifiable {
    case mailboxes, settings, addAccount, tracked
    var id: String { rawValue }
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
            if model.compose == nil { NoticeBar(model: model).padding(.bottom, 64) }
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

struct MailHome: View {
    @Bindable var model: MailModel
    @Environment(\.horizontalSizeClass) private var width
    @State private var path: [MailKey] = []
    @State private var sheet: HomeSheet?

    var body: some View {
        Group {
            if width == .regular {
                NavigationSplitView {
                    MailboxList(model: model, sheet: $sheet, choose: choose)
                        .background(.page)
                        .navigationSplitViewColumnWidth(min: 270, ideal: 300, max: 360)
                } detail: { inbox }
                .navigationSplitViewStyle(.balanced)
            } else {
                inbox
            }
        }
        .sheet(item: $sheet) { item in
            switch item {
            case .mailboxes:
                MailboxList(model: model, sheet: $sheet, choose: choose)
                    .presentationDetents([.fraction(0.78), .large])
                    .presentationDragIndicator(.visible)
                    .presentationBackground(.raised)
            case .settings: SettingsScreen(model: model)
            case .addAccount:
                NavigationStack {
                    AddAccountScreen(model: model).toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Close", systemImage: "xmark") { sheet = nil }.labelStyle(.iconOnly)
                        }
                    }
                }
            case .tracked: TrackedScreen(model: model)
            }
        }
        .onChange(of: model.scope) { path.removeAll() }
        .onChange(of: model.searchText) { if !model.searchText.isEmpty { path.removeAll() } }
    }

    private var inbox: some View {
        NavigationStack(path: $path) {
            InboxScreen(model: model, sheet: $sheet, compact: width != .regular)
                .navigationDestination(for: MailKey.self) { MessageScreen(model: model, key: $0) }
        }
    }

    private func choose(_ scope: String) {
        sheet = nil
        path.removeAll()
        Task { await model.selectScope(scope) }
    }
}

#if DEBUG || PIGEON_TESTFLIGHT
@MainActor
func installTestRecorder() {
    if let window = try? PasskeyAuthenticator.activeWindow() { Debuggah.install(in: window) }
}
#endif
