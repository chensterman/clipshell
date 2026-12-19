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

func faces(in image: CGImage) throws -> [[String: Any]] {
    let (scaled, scale) = downscale(image, maxEdge: 960)
    let request = VNDetectFaceLandmarksRequest()
    let handler = VNImageRequestHandler(cgImage: scaled, options: [:])
    try handler.perform([request])
    let observations = request.results ?? []
    var boxes: [[String: Any]] = []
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
        var box: [String: Any] = ["x": x, "y": y, "w": w, "h": h]
        if let contour = outline(observation, scaled: scaled, scale: scale, image: image) {
            box["contour"] = contour
        }
        boxes.append(box)
    }
    return boxes
}

/// Face contour from the left temple, around the chin, to the right temple, closed across the forehead.
func outline(_ observation: VNFaceObservation, scaled: CGImage, scale: CGFloat, image: CGImage) -> [[String: Int]]? {
    guard let region = observation.landmarks?.faceContour, region.pointCount >= 3 else { return nil }
    let size = CGSize(width: scaled.width, height: scaled.height)
    var points = region.pointsInImage(imageSize: size).map { point in
        CGPoint(x: point.x * scale, y: (CGFloat(scaled.height) - point.y) * scale)
    }
    if points.count >= 2, points[0].x > points[points.count - 1].x {
        points.reverse()
    }
    let rect = observation.boundingBox
    let top = (1 - rect.maxY) * CGFloat(scaled.height) * scale
    let left = points[0]
    let right = points[points.count - 1]
    points.append(CGPoint(x: right.x, y: top))
    points.append(CGPoint(x: (left.x + right.x) / 2, y: top))
    points.append(CGPoint(x: left.x, y: top))
    let cx = points.map(\.x).reduce(0, +) / CGFloat(points.count)
    let cy = points.map(\.y).reduce(0, +) / CGFloat(points.count)
    return points.map { point in
        let x = cx + (point.x - cx) * 1.08
        let y = cy + (point.y - cy) * 1.08
        return [
            "x": max(0, min(image.width - 1, Int(x.rounded()))),
            "y": max(0, min(image.height - 1, Int(y.rounded()))),
        ]
    }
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
