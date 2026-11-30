// PDFKit helper for bin/pdf-read: dumps what poppler's command-line tools cannot.
//
//   pdfkit <file.pdf>
//
// Prints one JSON object to stdout:
//   {"pages": N,
//    "labels": ["A1", ...],                        one per page, PDFKit's page label
//    "outline": [{"title": ..., "depth": 0, "page": 12}, ...],   page is 1-based or null
//    "text": ["...", ...]}                         one per page, PDFKit's page text
//
// PDFKit's text keeps narrow sidebar words whole where pdftotext scrambles them,
// so pdf-read uses it for search. Its line order interleaves columns, so reading
// text comes from pdftotext instead.

import Foundation
import PDFKit

let args = CommandLine.arguments
guard args.count == 2 else {
    FileHandle.standardError.write("usage: pdfkit <file.pdf>\n".data(using: .utf8)!)
    exit(2)
}
guard let doc = PDFDocument(url: URL(fileURLWithPath: args[1])) else {
    FileHandle.standardError.write("pdfkit: cannot open \(args[1])\n".data(using: .utf8)!)
    exit(1)
}

var labels: [String] = []
var text: [String] = []
for i in 0..<doc.pageCount {
    let page = doc.page(at: i)
    labels.append(page?.label ?? String(i + 1))
    text.append(page?.string ?? "")
}

var outline: [[String: Any]] = []
func walk(_ node: PDFOutline, _ depth: Int) {
    for j in 0..<node.numberOfChildren {
        guard let child = node.child(at: j) else { continue }
        var entry: [String: Any] = ["title": child.label ?? "", "depth": depth]
        if let p = child.destination?.page {
            entry["page"] = doc.index(for: p) + 1
        } else {
            entry["page"] = NSNull()
        }
        outline.append(entry)
        walk(child, depth + 1)
    }
}
if let root = doc.outlineRoot { walk(root, 0) }

let out: [String: Any] = ["pages": doc.pageCount, "labels": labels, "outline": outline, "text": text]
let data = try JSONSerialization.data(withJSONObject: out, options: [])
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write("\n".data(using: .utf8)!)
