import UIKit
import XCTest
@testable import AgentSplit

/// Answers each receipt upload with the status and the body that a test sets, and keeps the requests.
final class ReceiptServer: URLProtocol {
    struct Answer { let status: Int, body: String }
    /// nil: the connection fails, so no answer comes back.
    nonisolated(unsafe) static var answer: Answer?
    /// When set, each answer waits for a signal after its request is recorded.
    nonisolated(unsafe) static var gate: DispatchSemaphore?
    private static let lock = NSLock()
    nonisolated(unsafe) private static var recorded: [URLRequest] = []
    static var requests: [URLRequest] {
        get { lock.withLock { recorded } }
        set { lock.withLock { recorded = newValue } }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let request = request.withItsBody
        Self.lock.withLock { Self.recorded.append(request) }
        Self.gate?.wait()
        guard let answer = Self.answer, let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: answer.status, httpVersion: nil, headerFields: ["Content-Type": "application/json"]) else {
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(answer.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

/// A PDF with one page per color, each page filled with its color.
private func pdf(_ pages: [UIColor], size: CGSize = CGSize(width: 612, height: 792)) -> Data {
    let page = CGRect(origin: .zero, size: size)
    return UIGraphicsPDFRenderer(bounds: page).pdfData { context in
        for color in pages {
            context.beginPage()
            color.setFill()
            context.fill(page)
        }
    }
}

/// The preview of PDF receipts: a tile shows the first page, and bytes that are no PDF give no preview,
/// so the tile reports a failure and never waits for them.
final class ReceiptPreviewTests: XCTestCase {
    /// The average red, green and blue of an image, from 0 to 255.
    private func average(_ image: UIImage) throws -> [UInt8] {
        let context = try XCTUnwrap(CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.draw(try XCTUnwrap(image.cgImage), in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let pixel = try XCTUnwrap(context.data)
        return (0..<3).map { pixel.load(fromByteOffset: $0, as: UInt8.self) }
    }

    private func decoded(_ data: Data, url: String = "r2://agentsplit-receipts/receipts/syn.pdf") async -> PDFReceipt? {
        guard case .pdf(let receipt) = await ReceiptPreview.decode(data, url: url) else { return nil }
        return receipt
    }

    func testAThumbnailShowsTheFirstPageAndTheCountOfPages() async throws {
        for (pages, label) in [([UIColor.red], "PDF receipt"), ([.red, .blue], "PDF receipt, 2 pages")] {
            let data = pdf(pages)
            let decoded = await decoded(data)
            let receipt = try XCTUnwrap(decoded)
            XCTAssertEqual(receipt.pageCount, pages.count)
            XCTAssertEqual(receipt.data, data, "The viewer and the share sheet get the file as the server sent it")
            XCTAssertEqual(ReceiptPreview.pdf(receipt).label, label)
            let thumbnail = try XCTUnwrap(receipt.thumbnail)
            XCTAssertGreaterThan(thumbnail.size.width, 0)
            XCTAssertLessThanOrEqual(thumbnail.size.width, PDFReceipt.thumbnailSize.width)
            XCTAssertLessThanOrEqual(thumbnail.size.height, PDFReceipt.thumbnailSize.height)
            // The first page is red, and the second is blue.
            let color = try average(thumbnail)
            XCTAssertGreaterThan(color[0], 180, "\(color)")
            XCTAssertLessThan(color[2], 80, "\(color)")
        }
    }

    func testBytesThatAreNotAPDFGiveNoPreview() async {
        let png = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { $0.fill(CGRect(x: 0, y: 0, width: 2, height: 2)) }
        for data in [Data(), Data("not a document".utf8), Data("%PDF-1.7\n".utf8), png] {
            let preview = await ReceiptPreview.decode(data, url: "r2://agentsplit-receipts/receipts/syn.pdf")
            XCTAssertNil(preview, "\(data.count) bytes")
        }
    }

    func testAPhotoStillDecodesAndABrokenOneGivesNoPreview() async {
        let png = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { $0.fill(CGRect(x: 0, y: 0, width: 2, height: 2)) }
        let url = "r2://agentsplit-receipts/receipts/syn.png"
        guard case .photo = await ReceiptPreview.decode(png, url: url) else { return XCTFail("The photo did not decode") }
        for data in [Data(), Data("not an image".utf8)] {
            let preview = await ReceiptPreview.decode(data, url: url)
            XCTAssertNil(preview)
        }
    }

    /// The extension of the stored key decides, as in isPdfReceiptUrl on the web.
    func testTheStoredURLNamesAPDF() {
        for url in ["r2://agentsplit-receipts/receipts/a.pdf", "https://storage.example/bucket/A.PDF", "receipts/a.pdf?x=1", "receipts/a.pdf#page=2"] {
            XCTAssertTrue(ReceiptFile.isPDF(url), url)
        }
        for url in ["r2://agentsplit-receipts/receipts/a.jpg", "receipts/a.png?name=b.pdf", "receipts/pdf", ""] {
            XCTAssertFalse(ReceiptFile.isPDF(url), url)
        }
    }
}

/// Attaching a PDF to a draft: the limits, the upload, and the draft that names it.
@MainActor final class ReceiptUploadTests: XCTestCase {
    private let base = URL(string: "http://localhost:8790")!
    private let accepted = ReceiptServer.Answer(status: 200, body: #"{"id":"syn-receipt-2","url":"r2://agentsplit-receipts/receipts/syn-receipt-2.pdf","width":1,"height":1}"#)
    private var client: Client!
    private var folder: URL!

    override func setUp() async throws {
        ReceiptServer.requests = []
        ReceiptServer.answer = accepted
        ReceiptServer.gate = nil
        client = Client(base: base, cookie: "better-auth.session_token=test", protocols: [ReceiptServer.self])
        folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try FileManager.default.removeItem(at: folder)
    }

    private func file(_ data: Data) throws -> URL {
        let url = folder.appending(path: UUID().uuidString + ".pdf")
        try data.write(to: url)
        return url
    }

    /// The Failure that an upload ends with.
    private func refusal(file: StaticString = #filePath, line: UInt = #line) async throws -> Failure {
        do {
            _ = try await client.uploadReceipt(Data("%PDF".utf8), groupId: "syn-household")
        } catch let failure as Failure {
            return failure
        }
        XCTFail("The upload went through", file: file, line: line)
        throw URLError(.unknown)
    }

    /// The server reads `groupId` and `file` from the form, and takes the session only from the app's own origin.
    func testAnUploadSendsTheFormWithTheSession() async throws {
        // Bytes that are not UTF-8, as a real PDF has.
        let bytes = Data("%PDF-1.7\r\n".utf8) + Data([0xE2, 0xE3, 0xCF, 0xD3, 0x00, 0x0D, 0x0A])
        let document = try await client.uploadReceipt(bytes, groupId: "syn-household")
        XCTAssertEqual(document, .init(id: "syn-receipt-2", url: "r2://agentsplit-receipts/receipts/syn-receipt-2.pdf", width: 1, height: 1))

        XCTAssertEqual(ReceiptServer.requests.count, 1)
        let request = try XCTUnwrap(ReceiptServer.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "http://localhost:8790/api/receipts")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "better-auth.session_token=test")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "http://localhost:8790")
        XCTAssertEqual(request.value(forHTTPHeaderField: ClientHeaders.platform), "ios")
        XCTAssertEqual(request.value(forHTTPHeaderField: ClientHeaders.version), Config.version)

        let type = try XCTUnwrap(request.value(forHTTPHeaderField: "Content-Type"))
        let prefix = "multipart/form-data; boundary="
        XCTAssertTrue(type.hasPrefix(prefix), type)
        let boundary = String(type.dropFirst(prefix.count))
        XCTAssertFalse(boundary.isEmpty)
        let head = "--\(boundary)\r\nContent-Disposition: form-data; name=\"groupId\"\r\n\r\nsyn-household\r\n"
            + "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"receipt.pdf\"\r\nContent-Type: application/pdf\r\n\r\n"
        XCTAssertEqual(request.httpBody, Data(head.utf8) + bytes + Data("\r\n--\(boundary)--\r\n".utf8))
    }

    /// A refusal shows the server's own text, and one without that text names the status.
    func testARefusedUploadSaysWhatTheServerSaid() async throws {
        var ended = 0
        client.signedOut = { ended += 1 }
        for (status, text) in [(400, "Could not upload receipt. Use a JPEG, PNG, or PDF file up to 5 MiB."), (413, "Receipt must be at most 5 MiB")] {
            ReceiptServer.answer = .init(status: status, body: #"{"error":"\#(text)"}"#)
            let failure = try await refusal()
            XCTAssertEqual(failure, Failure(kind: .refused, message: text, declared: nil))
        }
        ReceiptServer.answer = .init(status: 413, body: "<html>Request Entity Too Large</html>")
        let proxy = try await refusal()
        XCTAssertEqual(proxy, Failure(kind: .refused, message: "Upload failed (413)", declared: nil))
        ReceiptServer.answer = .init(status: 503, body: #"{"error":"Receipt storage is unavailable."}"#)
        let outage = try await refusal()
        XCTAssertEqual(outage, Failure(kind: .unknown, message: "Receipt storage is unavailable.", declared: nil))
        XCTAssertEqual(ended, 0)

        // A session that the server no longer accepts ends here as it does on an RPC call.
        ReceiptServer.answer = .init(status: 401, body: #"{"error":"Authentication required"}"#)
        let signedOut = try await refusal()
        XCTAssertEqual(signedOut.message, "Authentication required")
        XCTAssertTrue(signedOut.signedOut)
        XCTAssertEqual(ended, 1)
    }

    func testAnUploadWithoutAnAnswerSaysSo() async throws {
        ReceiptServer.answer = nil
        let failure = try await refusal()
        XCTAssertEqual(failure, Failure.describe(nil, write: false))
    }

    /// The phone's limits are the server's, and each refuses only what is over it.
    func testTheLimitsAreTheServers() {
        XCTAssertEqual(Limits.receiptBytes, 5 * 1024 * 1024)
        XCTAssertNoThrow(try ReceiptFile.checkSize(Limits.receiptBytes))
        XCTAssertThrowsError(try ReceiptFile.checkSize(Limits.receiptBytes + 1)) {
            XCTAssertEqual($0.localizedDescription, "File too large. The limit is 5 MiB.")
        }
        XCTAssertNoThrow(try ReceiptFile.checkCount(Limits.documentsPerExpense - 1))
        XCTAssertThrowsError(try ReceiptFile.checkCount(Limits.documentsPerExpense)) {
            XCTAssertEqual($0.localizedDescription, "An expense can have up to \(Limits.documentsPerExpense) receipts.")
        }
    }

    func testAFileIsReadUpToTheLimit() async throws {
        let largest = Data(repeating: 0x20, count: Limits.receiptBytes)
        let read = try await ReceiptFile.read(file(largest))
        XCTAssertEqual(read, largest)
        for url in [try file(largest + Data([0x20])), folder.appending(path: "missing.pdf")] {
            do {
                _ = try await ReceiptFile.read(url)
                XCTFail("Read \(url.lastPathComponent)")
            } catch {}
        }
    }

    /// A cloud provider can hold a file and never answer. The editor is locked while it reads, so the read must end by itself.
    func testAFileThatNeverOpensEndsTheRead() async throws {
        let url = try file(pdf([.white]))
        let held = expectation(description: "Another app holds the file")
        let release = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            NSFileCoordinator().coordinate(writingItemAt: url, options: [], error: nil) { _ in
                held.fulfill()
                // Let go later in any case, so a failure cannot hold the test for long.
                _ = release.wait(timeout: .now() + 15)
            }
        }
        await fulfillment(of: [held], timeout: 10)
        let start = ContinuousClock.now
        do {
            _ = try await ReceiptFile.read(url, timeout: .seconds(1))
            XCTFail("Read a file that its owner still holds")
        } catch {
            XCTAssertEqual(error.localizedDescription, "The file did not open. Save it to this iPhone in the Files app, then try again.")
        }
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(10))
        release.signal()
        // The next try reads the file that its owner let go.
        let read = try await ReceiptFile.read(url)
        XCTAssertEqual(read, try Data(contentsOf: url))
    }

    /// The editor locks Save and Cancel while the write is busy, so a draft cannot be saved without the receipt that still uploads.
    func testAnUploadKeepsItsWriteBusyUntilItEnds() async throws {
        let gate = DispatchSemaphore(value: 0)
        ReceiptServer.gate = gate
        // Open the gate later in any case, so a failure cannot hold the test for long.
        DispatchQueue.global().asyncAfter(deadline: .now() + 30) { gate.signal() }
        let write = EntryWrite(groupId: "syn-household", entry: .create(expenseId: "syn-new"))
        let url = try file(pdf([.white]))
        let client = try XCTUnwrap(client)
        let upload = Task { await write.attach(.success(url), attached: 0, client: client) }
        for _ in 0..<300 where ReceiptServer.requests.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(ReceiptServer.requests.count, 1, "The upload never reached the server")
        XCTAssertEqual(write.upload, .running)
        XCTAssertTrue(write.busy)
        // A second choice waits for its own turn, and does not replace the one that runs.
        let second = await write.attach(.success(url), attached: 0, client: client)
        XCTAssertNil(second)
        XCTAssertEqual(write.upload, .running)
        gate.signal()
        let document = await upload.value
        XCTAssertEqual(document?.id, "syn-receipt-2")
        XCTAssertEqual(write.upload, .idle)
        XCTAssertFalse(write.busy)
        XCTAssertEqual(ReceiptServer.requests.count, 1)
    }

    /// A file that breaks a limit never reaches the server. Each failure shows its reason and leaves the editor open for another try.
    func testAFailedAttachmentSaysWhyAndFreesTheEditor() async throws {
        let write = EntryWrite(groupId: "syn-household", entry: .create(expenseId: "syn-new"))
        let small = try file(pdf([.white]))
        let large = try file(Data(repeating: 0x20, count: Limits.receiptBytes + 1))

        let full = await write.attach(.success(small), attached: Limits.documentsPerExpense, client: client)
        XCTAssertNil(full)
        XCTAssertEqual(write.upload, .failed("An expense can have up to \(Limits.documentsPerExpense) receipts."))
        let tooLarge = await write.attach(.success(large), attached: 0, client: client)
        XCTAssertNil(tooLarge)
        XCTAssertEqual(write.upload, .failed("File too large. The limit is 5 MiB."))
        XCTAssertEqual(ReceiptServer.requests.count, 0)

        ReceiptServer.answer = .init(status: 400, body: #"{"error":"Use another file."}"#)
        let refused = await write.attach(.success(small), attached: 0, client: client)
        XCTAssertNil(refused)
        XCTAssertEqual(write.upload, .failed("Use another file."))
        XCTAssertFalse(write.busy)

        ReceiptServer.answer = accepted
        let document = await write.attach(.success(small), attached: 0, client: client)
        XCTAssertEqual(document?.id, "syn-receipt-2")
        XCTAssertEqual(write.upload, .idle)
    }

    /// A draft names the receipts that it shows, and a receipt that was deleted for good leaves it only by Remove.
    func testTheDraftSavesTheReceiptsThatItShows() throws {
        let people: [Api.Participant] = [.init(id: "a", name: "Ana"), .init(id: "b", name: "Ben")]
        let kept = Bridge.FormDocument(id: "syn-kept", url: "r2://agentsplit-receipts/receipts/syn-kept.pdf", width: 1, height: 1)
        let deleted = Bridge.FormDocument(id: "syn-gone", url: "r2://agentsplit-receipts/receipts/syn-gone.jpg", width: 600, height: 800,
                                          deleted: .init(by: "Ana", at: "2026-12-01T00:00:00.000Z"))
        var state = try Ledger.run(Bridge.Calls.NewExpense.self, .init(groupId: "receipts-\(UUID().uuidString)", people: people, viewer: "a", defaultCurrency: .usd))
        func edit(_ change: Bridge.FormEdit) throws { state = try Ledger.run(Bridge.Calls.Edit.self, .init(state: state, people: people, edit: change)) }
        func saved() throws -> [String]? {
            let result = try Ledger.run(Bridge.Calls.Evaluate.self, .init(state: state, people: people, viewer: "a", documents: state.documents, separator: "."))
            return result.input?.documents?.map(\.id)
        }
        try edit(.fields(.init(fields: .init(title: "Dinner"))))
        try edit(.amount(.init(amount: "10.00")))
        try edit(.fields(.init(fields: .init(documents: [deleted, kept]))))
        XCTAssertEqual(state.documents, [deleted, kept])
        XCTAssertEqual(try saved(), ["syn-gone", "syn-kept"])
        try edit(.fields(.init(fields: .init(documents: state.documents.filter { $0.id != deleted.id }))))
        XCTAssertEqual(try saved(), ["syn-kept"])
    }

    /// A receipt of a draft loads from the path that the server gives a saved one, with every character of its URL kept.
    func testADraftsReceiptLoadsThroughTheServer() throws {
        let stored = "https://storage.example/bucket/document a+b&c=d.pdf"
        let draft = Bridge.FormDocument(id: "syn-draft", url: stored, width: 1, height: 1)
        let source = try XCTUnwrap(Receipt.source(draft.shown(groupId: "syn-household"), base: base))
        XCTAssertTrue(source.absoluteString.hasPrefix("http://localhost:8790/api/receipts?groupId=syn-household&url="), source.absoluteString)
        XCTAssertFalse(source.absoluteString.contains("+"), "The server reads a plus sign as a space")
        XCTAssertEqual(URLComponents(url: source, resolvingAgainstBaseURL: false)?.queryItems, [.init(name: "groupId", value: "syn-household"), .init(name: "url", value: stored)])
    }
}
