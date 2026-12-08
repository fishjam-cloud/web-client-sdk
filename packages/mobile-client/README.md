# @fishjam-cloud/react-native-client

React Native client library for Fishjam.

## Installation

```bash
npm install @fishjam-cloud/react-native-client
# or
yarn add @fishjam-cloud/react-native-client
```

## Network changes and reconnection

While `reconnect` is enabled (the default), `FishjamProvider` watches the device network with
[`@react-native-community/netinfo`](https://github.com/react-native-netinfo/react-native-netinfo)
and reacts at once instead of waiting for the socket or ICE to fail (on iOS that can take 10-30 s):

- Network lost or switched (for example Wi-Fi to mobile data) while in a room: reconnection starts right away.
- Offline while reconnecting: no attempt starts and no attempt is used up. If the device stays offline for
  `offlineTimeout` (default 60 000 ms, set it in the `reconnect` config), reconnection gives up and
  `reconnectionStatus` becomes `error`.
- Network back or switched while reconnecting: the attempt budget starts over and a new attempt starts immediately.
- One reconnection makes at most `3 * maxAttempts` attempts, so a network that keeps changing cannot retry forever.
- After a successful reconnect, live camera/microphone/custom tracks are published again by default
  (`addTracksOnReconnect: true`). The client emits `reconnected` when that finishes.
- The signaling socket pings every 15 s; a missing pong is treated as a connection loss and starts a reconnect.
  Opening the socket gives up after 10 s. ICE `disconnected` for 3 s also starts a reconnect.

`@react-native-community/netinfo` and the ping socket are native modules. After upgrading to a version that
includes them, rebuild your native app (`npx expo prebuild` and `npx expo run:ios` / `run:android`, or a new
EAS build). They do not run in Expo Go.

## Android VoIP setup

Incoming calls on Android are delivered over Firebase Cloud Messaging, so Firebase is
only pulled into your build when you opt in. iOS uses PushKit/APNs and needs none of this.

### Expo

Enable VoIP in the config plugin and point Expo at your `google-services.json`:

```json
{
  "expo": {
    "android": { "googleServicesFile": "./google-services.json" },
    "plugins": [["@fishjam-cloud/react-native-client", { "android": { "enableVoIP": true } }]]
  }
}
```

Prebuild does the rest. [`android.googleServicesFile`](https://docs.expo.dev/versions/latest/config/app/#googleservicesfile)
makes Expo add the `com.google.gms:google-services` classpath, apply the Gradle plugin, and copy
the file into `android/app/`. Omitting it while `enableVoIP` is on is a prebuild error.

### Call timeouts

The plugin can set native timeouts in seconds. An unanswered incoming call defaults
to 45 seconds, an unconnected outgoing call defaults to 60 seconds, and the
answer-fulfillment handshake defaults to 10 seconds:

```json
{
  "expo": {
    "plugins": [
      [
        "@fishjam-cloud/react-native-client",
        {
          "android": { "enableVoIP": true },
          "voip": {
            "incomingCallTimeout": 45,
            "outgoingCallTimeout": 60,
            "fulfillAnswerCallTimeout": 10
          }
        }
      ]
    ]
  }
}
```

All timeout properties are optional and must be positive finite numbers. Omit a
property to use its native default.

### Bare React Native

Config plugins do not run, and the [`google-services` Gradle plugin](https://developers.google.com/android/guides/google-services-plugin)
must be applied to the **application** module — a library cannot do it for you. Follow the
[Firebase Android setup guide](https://firebase.google.com/docs/android/setup) to add
`google-services.json` and apply the plugin.

You must also declare by hand what the config plugin would otherwise inject into
`AndroidManifest.xml` — the `MANAGE_OWN_CALLS`, `POST_NOTIFICATIONS`,
`USE_FULL_SCREEN_INTENT` and `VIBRATE` permissions, the `IncomingCallActivity`,
the `EndCallNotificationReceiver`, and the `PushNotificationService` with its
`com.google.firebase.MESSAGING_EVENT` intent filter. See `plugin/src/withFishjamVoIPAndroid.ts`
for the exact entries.

Set timeout metadata manually when using bare React Native:

```xml
<application>
  <meta-data android:name="VoIPIncomingCallTimeout" android:value="45" />
  <meta-data android:name="VoIPOutgoingCallTimeout" android:value="60" />
  <meta-data android:name="VoIPFulfillAnswerTimeout" android:value="10" />
</application>
```

For iOS, add the same timeout values as numeric `Info.plist` keys:
`VoIPIncomingCallTimeout`, `VoIPOutgoingCallTimeout`, and
`VoIPFulfillAnswerTimeout`.

## Local Development with WebRTC Fork

This package depends on `@fishjam-cloud/react-native-webrtc`, a fork of `react-native-webrtc`. The fork lives in [its own GitHub repo](https://github.com/fishjam-cloud/fishjam-react-native-webrtc) and is included in this monorepo as a git submodule at `packages/react-native-webrtc/`, wired up as a yarn workspace. No manual linking is required.

### Setup

Clone the repository with submodules:

```bash
git clone --recurse-submodules https://github.com/fishjam-cloud/web-client-sdk.git
```

If you already cloned without `--recurse-submodules`, initialize the submodules from inside the repo:

```bash
git submodule update --init --recursive
```

Then install dependencies from the repo root:

```bash
yarn install
```

Yarn resolves `@fishjam-cloud/react-native-webrtc` to the workspace at `packages/react-native-webrtc/`, and React Native autolinking picks up the native iOS and Android code automatically through the symlinked package.

### Development Workflow

| Change Type                           | What to Do                                            |
| ------------------------------------- | ----------------------------------------------------- |
| **JS/TS changes** in the fork         | Save → Metro hot reloads automatically                |
| **Native code changes** (iOS/Android) | Save → Rebuild the app (`yarn ios` or `yarn android`) |

No `pod install` or `yarn install` is needed after native code changes — just rebuild the app.

### Updating the Submodule

The submodule tracks the fork's `master` branch but is pinned to a specific commit. To update to the latest upstream:

```bash
git submodule update --remote packages/react-native-webrtc
git add packages/react-native-webrtc
git commit -m "Bump react-native-webrtc submodule"
```

To check out a specific tag or commit:

```bash
git -C packages/react-native-webrtc fetch
git -C packages/react-native-webrtc checkout <tag-or-sha>
git add packages/react-native-webrtc
git commit -m "Pin react-native-webrtc to <tag-or-sha>"
```

When bumping the submodule across a version boundary, also update `peerDependencies.@fishjam-cloud/react-native-webrtc` in this package's `package.json` so external consumers see the correct range.

### Contributing Changes to the Fork

Changes inside `packages/react-native-webrtc/` belong to the fork's own repo, not this one. To push them upstream:

```bash
cd packages/react-native-webrtc
git checkout -b your-feature-branch
# commit your changes
git push origin your-feature-branch
# open a PR against fishjam-cloud/fishjam-react-native-webrtc
```

Once the upstream PR is merged, bump the submodule sha here (see "Updating the Submodule" above).
