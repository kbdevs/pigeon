import SwiftUI

struct AddAccountView: View {
    @Bindable var model: MailModel
    @Environment(\.dismiss) private var dismiss

    @State private var address = ""
    @State private var alias = ""
    @State private var password = ""
    @State private var provider = MailProvider.gmail
    @State private var hasChosenProvider = false
    @State private var isSubmitting = false
    @State private var errorMessage = ""

    private var canSubmit: Bool {
        address.trimmingCharacters(in: .whitespacesAndNewlines).contains("@") && !password.isEmpty && !isSubmitting
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Email address", text: $address)
                        .textContentType(.emailAddress)
                        .autocorrectionDisabled()
                        .disabled(isSubmitting)
                        .onChange(of: address) { _, newValue in
                            guard !hasChosenProvider, let inferred = MailProvider(address: newValue) else { return }
                            provider = inferred
                        }

                    Picker("Provider", selection: Binding(
                        get: { provider },
                        set: { value in
                            provider = value
                            hasChosenProvider = true
                        }
                    )) {
                        ForEach(MailProvider.allCases) { item in
                            Text(item.name).tag(item)
                        }
                    }
                    .disabled(isSubmitting)
                    .onChange(of: provider) { _, value in
                        if value != .icloud { alias = "" }
                    }

                    if provider == .icloud {
                        TextField("iCloud email alias (optional)", text: $alias)
                            .textContentType(.emailAddress)
                            .autocorrectionDisabled()
                    }

                    SecureField("App password", text: $password)
                        .textContentType(.password)
                        .autocorrectionDisabled()
                        .disabled(isSubmitting)
                } header: {
                    Text("Account details")
                } footer: {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Pigeon uses your passkey to encrypt your app password on Cloudflare.")
                        Link("Get an app password", destination: provider.passwordHelp)
                            .font(.pigeon(.callout, weight: .medium))
                            .foregroundStyle(.primary)
                    }
                }

                if !errorMessage.isEmpty {
                    Section {
                        Label(errorMessage, systemImage: "exclamationmark.circle")
                            .font(.pigeon(.callout))
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .disabled(isSubmitting)
            .navigationTitle("Add account")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(isSubmitting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await addAccount() }
                    } label: {
                        if isSubmitting {
                            ProgressView()
                                .controlSize(.small)
                                .accessibilityLabel("Adding account")
                        } else {
                            Text("Add")
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(!canSubmit)
                }
            }
        }
        .interactiveDismissDisabled(isSubmitting)
        .frame(minWidth: 420, minHeight: 360)
    }

    @MainActor
    private func addAccount() async {
        guard canSubmit else { return }
        let address = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let alias = provider == .icloud ? alias.nonEmpty : nil
        if let alias, !alias.contains("@") || alias.caseInsensitiveCompare(address) == .orderedSame {
            errorMessage = "Enter an alias with a different email address or leave it blank."
            return
        }
        isSubmitting = true
        errorMessage = ""
        defer { isSubmitting = false }

        do {
            try await model.addAccount(
                provider: provider.rawValue,
                address: address,
                password: password,
                alias: alias
            )
            password = ""
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
