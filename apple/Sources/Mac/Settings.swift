import SwiftUI

struct MailboxGroupPicker: View {
    let model: MailModel
    let account: AccountEntry
    var body: some View {
        Picker("Group", selection: Binding(
            get: { model.group(for: account) },
            set: { model.setGroup($0, for: account) }
        )) {
            ForEach(MailboxGroup.allCases, id: \.self) { Text($0.rawValue).tag($0) }
        }
        .pickerStyle(.menu)
    }
}

struct InboxToggle: View {
    let model: MailModel
    let account: AccountEntry
    var body: some View {
        Toggle("Show in Inbox", isOn: Binding(get: { model.inInbox(account) }, set: { shown in
            Task {
                if await !model.setInInbox(shown, for: account) { model.show("Couldn’t change Inbox. Check your connection and try again.") }
            }
        }))
    }
}

struct SortEarlierMailView: View {
    let model: MailModel
    @Environment(\.dismiss) private var dismiss
    @State private var since = Calendar.current.date(byAdding: .day, value: -29, to: .now) ?? .now
    @State private var showingAddAccount = false
    @AppStorage("loadMailImages") private var loadImages = true
    @State private var status: CategoryHistoryStatus?
    @State private var isWorking = false
    @State private var error = ""

    private var isRunning: Bool { status?.state == .running }

    var body: some View {
        NavigationStack {
            Form {
                Section("Accounts") {
                    Button("Add account", systemImage: "person.badge.plus") { showingAddAccount = true }
                    if !model.accounts.isEmpty {
                        NavigationLink {
                            Form {
                                ForEach(model.accounts) { account in
                                    Section(account.address) {
                                        MailboxGroupPicker(model: model, account: account)
                                        if model.accounts.count > 1 { InboxToggle(model: model, account: account) }
                                    }
                                }
                            }
                            .formStyle(.grouped)
                            .navigationTitle("Accounts")
                        } label: {
                            Label("Groups and Inbox", systemImage: "tray.2")
                        }
                    }
                }
                Section {
                    Toggle("Load remote images", isOn: $loadImages)
                } footer: {
                    Text("Senders may see when you open a message.")
                }
                Section {
                    DatePicker("From", selection: $since, in: ...Date.now, displayedComponents: .date)
                        .disabled(isWorking || isRunning)
                    LabeledContent("Through", value: Date.now.formatted(date: .abbreviated, time: .omitted))
                    if !isRunning {
                        Button {
                            Task { await estimate() }
                        } label: {
                            HStack {
                                Label("Estimate cost", systemImage: "function")
                                if isWorking { Spacer(); ProgressView() }
                            }
                        }
                        .disabled(isWorking)
                    }
                } header: {
                    Text("Sort earlier mail")
                } footer: {
                    Text("Count unsorted messages in all connected inboxes, including mail you haven’t downloaded yet. Getting an estimate is free.")
                }

                if let status {
                    Section("Estimate") {
                        LabeledContent("Messages", value: status.total.formatted())
                        LabeledContent("Estimated cost", value: CategoryHistoryStatus.cost(status.estimatedUSD))
                        if status.unavailable > 0 {
                            Label("Pigeon skipped \(status.unavailable) unavailable inbox\(status.unavailable == 1 ? "" : "es").", systemImage: "exclamationmark.triangle")
                                .font(.pigeon(.footnote))
                        }
                        if status.state == .estimated && status.total > 0 {
                            Button("Sort \(status.total.formatted()) \(status.total == 1 ? "message" : "messages")") {
                                Task { await start() }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.white)
                            .foregroundStyle(.black)
                            .disabled(isWorking)
                        } else if status.total == 0 {
                            Text("No unsorted messages found.").foregroundStyle(.secondary)
                        }
                    }
                }

                if let status, status.state == .running || status.state == .completed || status.state == .cancelled {
                    Section("Progress") {
                        if status.state == .running { ProgressView(value: Double(status.done), total: Double(max(status.total, 1))) }
                        LabeledContent("Processed", value: "\(status.done.formatted()) of \(status.total.formatted())")
                        if status.failed > 0 {
                            LabeledContent("Failed", value: status.failed.formatted())
                        }
                        if status.state == .running {
                            Button("Stop sorting", role: .destructive) { Task { await cancel() } }
                                .disabled(isWorking)
                        } else if status.state == .completed {
                            Text("Sorting complete")
                                .foregroundStyle(.secondary)
                        } else {
                            Text("Sorting stopped")
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                Section("Privacy and cost") {
                    Text("Sorting sends the sender’s domain, filtered subject and a short preview to OpenRouter with zero data retention. Cost depends on message length.")
                        .font(.pigeon(.subheadline))
                        .foregroundStyle(.secondary)
                }
                if let message = error.nonEmpty {
                    Section {
                        Label(message, systemImage: "exclamationmark.triangle")
                    }
                }
            }
            .sheet(isPresented: $showingAddAccount) {
                AddAccountView(model: model)
            }
            .onChange(of: showingAddAccount) { _, showing in model.enteringCredentials = showing }
            .navigationTitle("Settings")
            .formStyle(.grouped)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task { await poll() }
            .task(id: isRunning) {
                guard isRunning else { return }
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(3)) } catch { return }
                    await poll()
                }
            }
            .onChange(of: since) { _, _ in
                if !isRunning && status?.since != CategoryHistoryStatus.day(since) { status = nil }
            }
        }
    }

    private func estimate() async {
        isWorking = true
        error = ""
        defer { isWorking = false }
        do {
            status = try await model.categoryHistory(action: "estimate", since: CategoryHistoryStatus.day(since))
        } catch { self.error = error.localizedDescription }
    }

    private func start() async {
        guard let estimate = status, estimate.state == .estimated else { return }
        isWorking = true
        error = ""
        defer { isWorking = false }
        do {
            status = try await model.categoryHistory(action: "start", id: estimate.id)
        } catch { self.error = error.localizedDescription }
    }

    private func poll() async {
        guard !isWorking else { return }
        let previous = status?.state
        do {
            let latest = try await model.categoryHistory(action: "status")
            guard !isWorking, !Task.isCancelled, previous == status?.state else { return }
            error = ""
            guard latest.state != .idle else { status = nil; return }
            if let date = CategoryHistoryStatus.dayFormatter.date(from: latest.since) { since = date }
            status = latest
            if previous == .running && latest.state != .running { await model.refresh() }
        } catch { self.error = error.localizedDescription }
    }

    private func cancel() async {
        guard let id = status?.id else { return }
        isWorking = true
        error = ""
        defer { isWorking = false }
        do {
            status = try await model.categoryHistory(action: "cancel", id: id)
        } catch { self.error = error.localizedDescription }
    }
}
