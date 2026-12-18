# Fishjam Android client

Fishjam client SDK for native Android. The minimum version is Android 7.0 (API 24). The SDK includes native code for `arm64-v8a` and `x86_64`.

## Install

In `settings.gradle.kts`, add Maven Central and JitPack. JitPack is required because this SDK depends on `com.github.fishjam-cloud:webrtc`.

```kotlin
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
        maven { url = uri("https://www.jitpack.io") }
    }
}
```

In the app module `build.gradle.kts`:

```kotlin
dependencies {
    implementation("io.fishjam:client:0.31.0")
}
```

VoIP calls use `io.fishjam:client-voip`. That artifact already depends on `io.fishjam:client`.

```kotlin
dependencies {
    implementation("io.fishjam:client-voip:0.31.0")
}
```

The app module needs Java 17 and `minSdk` 24.
