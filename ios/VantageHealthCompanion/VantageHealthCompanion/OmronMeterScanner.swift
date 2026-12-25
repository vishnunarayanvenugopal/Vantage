import Foundation
import UIKit
import Vision

struct OmronParsedReading: Equatable {
    var systolic: Int
    var diastolic: Int
    var pulse: Int?
}

enum OmronMeterScanner {
    /// Extracts stacked 7-segment integers (SYS, DIA, optional PULSE) from a digital BP monitor image using on-device Apple Vision OCR.
    static func recognize(from image: UIImage) async -> OmronParsedReading? {
        guard let cgImage = image.cgImage else { return nil }
        return await withCheckedContinuation { cont in
            let req = VNRecognizeTextRequest { request, _ in
                guard let observations = request.results as? [VNRecognizedTextObservation] else {
                    cont.resume(returning: nil)
                    return
                }
                // Vision normalized coordinates have origin at bottom-left -> sort descending by midY (top to bottom)
                var detected: [(y: CGFloat, value: Int)] = []
                for obs in observations {
                    guard let topText = obs.topCandidates(1).first?.string else { continue }
                    let numbers = extractCandidateIntegers(from: topText)
                    for num in numbers {
                        detected.append((obs.boundingBox.midY, num))
                    }
                }
                detected.sort { $0.y > $1.y }
                cont.resume(returning: matchStackedBpNumbers(detected.map(\.value)))
            }
            req.recognitionLevel = .accurate
            req.usesLanguageCorrection = false
            let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
            do {
                try handler.perform([req])
            } catch {
                cont.resume(returning: nil)
            }
        }
    }

    static func extractCandidateIntegers(from text: String) -> [Int] {
        // Common 7-segment OCR substitutions (O->0, I/l->1, S->5 if adjacent to digits)
        let normalized = text
            .replacingOccurrences(of: "O", with: "0")
            .replacingOccurrences(of: "o", with: "0")
        let pattern = #"\b\d{2,3}\b"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
        let ns = normalized as NSString
        let matches = regex.matches(in: normalized, range: NSRange(location: 0, length: ns.length))
        return matches.compactMap { Int(ns.substring(with: $0.range)) }
    }

    static func matchStackedBpNumbers(_ values: [Int]) -> OmronParsedReading? {
        let plausible = values.filter { (35...260).contains($0) }
        guard plausible.count >= 2 else { return nil }
        for i in 0..<(plausible.count - 1) {
            let sys = plausible[i]
            let dia = plausible[i + 1]
            if (80...250).contains(sys), (40...150).contains(dia), dia < sys {
                var pulse: Int? = nil
                if i + 2 < plausible.count, (35...200).contains(plausible[i + 2]) {
                    pulse = plausible[i + 2]
                }
                return OmronParsedReading(systolic: sys, diastolic: dia, pulse: pulse)
            }
        }
        return nil
    }
}
