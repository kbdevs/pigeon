import SwiftUI

struct TrackedMailButton: View {
    let model: MailModel
    @State private var showingTrackedMail = false

    var body: some View {
        Button("Tracked mail", systemImage: "eye") { showingTrackedMail = true }
            .sheet(isPresented: $showingTrackedMail) {
                TrackedMailView(model: model)
                    #if os(macOS)
                    .frame(minWidth: 460, minHeight: 400)
                    #endif
            }
    }
}

private struct TrackedMailView: View {
    let model: MailModel
    @Environment(\.dismiss) private var dismiss
    @State private var items: [TrackedMessage] = []
    @State private var busy = false
    @State private var errorMessage = ""

    var body: some View {
        NavigationStack {
            List {
                if !items.isEmpty {
                    Text("An image load does not prove someone read the message. Mail apps can block the image or load it through a proxy.")
                        .font(.pigeon(.footnote))
                        .foregroundStyle(.secondary)
                }
                ForEach(items) { item in
                    let account = model.accounts.first { $0.info?.id == item.account }
                    TrackedMailRow(item: item, account: account?.address.nonEmpty ?? "Unknown account") {
                        Task { await update(stopping: item) }
                    }
                    .disabled(busy)
                }
            }
            .listStyle(.plain)
            .safeAreaInset(edge: .bottom) {
                if let error = errorMessage.nonEmpty {
                    Label(error, systemImage: "exclamationmark.circle")
                        .font(.pigeon(.callout))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding()
                        .background(.bar)
                }
            }
            .overlay {
                if items.isEmpty && errorMessage.isEmpty {
                    if busy {
                        ProgressView("Loading tracked mail")
                    } else {
                        ContentUnavailableView("No tracked mail", systemImage: "eye",
                            description: Text("Turn on Track opens before you send a message."))
                    }
                }
            }
            .navigationTitle("Tracked mail")
            .toolbar {
                ToolbarItem {
                    Button("Refresh", systemImage: "arrow.clockwise") { Task { await update() } }
                        .disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task { await update() }
            .refreshable { await update() }
        }
    }

    private func update(stopping item: TrackedMessage? = nil) async {
        guard !busy else { return }
        busy = true
        errorMessage = ""
        defer { busy = false }
        do {
            if let item {
                try await model.stopTracking(id: item.id)
                items.removeAll { $0.id == item.id }
            } else {
                items = try await model.trackedMail()
            }
        } catch {
            if !Task.isCancelled { errorMessage = error.localizedDescription }
        }
    }
}

private struct TrackedMailRow: View {
    let item: TrackedMessage
    let account: String
    let stopTracking: () -> Void
    @State private var confirmStop = false

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(item.subject.nonEmpty ?? "(No subject)").font(.pigeon(.headline)).lineLimit(2)
            Text(account).foregroundStyle(.secondary)
            Text("Sent \(date(item.sent))").foregroundStyle(.secondary)
            if let opened = item.opened {
                Text("First image load \(date(opened))")
            } else {
                Text("No image load recorded")
            }
            Button("Stop tracking", role: .destructive) { confirmStop = true }
                .buttonStyle(.borderless)
                .confirmationDialog("Stop tracking this message?", isPresented: $confirmStop, titleVisibility: .visible) {
                    Button("Stop tracking", role: .destructive, action: stopTracking)
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("Pigeon will delete the tracking record and keep the sent message.")
                }
        }
        .font(.pigeon(.subheadline))
        .padding(.vertical, 6)
    }

    private func date(_ milliseconds: Double) -> String {
        Date(timeIntervalSince1970: milliseconds / 1000).formatted(date: .abbreviated, time: .shortened)
    }
}
