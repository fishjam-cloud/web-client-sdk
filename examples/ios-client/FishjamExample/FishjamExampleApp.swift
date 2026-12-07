import FishjamClient
import SwiftUI
import UIKit

private let fishjamID = FishjamConfig.fishjamId

@main
struct FishjamExampleApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup {
            ExampleHome()
        }
    }
}

private enum ExampleScreen {
    case home
    case room
    case livestream
    case livestreamStreamer
    case voip
}

/// One screen at a time. The room client, and its microphone and camera, exist only
/// while Room is open. A call opens VoIP and removes Room, which releases those tracks.
private struct ExampleHome: View {
    @State private var screen = ExampleScreen.home

    var body: some View {
        VStack(spacing: 0) {
            if screen != .home {
                HStack {
                    Button("Back") {
                        if VoIP.shared.callStatus == .available {
                            screen = .home
                        }
                    }
                    .disabled(VoIP.shared.callStatus != .available)
                    Spacer()
                    Text(screenTitle)
                        .font(.headline)
                    Spacer()
                    Color.clear.frame(width: 44, height: 1)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }
            switch screen {
            case .home:
                ExampleMenu(open: { screen = $0 })
            case .room:
                JoinView()
            case .livestream:
                LivestreamViewerView()
            case .livestreamStreamer:
                LivestreamStreamerView()
            case .voip:
                VoIPCallView()
            }
        }
        .task {
            while !Task.isCancelled {
                if VoIP.shared.callStatus != .available, screen != .voip {
                    screen = .voip
                    UIApplication.shared.sendAction(
                        #selector(UIResponder.resignFirstResponder),
                        to: nil,
                        from: nil,
                        for: nil
                    )
                }
                try? await Task.sleep(nanoseconds: 300_000_000)
            }
        }
    }

    private var screenTitle: String {
        switch screen {
        case .home: return ""
        case .room: return "Room"
        case .livestream: return "Livestream viewer"
        case .livestreamStreamer: return "Livestream streamer"
        case .voip: return "VoIP"
        }
    }
}

private struct ExampleMenu: View {
    let open: (ExampleScreen) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Fishjam example")
                .font(.title2)
            Text("The microphone and camera start only after you open Room.")
                .foregroundStyle(.secondary)
            Button("Room") { open(.room) }
                .buttonStyle(.borderedProminent)
            Button("Livestream viewer") { open(.livestream) }
                .buttonStyle(.borderedProminent)
            Button("Livestream streamer") { open(.livestreamStreamer) }
                .buttonStyle(.borderedProminent)
            Button("VoIP") { open(.voip) }
                .buttonStyle(.borderedProminent)
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(24)
    }
}

struct JoinView: View {
    @StateObject var client: FishjamClient = {
        let client = FishjamClient(
            fishjamId: fishjamID,
            debug: true,
            bandwidthLimits: BandwidthLimits(
                singleStreamKbps: 1500,
                lowKbps: 150,
                mediumKbps: 500,
                highKbps: 1500
            ),
            videoConfig: .simulcast(sentQualities: [.low, .medium, .high])
        )
        client.screenShareConfig = ScreenShareConfig(
            appGroupId: "group.io.fishjam.example.voipcall",
            extensionBundleId: "io.fishjam.example.voipcall.ScreenBroadcastExtension"
        )
        return client
    }()
    @State var pip: PictureInPictureController?
    @State var roomName = "testtest"
    @State var peerName = "ios"
    @State var roomType = SandboxRoomType.conference
    @State var codecChoice = SandboxCodecChoice.serverDefault
    @State var token = ""
    @State var notice = ""
    @State var mirrored = false
    @State var cover = true
    @State var hasJoinedCall = false
    @State var connectionToast: ConnectionToast?
    @State var toastDismiss: Task<Void, Never>?
    @State var deviceSetup = DeviceSetup()
    @State var localVideo: VideoTrack?
    @State var cameraFilter: CameraFilter?
    @State var localScreen: VideoTrack?
    @State var localCustomVideo: VideoTrack?
    @State var localCustomClock: VideoTrack?
    @State var videoFile: VideoFileSource?
    @State var clockSource: ClockSource?
    @State var toneSource: ToneSource?
    @State var showAudioLevels = false
    @StateObject var audioLevels = AudioLevels()
    @State var permissionsDenied = false
    @State var initStatus = "initializing"
    @State var audioDialog = false
    @State var showCameraLimits = false
    @State var lowKbps = "150"
    @State var mediumKbps = "500"
    @State var highKbps = "1500"
    @State var sendingLow = 150
    @State var sendingMedium = 500
    @State var sendingHigh = 1500
    @Environment(\.scenePhase) var scenePhase
    @FocusState var focusedField: Field?

