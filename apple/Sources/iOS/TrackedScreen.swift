import SwiftUI

struct TrackedScreen: View {
    let model: MailModel
    @Environment(\.dismiss) private var dismiss
    @State private var items: [TrackedMessage]?
    @State private var problem = ""
    @State private var stopping: TrackedMessage?

    var body: some View {
        NavigationStack {
            List {
                ForEach(items ?? []) { item in
                    row(item)
                        .listRowInsets(EdgeInsets(top: 4, leading: 20, bottom: 4, trailing: 20))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .swipeActions { Button("Stop tracking", systemImage: "eye.slash") { stopping = item }.labelStyle(.iconOnly).tint(Color(white: 0.3)) }
                        .contextMenu { Button("Stop tracking", systemImage: "eye.slash") { stopping = item } }
                }
                if items?.isEmpty == false {
                    Text("Some mail apps block the tracking image or load it early, so treat this as a hint.")
                        .font(.pigeon(.footnote)).foregroundStyle(.ink3).lineSpacing(3)
                        .listRowInsets(EdgeInsets(top: 12, leading: 20, bottom: 12, trailing: 20))
                        .listRowBackground(Color.clear).listRowSeparator(.hidden)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(.page)
            .overlay {
                if let problem = problem.nonEmpty, items == nil {
                    EmptyNest(title: "Couldn’t load tracked mail", detail: problem) {
                        Button("Try again") { Task { await load() } }.buttonStyle(QuietButtonStyle())
                    }
                } else if items == nil {
                    ProgressView().tint(.ink3)
                } else if items?.isEmpty == true {
                    EmptyNest(title: "Nothing tracked yet", detail: "Turn on Track opens before you send a message.")
                }
            }
            .navigationTitle("Tracked")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }.labelStyle(.iconOnly)
                }
            }
            .task { await load() }
            .refreshable { await load() }
            .confirmationDialog("Stop tracking “\(stopping?.subject.nonEmpty ?? "No subject")”?", isPresented: Binding(
                get: { stopping != nil }, set: { if !$0 { stopping = nil } }), titleVisibility: .visible, presenting: stopping) { item in
                Button("Stop tracking") { Task { await stop(item) } }
            } message: { _ in Text("Pigeon deletes the record. The message you sent stays as it is.") }
        }
    }

    private func row(_ item: TrackedMessage) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Circle().fill(item.opened == nil ? Color.control : .ink).frame(width: 36, height: 36)
                .overlay {
                    Image(systemName: item.opened == nil ? "eye.slash" : "eye.fill").font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(item.opened == nil ? Color.ink3 : .black)
                }
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.subject.nonEmpty ?? "No subject").font(.pigeon(.callout, weight: .medium)).foregroundStyle(.ink).lineLimit(2)
                Text(item.opened.map { "Opened " + time($0) } ?? "Not opened yet")
                    .font(.pigeon(.subheadline)).foregroundStyle(item.opened == nil ? Color.ink3 : .ink2)
                Text("Sent \(time(item.sent)) from \(model.accounts.first { $0.info?.id == item.account }?.label ?? "a removed account")")
                    .font(.pigeon(.caption)).foregroundStyle(.ink3)
            }
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .combine)
    }

    private func time(_ value: Double) -> String {
        let date = Date(timeIntervalSince1970: value / 1000)
        let clock = date.formatted(date: .omitted, time: .shortened)
        return switch InboxSection(date, now: .now) {
        case .today: "today at " + clock
        case .yesterday: "yesterday at " + clock
        case .week: date.formatted(.dateTime.weekday(.wide)) + " at " + clock
        case .month: date.formatted(.dateTime.month(.abbreviated).day()) + " at " + clock
        }
    }

    private func load() async {
        problem = ""
        do { items = try await model.trackedMail() } catch { if !Task.isCancelled { problem = error.localizedDescription } }
    }

    private func stop(_ item: TrackedMessage) async {
        do {
            try await model.stopTracking(id: item.id)
            withAnimation { items?.removeAll { $0.id == item.id } }
        } catch { model.show("Couldn’t stop tracking. Check your connection and try again.") }
    }
}
