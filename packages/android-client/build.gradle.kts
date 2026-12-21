plugins {
    alias(libs.plugins.android.library) apply false
    alias(libs.plugins.kotlin.android) apply false
    alias(libs.plugins.ktlint) apply false
}

// Hands the staged files to the Central Portal.
// ANDROID_MAVEN_PUBLISHING_TYPE=automatic also releases them. The default leaves them for a manual release.
tasks.register("uploadStagingToCentral") {
    group = "publishing"
    description = "Send staged io.fishjam artifacts to the Central Portal."
    dependsOn(
        ":android-client:publishReleasePublicationToOssrhStagingApiRepository",
        ":android-client-voip:publishReleasePublicationToOssrhStagingApiRepository"
    )
    doLast {
        val username = providers.gradleProperty("mavenCentralUsername")
            .orElse(providers.environmentVariable("ANDROID_MAVEN_CENTRAL_USERNAME"))
            .orNull
        val password = providers.gradleProperty("mavenCentralPassword")
            .orElse(providers.environmentVariable("ANDROID_MAVEN_CENTRAL_PASSWORD"))
            .orNull
        if (username.isNullOrBlank() || password.isNullOrBlank()) {
            throw GradleException(
                "Set mavenCentralUsername and mavenCentralPassword, or ANDROID_MAVEN_CENTRAL_USERNAME and ANDROID_MAVEN_CENTRAL_PASSWORD."
            )
        }
        val publishingType = providers.environmentVariable("ANDROID_MAVEN_PUBLISHING_TYPE")
            .getOrElse("user_managed")
        if (publishingType !in setOf("user_managed", "automatic", "portal_api")) {
            throw GradleException(
                "ANDROID_MAVEN_PUBLISHING_TYPE must be user_managed, automatic, or portal_api."
            )
        }
        val token = java.util.Base64.getEncoder()
            .encodeToString("$username:$password".toByteArray(Charsets.UTF_8))
        val url = uri(
            "https://ossrh-staging-api.central.sonatype.com/manual/upload/defaultRepository/io.fishjam?publishing_type=$publishingType"
        ).toURL()
        val connection = url.openConnection() as java.net.HttpURLConnection
        connection.requestMethod = "POST"
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.doOutput = true
        connection.outputStream.close()
        val code = connection.responseCode
        val stream = if (code in 200..299) connection.inputStream else connection.errorStream
        val body = stream?.bufferedReader()?.readText().orEmpty()
        if (code !in 200..299) {
            throw GradleException("Central Portal upload failed ($code): $body")
        }
        logger.lifecycle("Central Portal accepted the staged artifacts: $body")
    }
}
