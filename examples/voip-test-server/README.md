# VoIP test server

Small local server that stores each phone's push token and sends:

- iOS: APNs VoIP pushes (PushKit)
- Android: high-priority FCM data messages (`fishjam: "voip-incoming"`)

Use it with `examples/android-voip-call` and `examples/ios-voip-call`. It only delivers the wake-up push. The apps join the Fishjam room themselves.

Do not commit `.env`, `apns.pem`, any `.p12`, or `firebase-service-account.json`.

## Setup

### A. Firebase, for Android

1. Open the [Firebase console](https://console.firebase.google.com) and add a project. Turn Google Analytics off.
2. Add an Android app with package name `io.fishjam.example`. Download `google-services.json` into `examples/android-voip-call/app/`.
3. Project settings → Service accounts → Generate new private key. Save it as `examples/voip-test-server/firebase-service-account.json`.

### B. Apple, for iOS

You need a paid Apple Developer Program membership. The certificate's App ID must be `io.fishjam.example.voipcall`, the same bundle id as `examples/ios-voip-call`. If you sign with another team, change the team and bundle ids in that example's `project.yml` and set `IOS_BUNDLE_ID` in `.env` to the same bundle id.

1. On your Mac, open Keychain Access → Certificate Assistant → Request a Certificate From a Certificate Authority. Enter your email, choose Saved to disk, and save the `.certSigningRequest`.
2. In the Apple Developer portal, open Certificates, Identifiers & Profiles → Identifiers. Create the App ID `io.fishjam.example.voipcall` with Push Notifications on, if it is not there yet.
3. Open Certificates → +. Under Services, choose VoIP Services Certificate. If it is not listed, choose Apple Push Notification service SSL (Sandbox & Production).
4. Pick that App ID, upload the certificate request, and download the `.cer`.
5. Double-click the `.cer`. In Keychain Access, under My Certificates, expand the new certificate so its private key is visible.
6. Select the certificate → File → Export Items → Personal Information Exchange (.p12). Set a password and save it as `examples/voip-test-server/apns-voip.p12`.
7. Put that password in `.env` as `APNS_P12_PASSWORD`.
8. Install a Debug build on a real iPhone. VoIP pushes never reach the Simulator. Debug builds use the sandbox APNs host (`APNS_ENV=sandbox`).

A certificate lasts a year. Repeat these steps when it expires.

### C. Run the server

From `web-client-sdk`:

```sh
cp examples/voip-test-server/.env.example examples/voip-test-server/.env
yarn install
yarn workspace voip-test-server start
```

Edit `.env` so the APNs path and the Firebase path point at the files you saved. Put the computer and both phones on the same Wi-Fi. The computer's address is `ipconfig getifaddr en0`. Allow incoming connections for Node when macOS asks.

## API

| Method | Path | Body | Purpose |
|--------|------|------|---------|
| `POST` | `/register` | `{ userId, platform: "ios" or "android", token }` | Store a phone's push token |
| `POST` | `/call` | `{ from, to, roomName?, isVideo? }` | Send a push to `to` |
| `GET` | `/users` | — | List registered users |

The push carries `roomName`, `displayName` (the `from` value), `handle`, and `isVideo`. Android also gets `fishjam: "voip-incoming"`.

## Try a call

1. Install both VoIP examples. Open VoIP, enter `http://<computer>:8787`, and a user id.
2. `curl localhost:8787/users` lists both phones.
3. Ring one of them:

```sh
curl -X POST localhost:8787/call \
  -H 'content-type: application/json' \
  -d '{"from":"alice","to":"bob","roomName":"test1","isVideo":false}'
```

Tokens are kept in memory. After a server restart, open each app again so it registers.
