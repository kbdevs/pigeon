import Foundation
import Testing
@testable import Pigeon

struct CategoryHistoryTests {
    @Test @MainActor
    func estimatesShowSubCentCharges() {
        #expect(CategoryHistoryStatus.cost(0) == "$0.00")
        #expect(CategoryHistoryStatus.cost(0.0000105) == "< $0.0001")
        #expect(CategoryHistoryStatus.cost(0.007644) == "$0.0076")
    }

    @Test @MainActor
    func cutoffUsesTheCalendarDayShownOnThePhone() throws {
        let calendar = Calendar(identifier: .gregorian)
        let date = try #require(calendar.date(from: DateComponents(year: 2024, month: 2, day: 29, hour: 23)))
        #expect(CategoryHistoryStatus.day(date) == "2024-02-29")
    }

    @Test
    func decodesAnEstimateWithOneUnavailableInbox() throws {
        let body = #"{"state":"estimated","id":"estimate","since":"2024-02-29","total":728,"done":0,"failed":0,"unavailable":1,"estimatedUSD":0.007644}"#
        let value = try JSONDecoder().decode(CategoryHistoryStatus.self, from: Data(body.utf8))
        #expect(value.state == .estimated)
        #expect(value.total == 728)
        #expect(value.unavailable == 1)
    }
}
