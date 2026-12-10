package com.campusstream.android.media

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ContainerCompatDetectorTest {

    @Test
    fun detectsHarmonyPlatformVersion5OrHigherOnly() {
        val harmony5 = ContainerCompatDetector.detect(
            ContainerCompatDetector.EnvironmentSnapshot(
                manufacturer = "HUAWEI",
                brand = "HUAWEI",
                model = "MRX-W09",
                hardware = "kirin9000",
                sdkInt = 31,
                properties = mapOf("hw_sc.build.platform.version" to "5.0.0"),
            )
        )
        assertTrue(harmony5.isLikelyContainer)
        assertTrue(harmony5.isHuaweiOrHonor)
        assertTrue(harmony5.isHarmonyContainer)
        assertFalse(harmony5.isDroiContainer)
        assertTrue(harmony5.markers.any { it.contains("hw_sc.build.platform.version=5.0.0") })

        // Legacy HarmonyOS 4.2 AOSP device alone MUST NOT be flagged as a container
        val harmony42 = ContainerCompatDetector.detect(
            ContainerCompatDetector.EnvironmentSnapshot(
                manufacturer = "HUAWEI",
                brand = "HUAWEI",
                model = "NOH-AN00",
                hardware = "kirin9000",
                sdkInt = 31,
                properties = mapOf("hw_sc.build.platform.version" to "4.2.0"),
                codecNames = listOf("OMX.hisi.video.decoder.avc", "c2.android.avc.decoder"),
            )
        )
        assertFalse(harmony42.isLikelyContainer)
        assertTrue(harmony42.isHuaweiOrHonor)
        assertFalse(harmony42.isHarmonyContainer)
        assertFalse(harmony42.isDroiContainer)
        assertTrue(harmony42.markers.isEmpty())

        // Legacy 4.2 combined with DroI / OHOS / sw-only codecs IS flagged as a container
        val harmony42WithDroi = ContainerCompatDetector.detect(
            ContainerCompatDetector.EnvironmentSnapshot(
                manufacturer = "HUAWEI",
                brand = "HUAWEI",
                sdkInt = 31,
                properties = mapOf(
                    "hw_sc.build.platform.version" to "4.2.0",
                    "ro.droi.version" to "2.0",
                ),
            )
        )
        assertTrue(harmony42WithDroi.isLikelyContainer)
        assertTrue(harmony42WithDroi.isDroiContainer)
    }

    @Test
    fun detectsOpenHarmonyOhosProperties() {
        val report = ContainerCompatDetector.detect(
            ContainerCompatDetector.EnvironmentSnapshot(
                manufacturer = "HUAWEI",
                brand = "HUAWEI",
                model = "MatePad Pro",
                sdkInt = 31,
                properties = mapOf(
                    "ro.build.ohos.version" to "5.1.0",
                    "ro.build.ohos.apiversion" to "15",
                ),
            )
        )
        assertTrue(report.isLikelyContainer)
        assertTrue(report.isHarmonyContainer)
        assertTrue(report.markers.any { it.contains("ro.build.ohos.version") })
    }

    @Test
    fun detectsDroiContainerProperties() {
        val report = ContainerCompatDetector.detect(
            ContainerCompatDetector.EnvironmentSnapshot(
                manufacturer = "HUAWEI",
                brand = "HUAWEI",
                model = "PCE-W20",
                sdkInt = 31,
                properties = mapOf(
                    "ro.droi.version" to "2.4.1",
                    "persist.droi.container" to "1",
                ),
            )
        )
        assertTrue(report.isLikelyContainer)
        assertTrue(report.isDroiContainer)
        assertTrue(report.markers.any { it.contains("ro.droi.version") })
        assertTrue(report.markers.any { it.contains("persist.droi.container") })
    }

    @Test
    fun detectsDroiViaBuildFingerprintOrCodecName() {
        val byBuild = ContainerCompatDetector.detect(
            ContainerCompatDetector.EnvironmentSnapshot(
                manufacturer = "HUAWEI",
                brand = "HUAWEI",
                fingerprint = "HUAWEI/droi_container/matepad:12/SP1A/123:user/release-keys",
                sdkInt = 31,
            )
        )
        assertTrue(byBuild.isLikelyContainer)
        assertTrue(byBuild.isDroiContainer)

        val byCodec = ContainerCompatDetector.detect(
            ContainerCompatDetector.EnvironmentSnapshot(
                manufacturer = "HUAWEI",
                brand = "HUAWEI",
                sdkInt = 31,
                codecNames = listOf("c2.droi.avc.decoder", "c2.android.avc.decoder"),
            )
        )
        assertTrue(byCodec.isLikelyContainer)
        assertTrue(byCodec.isDroiContainer)
    }

    @Test
    fun detectsHuaweiSoftwareOnlyCodecListAsLikelyContainer() {
        val report = ContainerCompatDetector.detect(
            ContainerCompatDetector.EnvironmentSnapshot(
                manufacturer = "HUAWEI",
                brand = "HUAWEI",
                model = "MatePad 11.5S",
                sdkInt = 31,
                codecNames = listOf("c2.android.avc.decoder", "OMX.google.h264.decoder"),
            )
        )
        assertTrue(report.isLikelyContainer)
        assertTrue(report.isHuaweiOrHonor)
        assertTrue(report.markers.contains("codec:huawei_sw_only"))
    }

    @Test
    fun standardAndroidPhoneIsNotFlaggedAsContainer() {
        val report = ContainerCompatDetector.detect(
            ContainerCompatDetector.EnvironmentSnapshot(
                manufacturer = "Google",
                brand = "google",
                model = "Pixel 8 Pro",
                hardware = "husky",
                fingerprint = "google/husky/husky:14/AP2A/1234:user/release-keys",
                sdkInt = 34,
                properties = emptyMap(),
                codecNames = listOf("c2.exynos.h264.decoder", "c2.android.avc.decoder"),
            )
        )
        assertFalse(report.isLikelyContainer)
        assertFalse(report.isHuaweiOrHonor)
        assertFalse(report.isHarmonyContainer)
        assertFalse(report.isDroiContainer)
        assertTrue(report.markers.isEmpty())
        assertTrue(report.summary().contains("container=false"))
    }

    @Test
    fun androidSubstringNeverFalseMatchesDroiToken() {
        val report = ContainerCompatDetector.detect(
            ContainerCompatDetector.EnvironmentSnapshot(
                manufacturer = "Xiaomi",
                brand = "Redmi",
                model = "Android Pad",
                fingerprint = "Redmi/android_pad/android:14/UKQ1/1:user/release-keys",
                sdkInt = 34,
                codecNames = listOf("c2.qti.avc.decoder", "c2.android.avc.decoder", "OMX.google.h264.decoder"),
            )
        )
        assertFalse(report.isLikelyContainer)
        assertFalse(report.isDroiContainer)
        assertFalse(report.isHarmonyContainer)
        assertTrue(report.markers.isEmpty())
    }
}
