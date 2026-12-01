import CoreImage
import CoreVideo
import FishjamClient
import ImageIO
import SwiftUI
import Vision
import WebRTC

enum CameraFilter: String, CaseIterable {
    case blur
    case grayscale
    case sepia

    var label: String {
        switch self {
        case .blur:
            return "Blur background"
        case .grayscale:
            return "Grayscale"
        case .sepia:
            return "Sepia"
        }
    }

    var identifier: String {
        "filter-\(rawValue)"
    }
}

extension JoinView {
    var filterButtons: [AnyView] {
        [AnyView(filterButton(title: "No filter", identifier: "filter-none", filter: nil))]
            + CameraFilter.allCases.map { filter in
                AnyView(filterButton(title: filter.label, identifier: filter.identifier, filter: filter))
            }
    }

    @ViewBuilder
    func filterButton(title: String, identifier: String, filter: CameraFilter?) -> some View {
        if cameraFilter == filter {
            prominentButton(title, identifier: identifier) {
                selectFilter(filter)
            }
        } else {
            Button(title) {
                selectFilter(filter)
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier(identifier)
        }
    }

    /// Sets the camera filter. It applies to the open camera now, and to later camera starts.
    func selectFilter(_ filter: CameraFilter?) {
        notice = ""
        Task {
            do {
                try await client.setCameraTrackMiddleware(
                    filter.map { cameraFilterMiddleware(client: client, filter: $0) }
                )
                cameraFilter = filter
            } catch {
                notice = error.localizedDescription
            }
        }
    }
}

/// Builds the middleware that filters each camera frame before it is published.
/// The middleware captures `client` weakly, so the client can be released.
func cameraFilterMiddleware(client: FishjamClient, filter: CameraFilter) -> TrackMiddleware {
    { [weak client] camera in
        guard let client else { return MiddlewareResult(track: camera) }
        let forward = client.createCustomVideoTrack()
        let processor = CameraFilterProcessor(filter: filter, forward: forward)
        camera.add(processor)
        return MiddlewareResult(track: forward.track) {
            processor.stop(camera: camera)
        }
    }
}

/// Receives camera frames, filters them, and forwards the result to a `ForwardVideoTrack`.
/// Frames that arrive while the previous one is still being filtered are dropped.
final class CameraFilterProcessor: NSObject, RTCVideoRenderer {
    private let filter: CameraFilter
    private let forward: ForwardVideoTrack
    private let queue = DispatchQueue(label: "io.fishjam.example.camera-filter")
    private let context = CIContext()
    private let lock = NSLock()
    private var busy = false

    init(filter: CameraFilter, forward: ForwardVideoTrack) {
        self.filter = filter
        self.forward = forward
    }

    func setSize(_ size: CGSize) {}

    func renderFrame(_ frame: RTCVideoFrame?) {
        guard let frame, let source = frame.buffer as? RTCCVPixelBuffer else { return }
        guard startFrame() else { return }
        let pixelBuffer = source.pixelBuffer
        let rotation = frame.rotation
        queue.async { [weak self] in
            self?.process(pixelBuffer, rotation: rotation)
            self?.finishFrame()
        }
    }

    /// Removes this processor from the camera and ends the forwarded track.
    func stop(camera: VideoTrack) {
        camera.remove(self)
        forward.stop()
    }

    private func startFrame() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if busy { return false }
        busy = true
        return true
    }

    private func finishFrame() {
        lock.lock()
        busy = false
        lock.unlock()
    }

    private func process(_ input: CVPixelBuffer, rotation: RTCVideoRotation) {
        let orientation = Self.orientation(for: rotation)
        let image = CIImage(cvPixelBuffer: input).oriented(orientation)
        let output = filtered(image, input: input, orientation: orientation)
        guard let buffer = makeBuffer(size: output.extent.size) else { return }
        context.render(output, to: buffer)
        let forward = forward
        DispatchQueue.main.async {
            forward.forwardFrame(buffer: buffer)
        }
    }

    private func filtered(_ image: CIImage, input: CVPixelBuffer, orientation: CGImagePropertyOrientation) -> CIImage {
        switch filter {
        case .grayscale:
            return image.applyingFilter("CIPhotoEffectMono")
        case .sepia:
            return image.applyingFilter("CISepiaTone", parameters: [kCIInputIntensityKey: 1.0])
        case .blur:
            guard let mask = personMask(for: input, orientation: orientation) else { return image }
            return blurBackground(image, mask: mask)
        }
    }

    /// Returns a mask that is white where a person is. Vision returns nil when it cannot find one.
    private func personMask(for buffer: CVPixelBuffer, orientation: CGImagePropertyOrientation) -> CIImage? {
        let request = VNGeneratePersonSegmentationRequest()
        request.qualityLevel = .balanced
        request.outputPixelFormat = kCVPixelFormatType_OneComponent8
        let handler = VNImageRequestHandler(cvPixelBuffer: buffer, orientation: orientation, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return nil
        }
        guard let mask = request.results?.first?.pixelBuffer else { return nil }
        return CIImage(cvPixelBuffer: mask)
    }

    /// Keeps the person sharp and blurs everything else.
    private func blurBackground(_ image: CIImage, mask: CIImage) -> CIImage {
        let extent = image.extent
        let blurred = image
            .clampedToExtent()
            .applyingGaussianBlur(sigma: 10)
            .cropped(to: extent)
        let scale = CGAffineTransform(
            scaleX: extent.width / mask.extent.width,
            y: extent.height / mask.extent.height
        )
        return image.applyingFilter("CIBlendWithMask", parameters: [
            kCIInputBackgroundImageKey: blurred,
            kCIInputMaskImageKey: mask.transformed(by: scale)
        ]).cropped(to: extent)
    }

    private func makeBuffer(size: CGSize) -> CVPixelBuffer? {
        var buffer: CVPixelBuffer?
        let attributes: [String: Any] = [
            kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any]
        ]
        CVPixelBufferCreate(
            kCFAllocatorDefault,
            Int(size.width),
            Int(size.height),
            kCVPixelFormatType_32BGRA,
            attributes as CFDictionary,
            &buffer
        )
        return buffer
    }

    private static func orientation(for rotation: RTCVideoRotation) -> CGImagePropertyOrientation {
        switch rotation {
        case ._90:
            return .right
        case ._180:
            return .down
        case ._270:
            return .left
        default:
            return .up
        }
    }
}
