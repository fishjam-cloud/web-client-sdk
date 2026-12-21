import groovy.json.JsonSlurper
import org.gradle.api.publish.PublishingExtension
import org.gradle.api.publish.maven.MavenPublication
import org.gradle.plugins.signing.SigningExtension

val fishjamVersion = (
    JsonSlurper().parse(project.projectDir.parentFile.resolve("package.json")) as Map<*, *>
)["version"] as String

group = "io.fishjam"
version = fishjamVersion

apply(plugin = "maven-publish")
apply(plugin = "signing")

afterEvaluate {
    extensions.configure<PublishingExtension>("publishing") {
        publications {
            create<MavenPublication>("release") {
                from(components["release"])
                artifactId = project.name
                pom {
                    name.set(
                        if (project.name == "client-voip") {
                            "Fishjam Android VoIP"
                        } else {
                            "Fishjam Android Client"
                        }
                    )
                    description.set(
                        if (project.name == "client-voip") {
                            "VoIP calls for the Fishjam Android SDK."
                        } else {
                            "Fishjam client SDK for native Android."
                        }
                    )
                    url.set("https://github.com/fishjam-cloud/web-client-sdk")
                    licenses {
                        license {
                            name.set("Apache-2.0")
                            url.set("https://www.apache.org/licenses/LICENSE-2.0.txt")
                        }
                    }
                    developers {
                        developer {
                            id.set("fishjam")
                            name.set("Fishjam")
                            url.set("https://fishjam.io")
                        }
                    }
                    scm {
                        url.set("https://github.com/fishjam-cloud/web-client-sdk")
                        connection.set("scm:git:https://github.com/fishjam-cloud/web-client-sdk.git")
                        developerConnection.set("scm:git:ssh://git@github.com/fishjam-cloud/web-client-sdk.git")
                    }
                }
            }
        }
        repositories {
            maven {
                name = "ossrhStagingApi"
                url = uri("https://ossrh-staging-api.central.sonatype.com/service/local/staging/deploy/maven2/")
                credentials {
                    username = providers.gradleProperty("mavenCentralUsername")
                        .orElse(providers.environmentVariable("ANDROID_MAVEN_CENTRAL_USERNAME"))
                        .orNull
                    password = providers.gradleProperty("mavenCentralPassword")
                        .orElse(providers.environmentVariable("ANDROID_MAVEN_CENTRAL_PASSWORD"))
                        .orNull
                }
            }
        }
    }

    extensions.configure<SigningExtension>("signing") {
        val key = providers.gradleProperty("signingInMemoryKey")
            .orElse(providers.environmentVariable("ANDROID_MAVEN_SIGNING_KEY"))
        val password = providers.gradleProperty("signingInMemoryKeyPassword")
            .orElse(providers.environmentVariable("ANDROID_MAVEN_SIGNING_PASSWORD"))
        if (key.isPresent && password.isPresent) {
            useInMemoryPgpKeys(key.get(), password.get())
        }
        sign(extensions.getByType(PublishingExtension::class.java).publications["release"])
    }
}
