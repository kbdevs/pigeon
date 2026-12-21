import SwiftUI

struct InboxCategories: View {
    let tabs: [ViewTab]
    @Binding var selection: String

    private func symbol(for id: String) -> String {
        switch id {
        case "primary": "person.crop.circle"
        case "transactions": "receipt"
        case "updates": "bell"
        case "promotions": "tag"
        default: "tray.full"
        }
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            fullRow
            // Reserve the same four icon targets regardless of the selected name.
            HStack(spacing: 0) {
                ForEach(tabs) { tab in
                    categoryButton(tab, compact: true)
                        .frame(width: selection == tab.id ? nil : 44)
                }
            }
            .frame(maxWidth: .infinity)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.vertical, 4)
    }

    private var fullRow: some View {
        FilterRow {
            ForEach(tabs) { category in
                categoryButton(category, compact: false)
            }
        }
    }

    private func categoryButton(_ category: ViewTab, compact: Bool) -> some View {
        let isSelected = selection == category.id
        let unread = category.unread ?? 0

        return Button {
            selection = category.id
        } label: {
            HStack(spacing: compact ? 4 : 6) {
                Image(systemName: symbol(for: category.id))
                    .font(.body)
                    .overlay(alignment: .topTrailing) {
                        if compact && !isSelected && unread > 0 {
                            Circle().fill(Color.white).frame(width: 5, height: 5).offset(x: 5, y: -2)
                        }
                    }
                if !compact || isSelected {
                    Text(category.name).lineLimit(1).minimumScaleFactor(0.76)
                }
                if unread > 0 && (isSelected || !compact) {
                    Text(unread.formatted())
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .font(.pigeon(.caption, weight: .semibold))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(isSelected ? Color(white: 0.28) : Color(white: 0.18), in: Capsule())
                }
            }
            .font(.pigeon(.subheadline, weight: isSelected ? .semibold : .medium))
            .foregroundStyle(isSelected ? Color.white : Color(white: 0.68))
            .padding(.horizontal, compact ? 6 : 11)
            .padding(.vertical, 8)
            .fixedSize(horizontal: !compact, vertical: false)
            .frame(minWidth: 44, maxWidth: .infinity, minHeight: 38)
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

// Only show all labels when their natural widths fit.
private struct FilterRow: Layout {
    private let spacing: CGFloat = 4

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let sizes = subviews.map { $0.sizeThatFits(.unspecified) }
        let width = sizes.reduce(0) { $0 + $1.width } + spacing * CGFloat(max(0, sizes.count - 1))
        let offered = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? 0
        return CGSize(width: max(width, offered), height: sizes.map(\.height).max() ?? 44)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let minimum = sizeThatFits(proposal: .unspecified, subviews: subviews, cache: &cache)
        let extra = max(0, bounds.width - minimum.width) / CGFloat(max(1, subviews.count))
        var x = bounds.minX
        for item in subviews {
            let width = item.sizeThatFits(.unspecified).width + extra
            item.place(at: CGPoint(x: x, y: bounds.midY), anchor: .leading,
                       proposal: ProposedViewSize(width: width, height: bounds.height))
            x += width + spacing
        }
    }
}
