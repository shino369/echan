plugins {
    id("com.android.application") version "8.13.2"
    id("org.jetbrains.kotlin.android") version "2.2.21"
    id("org.jetbrains.kotlin.plugin.compose") version "2.2.21"
}

// Ship only the trusted player and shared animation logic, never a user's model.
val rendererAssets = tasks.register<Sync>("rendererAssets") {
    from("../..") {
        include("motions.json", "src/renderer/avatar.js")
        for (name in listOf("chunks", "emma-vowels", "lipsync", "mixer", "motions", "procedural", "protocol", "timeline")) {
            include("src/shared/$name.js")
        }
    }
    from("../../src/tools/cubism/runtime") {
        include("p2l.js", "p2l_runtime.wasm", "LICENSE.txt")
        into("player")
    }
    into(layout.buildDirectory.dir("generated/rendererAssets"))
}

android {
    namespace = "dev.echan.companion"
    compileSdk = 36
    defaultConfig {
        applicationId = "dev.echan.companion"
        minSdk = 31
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0-preview"
    }
    buildFeatures { compose = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/rendererAssets"))
    testOptions.unitTests.isIncludeAndroidResources = true
    testOptions.unitTests.all { it.maxHeapSize = "1536m" }
}

tasks.named("preBuild") { dependsOn(rendererAssets) }

kotlin { jvmToolchain(17) }

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.10.01"))
    implementation("androidx.activity:activity-compose:1.11.0")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.4")
    implementation("androidx.media3:media3-session:1.8.0")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.16.1")
    testImplementation("androidx.compose.ui:ui-test-junit4")
    testImplementation("org.json:json:20250517")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("com.squareup.okhttp3:okhttp-tls:4.12.0")
}
