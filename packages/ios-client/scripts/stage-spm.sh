#!/bin/bash
# Assemble the Swift package directory and the FishjamCore zip.
# Usage: stage-spm.sh DEST ZIP VERSION
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "usage: stage-spm.sh DEST ZIP VERSION" >&2
  exit 1
fi

DEST="$1"
ZIP="$2"
VERSION="$3"

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]]; then
  echo "version must be semver, got: $VERSION" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SDK_ROOT="$(cd "$ROOT/../.." && pwd)"
XC="$ROOT/Core/FishjamCore.xcframework"
WEBRTC_VERSION="$(awk '/^[[:space:]]*exactVersion:/ { print $2; exit }' "$ROOT/project.yml")"

if [[ -z "$WEBRTC_VERSION" ]]; then
  echo "project.yml has no webrtc exactVersion" >&2
  exit 1
fi
if [[ ! -d "$XC" ]]; then
  echo "missing $XC — run scripts/build-core.sh first" >&2
  exit 1
fi
if [[ ! -f "$ROOT/FishjamClient/Generated/fishjam_core.swift" ]]; then
  echo "missing generated Swift bindings — run scripts/build-core.sh first" >&2
  exit 1
fi

mkdir -p "$DEST" "$(dirname "$ZIP")"
ZIP="$(cd "$(dirname "$ZIP")" && pwd)/$(basename "$ZIP")"

rm -f "$ZIP"
(
  cd "$ROOT/Core"
  zip -qr --symlinks "$ZIP" FishjamCore.xcframework
)
CHECKSUM="$(shasum -a 256 "$ZIP" | awk '{ print $1 }')"

rm -rf "$DEST/FishjamClient" "$DEST/FishjamIosLog" "$DEST/BroadcastExtension"
cp -R "$ROOT/FishjamClient" "$DEST/FishjamClient"
cp -R "$ROOT/FishjamIosLog" "$DEST/FishjamIosLog"
cp -R "$ROOT/BroadcastExtension" "$DEST/BroadcastExtension"
cp "$SDK_ROOT/LICENSE" "$DEST/LICENSE"
cp "$ROOT/README.md" "$DEST/README.md"
find "$DEST" -name .DS_Store -delete

cat > "$DEST/.gitignore" <<'EOF'
.DS_Store
.build/
*.xcframework.zip
EOF

cat > "$DEST/Package.swift" <<EOF
// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "FishjamClient",
    platforms: [.iOS(.v15)],
    products: [
        .library(name: "FishjamClient", targets: ["FishjamClient"])
    ],
    dependencies: [
        // Same commit as git tag v124.0.2.4. v${WEBRTC_VERSION} is the version Swift Package Manager can resolve.
        .package(url: "https://github.com/fishjam-cloud/webrtc", exact: "${WEBRTC_VERSION}")
    ],
    targets: [
        .target(
            name: "FishjamClient",
            dependencies: [
                .product(name: "WebRTC", package: "webrtc"),
                "FishjamCore",
                "FishjamIosLog"
            ],
            path: "FishjamClient",
            linkerSettings: [
                .linkedFramework("ReplayKit")
            ]
        ),
        .target(
            name: "FishjamIosLog",
            path: "FishjamIosLog",
            publicHeadersPath: "include",
            cSettings: [
                .headerSearchPath("include")
            ]
        ),
        .binaryTarget(
            name: "FishjamCore",
            url: "https://github.com/fishjam-cloud/fishjam-ios-client/releases/download/${VERSION}/FishjamCore.xcframework.zip",
            checksum: "$CHECKSUM"
        )
    ]
)
EOF

echo "staged $VERSION checksum $CHECKSUM"
echo "zip $ZIP"
