// A scanned PDF's text by Apple Vision, rendered and read in memory (PLAN, "Reading at home").
// One process, one page at a time; run several. Build: swiftc -O scan-text.swift -o scan-text
//   scan-text [dpi]   reads "path<TAB>maxPages" a line; answers one JSON line each:
//   {"pages": n, "read": m, "text": pages joined by form feeds} or {"error": why}
import CoreGraphics
import Foundation
import Vision

let dpi = CommandLine.arguments.count > 1 ? Double(CommandLine.arguments[1])! : 300
/// Longest side in pixels: a poster at 300 dpi would take gigabytes.
let maxSide = 5000.0
let grey = CGColorSpaceCreateDeviceGray()

func image(_ page: CGPDFPage) -> CGImage? {
  let box = page.getBoxRect(.cropBox)
  let turned = page.rotationAngle % 180 != 0
  let w = turned ? box.height : box.width, h = turned ? box.width : box.height
  guard w > 1, h > 1 else { return nil }
  let k = min(dpi / 72, maxSide / Double(max(w, h)))
  let pw = Int((Double(w) * k).rounded()), ph = Int((Double(h) * k).rounded())
  guard let c = CGContext(data: nil, width: pw, height: ph, bitsPerComponent: 8, bytesPerRow: 0, space: grey, bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return nil }
  c.setFillColor(gray: 1, alpha: 1)
  c.fill(CGRect(x: 0, y: 0, width: pw, height: ph))
  c.interpolationQuality = .high
  c.scaleBy(x: k, y: k)
  // Places the crop box at the origin with the page's own rotation; at scale 1, so it never shrinks the page.
  c.concatenate(page.getDrawingTransform(.cropBox, rect: CGRect(x: 0, y: 0, width: w, height: h), rotate: 0, preserveAspectRatio: true))
  c.drawPDFPage(page)
  return c.makeImage()
}

func read(_ img: CGImage) throws -> String {
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate
  req.usesLanguageCorrection = true
  req.recognitionLanguages = ["en-US"]
  try VNImageRequestHandler(cgImage: img, options: [:]).perform([req])
  return (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
}

func answer(_ o: [String: Any]) {
  FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: o))
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

while let line = readLine() {
  let f = line.split(separator: "\t")
  let limit = f.count > 1 ? Int(f[1])! : Int.max
  guard let doc = CGPDFDocument(URL(fileURLWithPath: String(f[0])) as CFURL) else { answer(["error": "not a PDF this reader opens"]); continue }
  if doc.isEncrypted && !doc.unlockWithPassword("") { answer(["error": "locked by a password"]); continue }
  var out: [String] = []
  var bad = 0
  for n in 1...max(1, min(doc.numberOfPages, limit)) {
    autoreleasepool {
      guard let p = doc.page(at: n), let img = image(p), let t = try? read(img) else { bad += 1; out.append(""); return }
      out.append(t)
    }
  }
  answer(["pages": doc.numberOfPages, "read": out.count - bad, "text": out.joined(separator: "\u{0C}")])
}
