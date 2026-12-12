import AVFoundation
import CoreGraphics
import Foundation
import Vision

struct DetectorError: Error, CustomStringConvertible {
    let description: String
}

let arguments = CommandLine.arguments
guard arguments.count == 3, let interval = Int(arguments[2]), interval > 0 else {
    fputs("usage: detect_faces <video> <interval-ms>\n", stderr)
    exit(2)
}

let asset = AVURLAsset(url: URL(fileURLWithPath: arguments[1]))
let finished = DispatchSemaphore(value: 0)
var exitCode: Int32 = 0

Task {
    defer { finished.signal() }
    do {
        try await detect(asset: asset, intervalMs: interval)
    } catch {
        fputs("\(error)\n", stderr)
        exitCode = 1
    }
}

while finished.wait(timeout: .now()) == .timedOut {
    RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
}
exit(exitCode)

func detect(asset: AVURLAsset, intervalMs: Int) async throws {
    let duration = try await asset.load(.duration)
    let seconds = CMTimeGetSeconds(duration)
    guard seconds.isFinite, seconds > 0 else {
        throw DetectorError(description: "Video has no duration.")
    }
    let tracks = try await asset.loadTracks(withMediaType: .video)
    guard tracks.first != nil else {
        throw DetectorError(description: "Video has no video stream.")
    }

    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.requestedTimeToleranceBefore = CMTime(seconds: 0.05, preferredTimescale: 600)
    generator.requestedTimeToleranceAfter = CMTime(seconds: 0.05, preferredTimescale: 600)

    let durationMs = Int((seconds * 1000).rounded())
    var times: [Int] = []
    var cursor = 0
    while cursor < durationMs {
        times.append(cursor)
        cursor += intervalMs
    }
    if times.isEmpty {
        times.append(0)
    }

    var width = 0
    var height = 0
    var frames: [[String: Any]] = []
    for timeMs in times {
        let time = CMTime(seconds: Double(timeMs) / 1000, preferredTimescale: 600)
        let (image, _) = try await generator.image(at: time)
        if width == 0 {
            width = image.width
            height = image.height
        }
        let boxes = try faces(in: image)
        frames.append([
            "t": timeMs,
            "boxes": boxes,
        ])
    }

    let payload: [String: Any] = [
        "width": width,
        "height": height,
        "durationMs": durationMs,
        "frames": frames,
    ]
    let data = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
}

func faces(in image: CGImage) throws -> [[String: Int]] {
    let (scaled, scale) = downscale(image, maxEdge: 960)
    let request = VNDetectFaceRectanglesRequest()
    let handler = VNImageRequestHandler(cgImage: scaled, options: [:])
    try handler.perform([request])
    let observations = request.results ?? []
    var boxes: [[String: Int]] = []
    for observation in observations where observation.confidence >= 0.5 {
        let rect = observation.boundingBox
        var x = Int((rect.origin.x * CGFloat(scaled.width) * scale).rounded())
        var y = Int(((1 - rect.maxY) * CGFloat(scaled.height) * scale).rounded())
        var w = Int((rect.width * CGFloat(scaled.width) * scale).rounded())
        var h = Int((rect.height * CGFloat(scaled.height) * scale).rounded())
        x = max(0, min(x, image.width - 1))
        y = max(0, min(y, image.height - 1))
        w = max(0, min(w, image.width - x))
        h = max(0, min(h, image.height - y))
        if w < 8 || h < 8 { continue }
        boxes.append(["x": x, "y": y, "w": w, "h": h])
    }
    return boxes
}

func downscale(_ image: CGImage, maxEdge: Int) -> (CGImage, CGFloat) {
    let edge = max(image.width, image.height)
    if edge <= maxEdge { return (image, 1) }
    let ratio = CGFloat(maxEdge) / CGFloat(edge)
    let width = max(1, Int((CGFloat(image.width) * ratio).rounded()))
    let height = max(1, Int((CGFloat(image.height) * ratio).rounded()))
    guard let context = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return (image, 1)
    }
    context.interpolationQuality = .low
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    guard let scaled = context.makeImage() else { return (image, 1) }
    return (scaled, CGFloat(image.width) / CGFloat(width))
}
