import SwiftUI

struct AddAccountScreen: View {
    let model: MailModel
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var alias = ""
    @State private var password = ""
    @State private var chosen: MailProvider?
    @State private var working = false
    @State private var problem = ""
    @FocusState private var focus: Field?
    private enum Field { case address, alias, password }

    private var provider: MailProvider { chosen ?? MailProvider(address: address) ?? .gmail }
    private var ready: Bool { RecipientDraft.isAddress(address.trimmingCharacters(in: .whitespaces)) && !password.isEmpty && !working }

    var body: some View {
        Page {
            Block {
                field("Email", prompt: "name@example.com", text: $address, focus: .address, type: .emailAddress)
                HStack {
                    Text("Provider").font(.pigeon(.callout)).foregroundStyle(.ink3)
                    Spacer()
                    Menu {
                        Picker("Provider", selection: Binding(get: { provider }, set: { chosen = $0 })) {
                            ForEach(MailProvider.allCases) { Text($0.name).tag($0) }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Text(provider.name).font(.pigeon(.callout))
                            Image(systemName: "chevron.up.chevron.down").font(.system(size: 10, weight: .semibold)).foregroundStyle(.ink3)
                        }
                        .foregroundStyle(.ink)
                        .frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .frame(minHeight: 52)
                if provider == .icloud {
                    field("Alias", prompt: "Optional second address", text: $alias, focus: .alias, type: .emailAddress)
                }
                HStack(spacing: 14) {
                    Text("App password").font(.pigeon(.callout)).foregroundStyle(.ink3)
                    SecureField("", text: $password)
                        .font(.pigeon(.callout)).foregroundStyle(.ink)
                        .multilineTextAlignment(.trailing)
                        .textContentType(.password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focus, equals: .password)
                        .submitLabel(.done)
                        .onSubmit { Task { await add() } }
                        .accessibilityLabel("App password")
                }
                .frame(minHeight: 52)
                .contentShape(Rectangle())
                .onTapGesture { focus = .password }
            }
            .tint(.blue)
            Link(destination: provider.passwordHelp) {
                HStack(spacing: 6) {
                    Text("Create an app password at \(provider.name)")
                    Image(systemName: "arrow.up.right").font(.system(size: 11, weight: .bold))
                }
                .font(.pigeon(.subheadline, weight: .medium)).foregroundStyle(.ink)
                .frame(minHeight: 44)
            }
            if let problem = problem.nonEmpty {
                Text(problem).font(.pigeon(.subheadline)).foregroundStyle(.ink)
                    .padding(14).frame(maxWidth: .infinity, alignment: .leading)
                    .background(.raised, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
            Button { Task { await add() } } label: {
                HStack(spacing: 10) {
                    if working { ProgressView().tint(.black) }
                    Text(working ? "Checking the account…" : "Add account")
                }
            }
            .buttonStyle(SolidButtonStyle(wide: true))
            .disabled(!ready)
            Text("Your passkey encrypts this password before Pigeon stores it.")
                .font(.pigeon(.footnote)).foregroundStyle(.ink3)
        }
        .disabled(working)
        .navigationTitle("Add account")
        .navigationBarTitleDisplayMode(.inline)
        .interactiveDismissDisabled(working)
        .onAppear {
            model.enteringCredentials = true
            focus = .address
        }
        .onDisappear { model.enteringCredentials = false }
    }

    private func field(_ label: String, prompt: String, text: Binding<String>, focus target: Field, type: UITextContentType) -> some View {
        HStack(spacing: 14) {
            Text(label).font(.pigeon(.callout)).foregroundStyle(.ink3)
            TextField("", text: text, prompt: Text(prompt).foregroundStyle(.ink3.opacity(0.7)))
                .font(.pigeon(.callout)).foregroundStyle(.ink)
                .multilineTextAlignment(.trailing)
                .textContentType(type)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($focus, equals: target)
                .submitLabel(.next)
                .onSubmit { focus = .password }
                .accessibilityLabel(label)
        }
        .frame(minHeight: 52)
        .contentShape(Rectangle())
        .onTapGesture { focus = target }
    }

    private func add() async {
        guard ready else { return }
        let address = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let alias = provider == .icloud ? alias.nonEmpty : nil
        if let alias, !RecipientDraft.isAddress(alias) || alias.caseInsensitiveCompare(address) == .orderedSame {
            problem = "Enter a different address as the alias, or leave it empty."
            return
        }
        working = true
        problem = ""
        defer { working = false }
        do {
            try await model.addAccount(provider: provider.rawValue, address: address, password: password, alias: alias)
            password = ""
            model.show("\(address) added")
            dismiss()
        } catch { problem = error.localizedDescription }
    }
}
