import PDFKit
import SwiftUI

/// One receipt as a tile, read with the session: a photo, or the first page of a PDF. A tap opens it full screen.
struct Receipt: View {
    static let size = CGSize(width: 120, height: 160)

    let document: Api.ExpenseDocument
    @Environment(AppState.self) private var app
    @State private var read = Read.loading
    @State private var full = false

    private enum Read { case loading, shown(ReceiptPreview), failed }

    /// Where the receipt loads from: the server's downloadUrl, as the web's receiptDownloadPath. `url` is a storage pointer.
    static func source(_ document: Api.ExpenseDocument, base: URL) -> URL? {
        URL(string: document.downloadUrl, relativeTo: base)?.absoluteURL
    }

    var body: some View {
        Group {
            if document.deleted != nil {
                Label("Receipt deleted", systemImage: "doc.badge.ellipsis").font(.sans(.caption)).foregroundStyle(Color.muted)
            } else {
                switch read {
                case .loading:
                    ProgressView()
                case .shown(let preview):
                    // Plain, because a form row gives a tap on it to every button of another style.
                    Button { full = true } label: { ReceiptThumbnail(preview: preview) }
                        .buttonStyle(.plain)
                        .accessibilityLabel(preview.label).accessibilityIdentifier("receipt-" + document.id)
                case .failed:
                    Label("Could not load the receipt.", systemImage: "exclamationmark.triangle").font(.sans(.caption))
                }
            }
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .clipShape(RoundedRectangle(cornerRadius: 12)).background(Color.wash, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.rule, lineWidth: 1))
        .task { await load() }
        .fullScreenCover(isPresented: $full) {
            if case .shown(let preview) = read { ReceiptViewer(preview: preview) }
        }
    }

    private func load() async {
        guard document.deleted == nil else { return }
        if case .shown = read { return }
        read = .loading
        guard let url = Self.source(document, base: app.client.base), let data = try? await app.client.receipt(url),
              let preview = await ReceiptPreview.decode(data, url: document.url) else {
            // A tile that scrolled away cancels its read, and reads again when it comes back.
            if !Task.isCancelled { read = .failed }
            return
        }
        read = .shown(preview)
    }
}

/// The picture of a tile. A photo fills it, and a PDF shows its whole first page with its page count.
private struct ReceiptThumbnail: View {
    let preview: ReceiptPreview

    var body: some View {
        Group {
            switch preview {
            case .photo(let image):
                Image(uiImage: image).resizable().scaledToFill()
            case .pdf(let pdf):
                if let page = pdf.thumbnail {
                    Image(uiImage: page).resizable().scaledToFit()
                } else {
                    Image(systemName: "lock.doc").font(.sans(.title)).foregroundStyle(Color.muted)
                }
            }
        }
        .frame(width: Receipt.size.width, height: Receipt.size.height)
        .overlay(alignment: .bottom) {
            if case .pdf(let pdf) = preview {
                HStack(spacing: 4) {
                    badge("PDF")
                    Spacer(minLength: 0)
                    if pdf.pageCount > 1 { badge("\(pdf.pageCount) pages") }
                }.padding(6)
            }
        }
        // A photo that fills the tile is larger than it, and would take the taps of its neighbors.
        .contentShape(Rectangle())
    }

    private func badge(_ text: String) -> some View {
        Text(text).font(.sans(.caption2, .semibold)).lineLimit(1).minimumScaleFactor(0.6)
            .padding(.horizontal, 6).padding(.vertical, 3).background(.thinMaterial, in: Capsule())
    }
}

/// A receipt full screen. A PDF scrolls through its pages, zooms with a pinch, and can be shared or saved.
private struct ReceiptViewer: View {
    let preview: ReceiptPreview
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                switch preview {
                case .photo(let image):
                    Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
                case .pdf(let pdf):
                    PDFPages(data: pdf.data).ignoresSafeArea(edges: .bottom)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            // Inside the stack: a toolbar outside it has no bar to show its buttons in.
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                if case .pdf(let pdf) = preview {
                    ToolbarItem(placement: .primaryAction) {
                        ShareLink(item: pdf, preview: SharePreview("Receipt")).accessibilityIdentifier("shareReceipt")
                    }
                }
            }
        }
    }
}

/// PDFKit's own view of a document, one page under the other at the width of the screen.
private struct PDFPages: UIViewRepresentable {
    let data: Data

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        // A minimum or maximum scale of its own would turn this off (PDFView.h).
        view.autoScales = true
        view.document = PDFDocument(data: data)
        view.accessibilityIdentifier = "pdfPages"
        return view
    }

    func updateUIView(_ view: PDFView, context: Context) {}
}
