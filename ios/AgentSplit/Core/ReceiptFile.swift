import Foundation

/// The rules of a receipt file on the phone: which stored receipts are PDFs, which files a draft
/// takes, and the upload's multipart form. The limits are the server's (Limits in Contract.swift).
enum ReceiptFile {
    /// Whether a stored receipt URL names a PDF. The extension of its key decides, as in
    /// isPdfReceiptUrl (src/shared/vocabulary.ts).
    static func isPDF(_ url: String) -> Bool {
        url.prefix { $0 != "?" && $0 != "#" }.lowercased().hasSuffix(".pdf")
    }

    /// Throws when an expense that has `attached` receipts takes no more.
    static func checkCount(_ attached: Int) throws {
        guard attached < Limits.documentsPerExpense else {
            throw Failure(kind: .refused, message: "An expense can have up to \(Limits.documentsPerExpense) receipts.", declared: nil)
        }
    }

    /// Throws when a file of `bytes` is larger than the server takes.
    static func checkSize(_ bytes: Int) throws {
        guard bytes <= Limits.receiptBytes else {
            throw Failure(kind: .refused, message: "File too large. The limit is \(Limits.receiptBytes / (1024 * 1024)) MiB.", declared: nil)
        }
    }

    /// Reads a file that a person chose, off the main actor. A file larger than the limit throws,
    /// and only the first byte over the limit is read.
    static func read(_ url: URL) async throws -> Data {
        // A file outside the app opens only inside its security scope. A file of the app has none.
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        var refused: NSError?
        var result = Result<Data, any Error>.failure(CocoaError(.fileReadUnknown))
        // Another app or iCloud owns the file, so the read waits for its writers.
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &refused) { file in
            result = Result {
                let handle = try FileHandle(forReadingFrom: file)
                defer { try? handle.close() }
                return try handle.read(upToCount: Limits.receiptBytes + 1) ?? Data()
            }
        }
        if let refused { throw refused }
        let data = try result.get()
        try checkSize(data.count)
        return data
    }

    /// The multipart body of POST /api/receipts: `groupId` and `file`. The server ignores the file's
    /// name, so the form carries a fixed one and not the name on the phone.
    static func form(_ pdf: Data, groupId: String, boundary: String) -> Data {
        var body = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"groupId\"\r\n\r\n\(groupId)\r\n".utf8)
        body += Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"receipt.pdf\"\r\nContent-Type: application/pdf\r\n\r\n".utf8)
        body += pdf
        body += Data("\r\n--\(boundary)--\r\n".utf8)
        return body
    }
}

extension Bridge.FormDocument {
    /// The receipt of a draft as a tile shows it. Only a saved receipt has a downloadUrl, so this
    /// builds the same path from the group and the stored URL (receiptDownloadPath in src/shared/paths.ts).
    func shown(groupId: String) -> Api.ExpenseDocument {
        var query = URLComponents()
        query.queryItems = [.init(name: "groupId", value: groupId), .init(name: "url", value: url)]
        // URLComponents keeps a plus sign, which the server reads as a space.
        let encoded = (query.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
        return Api.ExpenseDocument(id: id, url: url, width: width, height: height, downloadUrl: "/api/receipts?" + encoded, deleted: deleted)
    }
}