    var body: some View {
        GeometryReader { geometry in
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
            Text("Fishjam example")
                .font(.title2)
            VStack(alignment: .leading, spacing: 2) {
                Text(notice.isEmpty ? client.peerStatus.label : notice)
                    .accessibilityIdentifier("status")
                if client.peerStatus == .connected {
                    RoomCodec(client: client)
                }
                Text(initStatus)
                    .accessibilityIdentifier("init-status")
                Text(client.currentCamera.map { $0.front ? "Front" : "Back" } ?? "No camera")
                    .accessibilityIdentifier("camera-name")
            }
            TextField("Room name", text: $roomName)
                .exampleTextField(focused: $focusedField, field: .room, identifier: "room")
            TextField("Peer name", text: $peerName)
                .exampleTextField(focused: $focusedField, field: .peer, identifier: "peer")
            Picker("Room type", selection: $roomType) {
                Text("Conference").tag(SandboxRoomType.conference)
                Text("Audio only").tag(SandboxRoomType.audioOnly)
                Text("Livestream").tag(SandboxRoomType.livestream)
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("room-type")
            Picker("Video codec", selection: $codecChoice) {
                ForEach(SandboxCodecChoice.allCases) { choice in
                    Text(choice.rawValue).tag(choice)
                }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("video-codec")
            Text("Not for production.")
                .font(.footnote)
                .accessibilityIdentifier("sandbox-warning")
                WrappingHStack(spacing: 8, views: [AnyView(fetchTokenButton)])
                TextField("Token", text: $token)
                    .exampleTextField(focused: $focusedField, field: .token, identifier: "token")
                WrappingHStack(spacing: 8, views: actionButtons)
                roomVideos
                ChatView(client: client, peerName: peerName)
                EventLogView(client: client)
            }
            .padding(16)
            .frame(maxWidth: .infinity, minHeight: geometry.size.height, alignment: .topLeading)
            .background {
                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture { focusedField = nil }
            }
            }
        }
        .overlay(alignment: .top) {
            if let toast = connectionToast {
                ConnectionToastBanner(toast: toast)
                    .padding(.top, 8)
                    .padding(.horizontal, 16)
            }
        }
        .animation(.easeInOut(duration: 0.2), value: connectionToast)
        .onChange(of: client.peerStatus) { _ in
            applyConnectionToast()
        }
        .onChange(of: client.reconnectionStatus) { _ in
            applyConnectionToast()
        }
        .onChange(of: showAudioLevels) { _ in applyAudioLevels() }
        .onChange(of: audioLevelsKey) { _ in applyAudioLevels() }
        .task {
            if let video = await prepareDevices(
                client: client,
                setup: deviceSetup,
                notice: $notice,
                permissionsDenied: $permissionsDenied,
                initStatus: $initStatus
            ) {
                localVideo = video
            }
        }
        .task { await handleCallKitEvents() }
        .onAppear {
            if pip == nil { pip = .example(client: client) }
        }
        .confirmationDialog("Audio output", isPresented: $audioDialog, titleVisibility: .visible) {
            Button("Speaker") { applyAudioOverride(.speaker) }
            Button("Default") { applyAudioOverride(.none) }
            Button("Choose device") { client.showAudioRoutePicker() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Now: \(client.currentAudioOutput?.name ?? "unknown")")
        }
        .onChange(of: scenePhase) { phase in
            guard phase == .active else { return }
            Task {
                if let video = await prepareDevices(
                    client: client,
                    setup: deviceSetup,
                    notice: $notice,
                    permissionsDenied: $permissionsDenied,
                    initStatus: $initStatus
                ) {
                    localVideo = video
                }
            }
        }
        .onChange(of: client.isCameraOn) { enabled in
            if !enabled { localVideo = nil }
        }
        .onChange(of: client.isScreenSharing) { enabled in
            if !enabled { localScreen = nil }
        }
    }
}
