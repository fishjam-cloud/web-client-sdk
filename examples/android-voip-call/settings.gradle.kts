pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        maven { url = uri("https://www.jitpack.io") }
    }
    versionCatalogs {
        create("libs") {
            from(files("../../packages/android-client/gradle/libs.versions.toml"))
        }
    }
}

rootProject.name = "android-voip-call"
include(":app")
include(":android-client")
project(":android-client").projectDir = file("../../packages/android-client/android-client")
include(":android-client-voip")
project(":android-client-voip").projectDir = file("../../packages/android-client/android-client-voip")
