# Releasing the native SDKs

One GitHub release of this repo publishes the npm packages and, when their versions are new, the native SDKs. This document is only the native SDKs. The native jobs are in `.github/workflows/release-native.yaml`. The npm jobs stay in `.github/workflows/release.yaml`.

The native jobs build the artifacts. You bump two versions and publish the GitHub release.

- **Android** → Maven Central, `io.fishjam:android-client` and `io.fishjam:android-client-voip`.
- **iOS** → Swift Package Manager, [fishjam-cloud/fishjam-ios-client](https://github.com/fishjam-cloud/fishjam-ios-client), product `FishjamClient`.

Android still depends on Fishjam's WebRTC build from JitPack (`com.github.fishjam-cloud:webrtc`). iOS depends on the Swift package at `https://github.com/fishjam-cloud/webrtc`. Those are released from that repo. See its [`RELEASING.md`](https://github.com/fishjam-cloud/webrtc/blob/master/RELEASING.md).

## Versioning

`MAJOR.MINOR.PATCH`, for example `0.32.0`.

- The Android version is `packages/android-client/package.json`.
- The iOS version is `packages/ios-client/package.json`.
- Keep those two versions equal. The JavaScript packages in this repo have their own versions and can be ahead.
- The iOS git tag is that version with no `v` prefix. Swift Package Manager resolves `0.32.0`.
- Publishing a GitHub release whose native version is already on Maven Central, or already published on `fishjam-cloud/fishjam-ios-client` with `FishjamCore.xcframework.zip`, skips that job. A tag with no zip does not skip. A later JavaScript release does not publish the same native version again.

## Before a release

Check the WebRTC pins. They are independent of the native version, and they are not the same build today:

- Android: `webrtc` in `packages/android-client/gradle/libs.versions.toml` (`v124.0.2.3`).
- iOS: `exactVersion` in `packages/ios-client/project.yml` (`124.0.2-4`). That version tag is the same commit as git tag `v124.0.2.4`. `scripts/stage-spm.sh` copies the exact version into the published `Package.swift`.

Change a pin only when you mean to ship that WebRTC build. `v124.0.2.4` has four numbers, so Swift Package Manager does not treat it as a version. The published package depends on exact `124.0.2-4` instead. A commit pin would stop apps from adding this package by version.

## Secrets

Repository secrets on `fishjam-cloud/web-client-sdk`. The npm jobs do not read them.

| Secret | Value |
|---|---|
| `ANDROID_MAVEN_CENTRAL_USERNAME` | Central Portal token username |
| `ANDROID_MAVEN_CENTRAL_PASSWORD` | Central Portal token password |
| `ANDROID_MAVEN_SIGNING_KEY` | ASCII-armored GPG private key |
| `ANDROID_MAVEN_SIGNING_PASSWORD` | passphrase for that key |
| `IOS_CLIENT_GITHUB_TOKEN` | token with contents write on `fishjam-cloud/fishjam-ios-client` only |

The namespace `io.fishjam` must be verified on the Swmansion organization in the Central Portal. `ANDROID_MAVEN_PUBLISHING_TYPE=automatic` in the workflow releases the deployment after upload. A local `./gradlew uploadStagingToCentral` leaves the deployment for a manual release unless that variable is set.

## Release steps

### 1. Bump the native versions

Set the same version in both files:

- `packages/android-client/package.json`
- `packages/ios-client/package.json`

Commit that on the branch you will release. The jobs read those files from the released commit. They do not read the GitHub release tag.

### 2. Publish the GitHub release

Publish a release of this repo. That is the same action that publishes the npm packages. `.github/workflows/release-native.yaml` starts with it:

- `publish-android-client` on `ubuntu-latest` (90 minutes).
- `publish-ios-client` on `macos-latest` (90 minutes).

To run those two jobs from a branch before this file is on `main`, tag that commit and push the tag. The tag name is `native-test-1`, then `native-test-2`, and so on. The npm workflow does not run for that tag. The jobs still publish the real version from the two `package.json` files.

```bash
git tag native-test-1
git push origin native-test-1
```

The run shows up under Actions as "Publish native SDKs" for that tag. The Run workflow button lists this file after it is on `main`.

A prerelease of this repo still runs these jobs. If the native `package.json` version is unchanged, they skip. If you bumped it, they publish that version.

`fishjam-cloud/fishjam-ios-client` can be empty. The iOS job creates `main`, the version tag, and the GitHub release. Do not push a hand-made copy of that repo as the release. The job builds a new `FishjamCore.xcframework`, and the checksum in `Package.swift` has to be the checksum of the zip on that release.

### 3. What CI does

**Android**

1. Skip if `https://repo1.maven.org/maven2/io/fishjam/android-client/<version>/android-client-<version>.pom` already returns 200.
2. Build `libfishjam_core.so` for `arm64-v8a` and `x86_64`, and the generated Kotlin, as part of the release AARs.
3. Sign and upload `io.fishjam:android-client` and `io.fishjam:android-client-voip`.
4. Ask the Central Portal to release them.

**iOS**

1. Skip if the GitHub release `<version>` is published and contains `FishjamCore.xcframework.zip`. A tag by itself does not skip. A draft that already has the zip is published and the build is skipped. An unpublished tag with no zip is deleted, because a rebuild produces a new checksum.
2. Run `packages/ios-client/scripts/build-core.sh` (device and arm64 simulator static libraries, generated Swift, `FishjamCore.xcframework`).
3. Run `packages/ios-client/scripts/stage-spm.sh`. That zips the xcframework, writes `Package.swift` with the zip URL and checksum, and copies `README.md`, `FishjamClient/` (including `Generated/`), `FishjamIosLog/`, and `BroadcastExtension/`.
4. Commit that tree to `main`. Create a draft release on that commit with `FishjamCore.xcframework.zip` attached, which creates the version tag. Then publish the draft. The download URL does not work until the draft is published.

The zip name is `FishjamCore.xcframework.zip`. The URL in `Package.swift` is:

```text
https://github.com/fishjam-cloud/fishjam-ios-client/releases/download/<version>/FishjamCore.xcframework.zip
```

## Smoke test

Wait until both jobs are green. Maven Central can take a few minutes after the portal says the deployment is published.

**Android**

```bash
curl -sS -o /dev/null -w "%{http_code}\n" \
  https://repo1.maven.org/maven2/io/fishjam/android-client/0.32.0/android-client-0.32.0.pom
curl -sS -o /dev/null -w "%{http_code}\n" \
  https://repo1.maven.org/maven2/io/fishjam/android-client-voip/0.32.0/android-client-voip-0.32.0.pom
```

Both must print `200`. Replace `0.32.0` with the version you released. An app still needs the JitPack repository to resolve `com.github.fishjam-cloud:webrtc`.

**iOS**

```bash
VERSION=0.32.0
gh release view "$VERSION" --repo fishjam-cloud/fishjam-ios-client
curl -sSL -o /tmp/FishjamCore.xcframework.zip \
  "https://github.com/fishjam-cloud/fishjam-ios-client/releases/download/${VERSION}/FishjamCore.xcframework.zip"
shasum -a 256 /tmp/FishjamCore.xcframework.zip
```

The checksum must equal the `checksum` in `Package.swift` on tag `$VERSION`. In Xcode: File → Add Package Dependencies…, paste `https://github.com/fishjam-cloud/fishjam-ios-client`, rule Up to Next Major from that version, and add the `FishjamClient` product to an app target.

## Manual fallback

Use this when the workflow failed after the GitHub release of this repo, and the version is not already published. Re-run the failed job from the Actions tab when the failure was transient. The steps below are the same commands the jobs run.

**Android**, from `packages/android-client`, with the four `ANDROID_MAVEN_*` variables set:

```bash
export ANDROID_MAVEN_PUBLISHING_TYPE=automatic
./gradlew uploadStagingToCentral --console=plain
```

**iOS**, from the repo root, on a Mac with the iOS Rust targets installed:

```bash
packages/ios-client/scripts/build-core.sh
packages/ios-client/scripts/stage-spm.sh /tmp/fishjam-spm /tmp/FishjamCore.xcframework.zip 0.32.0
```

`stage-spm.sh` prints the checksum. Commit `/tmp/fishjam-spm` to `fishjam-cloud/fishjam-ios-client` `main` and push that commit. Create a draft release on that commit with `/tmp/FishjamCore.xcframework.zip` attached, then publish the draft. Do not push the version tag before the zip is on the release. A rebuild produces a new checksum, so it cannot fill in a tag that already points at an older `Package.swift`.

## Rollback

Ship the next patch version. Do not delete the Maven Central version or the iOS tag. Both are cached by version, and removing one leaves apps that already resolved it unable to build.
