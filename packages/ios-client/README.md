# FishjamClient

Fishjam client SDK for native iOS. The minimum version is iOS 15.

## Install

In Xcode: File → Add Package Dependencies…

1. Paste `https://github.com/fishjam-cloud/fishjam-ios-client`.
2. Dependency rule: Up to Next Major Version, starting at `0.32.0`.
3. Add the `FishjamClient` product to the app target.

```swift
import FishjamClient
```

In a `Package.swift`:

```swift
.package(url: "https://github.com/fishjam-cloud/fishjam-ios-client", from: "0.32.0")
```

The product is `FishjamClient` from the package `fishjam-ios-client`.

Screen sharing uses a Broadcast Upload Extension in the app. Copy `BroadcastExtension/` into that target. The extension does not link this package.
