import Foundation
import Testing
@testable import Pigeon

struct AttachmentExportTests {
    @Test
    func savesOnlyTheAdvertisedFile() throws {
        let header = #"{"id":"0","name":"note.txt","size":2,"inline":false,"downloadable":true}"#
        let part = try JSONDecoder().decode(ReaderAttachment.self, from: Data(header.utf8))
        #expect(part.unavailableReason == nil)
        let answer = #"{"Attachment":{"name":"../folder\\..n:ote\u202E.txt","mime":"text/plain","bytes":2,"data":"SGk="}}"#
        let file = try JSONDecoder().decode(AttachmentResponse.self, from: Data(answer.utf8)).file(for: part)
        #expect(file.name == "n_ote_.txt")
        #expect(file.data == Data("Hi".utf8))
        #expect(AttachmentFile.filename("../..") == "Attachment")
        let changed = #"{"Attachment":{"bytes":1,"data":"SA=="}}"#
        let response = try JSONDecoder().decode(AttachmentResponse.self, from: Data(changed.utf8))
        #expect(throws: MailClientError.self) { try response.file(for: part) }
        for invalid in ["!!!!", "SGkA", "SA=="] {
            let badData = answer.replacingOccurrences(of: "SGk=", with: invalid)
            let response = try JSONDecoder().decode(AttachmentResponse.self, from: Data(badData.utf8))
            #expect(throws: MailClientError.self) { try response.file(for: part) }
        }
    }

    @Test
    func checksTheWorkerDownloadLimit() {
        func allowed(_ size: Int64?, _ downloadable: Bool?) -> Bool {
            ReaderAttachment(id: "0", name: nil, size: size, inline: false, downloadable: downloadable)
                .unavailableReason == nil
        }
        #expect(allowed(0, true))
        #expect(allowed(1_048_576, true))
        #expect(!allowed(1_048_577, true))
        #expect(!allowed(-1, true))
        #expect(!allowed(nil, true))
        #expect(!allowed(2, false))
        #expect(!allowed(2, nil))
    }
}
