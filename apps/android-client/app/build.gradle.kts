plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

import java.util.Properties

android {
    namespace = "com.campusstream.android"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.campusstream.android"
        minSdk = 26
        targetSdk = 34
        versionCode = 11
        versionName = "1.8.1"
    }

    val localProps = Properties().apply {
        val propsFile = rootProject.file("local.properties")
        if (propsFile.isFile) {
            propsFile.inputStream().use { stream -> load(stream) }
        }
    }

    fun readSigningSecret(key: String): String? {
        val envVal = System.getenv(key)
        if (!envVal.isNullOrBlank()) return envVal
        val propVal = localProps.getProperty(key)
        return if (!propVal.isNullOrBlank()) propVal else null
    }

    val releaseKeystoreFile = file("../keystore/campusstream-release.jks")
    val releaseStorePass = readSigningSecret("CS_KEYSTORE_PASS")
    val releaseKeyPass = readSigningSecret("CS_KEY_PASS")
    val hasReleaseSigning =
        releaseKeystoreFile.isFile && !releaseStorePass.isNullOrBlank() && !releaseKeyPass.isNullOrBlank()

    if (hasReleaseSigning) {
        signingConfigs {
            create("release") {
                storeFile = releaseKeystoreFile
                storePassword = releaseStorePass
                keyAlias = "campusstream"
                keyPassword = releaseKeyPass
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
        debug {
            applicationIdSuffix = ".debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
