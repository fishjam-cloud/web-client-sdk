import FishjamClient
import SwiftUI

@main
struct FishjamExampleApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup {
            VoIPCallView()
                .onContinueUserActivity("INStartCallIntent") { activity in
                    _ = VoIP.handleContinueUserActivity(activity)
                }
                .onContinueUserActivity("INStartAudioCallIntent") { activity in
                    _ = VoIP.handleContinueUserActivity(activity)
                }
                .onContinueUserActivity("INStartVideoCallIntent") { activity in
                    _ = VoIP.handleContinueUserActivity(activity)
                }
        }
    }
}
