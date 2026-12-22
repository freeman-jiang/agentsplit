import CoreTransferable
import PDFKit
import UIKit
import UniformTypeIdentifiers

/// What a tile and the full-screen view show of a receipt's bytes.
enum ReceiptPreview: Sendable {
    case photo(UIImage)
    case pdf(PDFReceipt)

    /// Decodes the bytes of the receipt at `url`, off the main actor, because drawing a PDF page takes
    /// time. nil: the bytes are not what the URL names, so the tile says so and does not wait.
    static func decode(_ data: Data, url: String) async -> ReceiptPreview? {
        ReceiptFile.isPDF(url) ? PDFReceipt(data).map(ReceiptPreview.pdf) : UIImage(data: data).map(ReceiptPreview.photo)
    }

    /// What VoiceOver reads for the tile.
    var label: String {
        switch self {
        case .photo: "Receipt"
        case .pdf(let pdf): pdf.pageCount > 1 ? "PDF receipt, \(pdf.pageCount) pages" : "PDF receipt"
        }
    }
}

/// A PDF receipt: its bytes, its first page as a thumbnail, and its number of pages.
/// PDFDocument is not Sendable, so the bytes cross to the main actor and the viewer opens its own document.
struct PDFReceipt: Sendable {
    /// Twice the size of a tile (Receipt.size), so the page is sharp on a Retina screen.
    static let thumbnailSize = CGSize(width: 240, height: 320)

    let data: Data
    /// nil while a password locks the file: its pages cannot be drawn, but the file can still be opened and shared.
    let thumbnail: UIImage?
    let pageCount: Int

    /// nil when the bytes are not a PDF with at least one page.
    init?(_ data: Data) {
        guard let document = PDFDocument(data: data) else { return nil }
        if document.isLocked {
            thumbnail = nil
        } else {
            // page(at:) raises an exception that Swift cannot catch when the document has no page.
            guard document.pageCount > 0, let page = document.page(at: 0) else { return nil }
            thumbnail = page.thumbnail(of: Self.thumbnailSize, for: .mediaBox)
        }
        self.data = data
        pageCount = document.pageCount
    }
}

/// The share sheet saves or sends the file under the name that the server gives a download.
extension PDFReceipt: Transferable {
    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .pdf) { $0.data }.suggestedFileName("receipt.pdf")
    }
}
