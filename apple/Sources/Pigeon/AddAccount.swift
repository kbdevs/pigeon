import SwiftUI

struct AddAccountView: View {
    @Bindable var model: MailModel
    @Environment(\.dismiss) private var dismiss

    @State private var address = ""
    @State private var alias = ""
    @State private var password = ""
    @State private var provider = "gmail"
    @State private var hasChosenProvider = false
    @State private var isSubmitting = false
    @State private var errorMessage = ""

    private let providers: [(id: String, name: String)] = [
        ("gmail", "Google"),
        ("icloud", "iCloud"),
        ("yahoo", "Yahoo"),
        ("fastmail", "Fastmail"),
        ("aol", "AOL"),
        ("zoho", "Zoho")
    ]

    private var passwordHelp: URL? {
        switch provider {
        case "gmail": URL(string: "https://myaccount.google.com/apppasswords")
        case "icloud": URL(string: "https://account.apple.com/account/manage")
        case "yahoo": URL(string: "https://help.yahoo.com/kb/SLN15241.html")
        case "fastmail": URL(string: "https://www.fastmail.help/hc/en-us/articles/360058752854-App-passwords")
        case "aol": URL(string: "https://help.aol.com/articles/Create-and-manage-app-password")
        case "zoho": URL(string: "https://help.zoho.com/portal/en/kb/accounts/manage-your-zoho-account/security/articles/app-passwords")
        default: nil
        }
    }

    private var canSubmit: Bool {
        address.trimmingCharacters(in: .whitespacesAndNewlines).contains("@") && !password.isEmpty && !isSubmitting
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Email address", text: $address)
                        .textContentType(.emailAddress)
                        #if os(iOS)
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        #endif
                        .autocorrectionDisabled()
                        .disabled(isSubmitting)
                        .onChange(of: address) { _, newValue in
                            guard !hasChosenProvider, let inferred = Self.provider(for: newValue) else { return }
                            provider = inferred
                        }

                    Picker("Provider", selection: Binding(
                        get: { provider },
                        set: { value in
                            provider = value
                            hasChosenProvider = true
                        }
                    )) {
                        ForEach(providers, id: \.id) { item in
                            Text(item.name).tag(item.id)
                        }
                    }
                    .disabled(isSubmitting)
                    .onChange(of: provider) { _, value in
                        if value != "icloud" { alias = "" }
                    }

                    if provider == "icloud" {
                        TextField("iCloud email alias (optional)", text: $alias)
                            .textContentType(.emailAddress)
                            #if os(iOS)
                            .keyboardType(.emailAddress)
                            .textInputAutocapitalization(.never)
                            #endif
                            .autocorrectionDisabled()
                    }

                    SecureField("App password", text: $password)
                        .textContentType(.password)
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                        .autocorrectionDisabled()
                        .disabled(isSubmitting)
                } header: {
                    Text("Account details")
                } footer: {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Pigeon uses your passkey to encrypt your app password on Cloudflare.")
                        if let passwordHelp {
                            Link("Get an app password", destination: passwordHelp)
                                .font(.pigeon(.callout, weight: .medium))
                                .foregroundStyle(.primary)
                        }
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
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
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
        #if os(macOS)
        .frame(minWidth: 420, minHeight: 360)
        #endif
    }

    @MainActor
    private func addAccount() async {
        guard canSubmit else { return }
        let address = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let alias = provider == "icloud" ? alias.nonEmpty : nil
        if let alias, !alias.contains("@") || alias.caseInsensitiveCompare(address) == .orderedSame {
            errorMessage = "Enter an alias with a different email address or leave it blank."
            return
        }
        isSubmitting = true
        errorMessage = ""
        defer { isSubmitting = false }

        do {
            try await model.addAccount(
                provider: provider,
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

    private static func provider(for address: String) -> String? {
        guard let domain = address.trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: "@").last?.lowercased() else { return nil }

        if ["gmail.com", "googlemail.com"].contains(domain) || domain.hasSuffix(".gmail.com") { return "gmail" }
        if ["icloud.com", "me.com", "mac.com"].contains(domain) { return "icloud" }
        if domain == "yahoo.com" || domain.hasSuffix(".yahoo.com") { return "yahoo" }
        if domain == "fastmail.com" || domain.hasSuffix(".fastmail.com") { return "fastmail" }
        if ["aol.com", "aim.com"].contains(domain) { return "aol" }
        if domain == "zoho.com" || domain.hasSuffix(".zoho.com") { return "zoho" }
        return nil
    }
}
