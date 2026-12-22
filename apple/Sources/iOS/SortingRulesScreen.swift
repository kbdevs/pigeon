import SwiftUI

/// The prompt behind the filters, in plain sight: what it learned from the owner’s moves, and every rule it follows.
struct SortingRulesScreen: View {
    let model: MailModel
    @State private var rules: SortingRules?
    @State private var working = false
    @State private var problem = ""

    var body: some View {
        Page {
            if let rules { content(rules) } else if problem.isEmpty {
                ProgressView().tint(.ink3).frame(maxWidth: .infinity).padding(.top, 60)
            }
            if let problem = problem.nonEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    Text(problem).font(.pigeon(.subheadline)).foregroundStyle(.ink2)
                    Button("Try again") { Task { await run("read") } }.buttonStyle(QuietButtonStyle()).disabled(working)
                }
            }
        }
        .navigationTitle("Sorting rules")
        .navigationBarTitleDisplayMode(.inline)
        .task { await run("read") }
        .task(id: rules?.lessons.contains(where: \.waiting)) {
            // A lesson that is being learned shows up here by itself.
            while rules?.lessons.contains(where: \.waiting) == true, !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(4)) } catch { return }
                if !working { await run("read") }
            }
        }
    }

    @ViewBuilder private func content(_ rules: SortingRules) -> some View {
        Text("When a message is in the wrong place, hold it and choose **Change category**. Pigeon rewrites these rules so similar mail goes there too.")
            .font(.pigeon(.subheadline)).foregroundStyle(.ink2).lineSpacing(4)
        if !rules.lessons.isEmpty {
            Block("Learned from you") { ForEach(rules.lessons) { lesson($0) } }
        }
        Block("What goes where") {
            ForEach(rules.categories) { category in
                VStack(alignment: .leading, spacing: 4) {
                    Text(category.name).font(.pigeon(.callout, weight: .medium)).foregroundStyle(.ink)
                    Text(category.text).font(.pigeon(.subheadline)).foregroundStyle(.ink2).lineSpacing(4)
                }
                .padding(.vertical, 14)
                .accessibilityElement(children: .combine)
            }
        }
        Block("Rules") {
            ForEach(Array(rules.rules.enumerated()), id: \.offset) { _, rule in
                Text(rule).font(.pigeon(.subheadline)).foregroundStyle(.ink2).lineSpacing(4)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 12)
            }
        }
        if rules.undo || rules.changed {
            HStack(spacing: 10) {
                if rules.undo { Button("Undo last change") { Task { await run("undo") } } }
                if rules.changed { Button("Start over") { Task { await run("reset") } } }
            }
            .buttonStyle(QuietButtonStyle())
            .disabled(working)
        }
        Text("For each move, Pigeon sends the sender’s name and domain, the subject and the first lines to Sonnet through OpenRouter. Links, addresses and long numbers are removed, and nothing is kept there.")
            .font(.pigeon(.footnote)).foregroundStyle(.ink3).lineSpacing(3)
    }

    private func lesson(_ lesson: SortingRules.Lesson) -> some View {
        let day = Date(timeIntervalSince1970: lesson.at / 1000).formatted(.dateTime.month(.abbreviated).day())
        let subject = lesson.subject.nonEmpty.map { "“\($0)”" } ?? "No subject"
        return VStack(alignment: .leading, spacing: 4) {
            Text(lesson.note ?? "Moved to \(lesson.to)").font(.pigeon(.callout)).foregroundStyle(.ink).lineSpacing(3)
            Text([subject, lesson.waiting ? "Learning from this" : lesson.note == nil ? "Only this message moved" : day].joined(separator: " · "))
                .font(.pigeon(.footnote)).foregroundStyle(.ink3).lineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 13)
        .accessibilityElement(children: .combine)
    }

    private func run(_ action: String) async {
        working = true
        problem = ""
        defer { working = false }
        do {
            let latest = try await model.sortingRules(action)
            withAnimation(.snappy(duration: 0.25)) { rules = latest }
        } catch is CancellationError {
        } catch { problem = error.localizedDescription }
    }
}
