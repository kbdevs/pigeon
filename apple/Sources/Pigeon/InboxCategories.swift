import SwiftUI

struct InboxCategories: View {
    let tabs: [ViewTab]
    @Binding var selection: String

    private struct Category: Identifiable {
        let id: String
        let name: String
        let symbol: String
    }

    private let categories = [
        Category(id: "all", name: "All", symbol: "tray.full"),
        Category(id: "primary", name: "Primary", symbol: "person.crop.circle"),
        Category(id: "transactions", name: "Transactions", symbol: "receipt"),
        Category(id: "updates", name: "Updates", symbol: "bell"),
        Category(id: "promotions", name: "Promotions", symbol: "tag")
    ]

    var body: some View {
        ViewThatFits(in: .horizontal) {
            controls(compact: false).fixedSize(horizontal: true, vertical: false)
            controls(compact: true).fixedSize(horizontal: true, vertical: false)
            ScrollViewReader { proxy in
                ScrollView(.horizontal) {
                    controls(compact: false)
                }
                .scrollIndicators(.hidden)
                .onAppear { proxy.scrollTo(selection, anchor: .center) }
                .onChange(of: selection) { _, value in proxy.scrollTo(value, anchor: .center) }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
    }

    private func controls(compact: Bool) -> some View {
        HStack(spacing: compact ? 4 : 6) {
            ForEach(categories) { category in
                categoryButton(category, compact: compact).id(category.id)
            }
        }
        .padding(.horizontal, 6)
    }

    private func categoryButton(_ category: Category, compact: Bool) -> some View {
        let isSelected = selection == category.id
        let unread = tabs.first(where: { $0.id == category.id })?.unread ?? 0

        return Button {
            selection = category.id
        } label: {
            HStack(spacing: 6) {
                Image(systemName: category.symbol)
                    .font(.body)
                    .overlay(alignment: .topTrailing) {
                        if compact && !isSelected && unread > 0 {
                            Circle().fill(Color.white).frame(width: 5, height: 5).offset(x: 5, y: -2)
                        }
                    }
                if !compact || isSelected { Text(category.name) }
                if unread > 0 && (isSelected || !compact) {
                    Text(unread.formatted())
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(isSelected ? Color(white: 0.28) : Color(white: 0.18), in: Capsule())
                }
            }
            .font(.subheadline.weight(isSelected ? .semibold : .medium))
            .foregroundStyle(isSelected ? Color.white : Color(white: 0.68))
            .padding(.horizontal, compact ? 10 : 11)
            .padding(.vertical, 8)
            .frame(minWidth: 44, minHeight: 38)
            .background(isSelected ? Color(white: 0.22) : .clear, in: Capsule())
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(category.name)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(unread > 0 ? "\(category.name), \(unread) unread" : category.name)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}
