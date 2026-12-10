package com.campusstream.android.media

import android.os.Build

/**
 * Pure, dependency-injectable detector for HarmonyOS / DroI (卓易通 / 出境易) Android compatibility
 * containers. Never queries PackageManager (no QUERY_ALL_PACKAGES / API 30+ visibility risk).
 */
data class ContainerCompatReport(
    val isLikelyContainer: Boolean,
    val isHuaweiOrHonor: Boolean,
    val isHarmonyContainer: Boolean,
    val isDroiContainer: Boolean,
    val markers: List<String>,
    val manufacturer: String,
    val brand: String,
    val model: String,
    val hardware: String,
    val fingerprint: String,
    val sdkInt: Int,
) {
    fun summary(): String {
        val markerText = if (markers.isEmpty()) "none" else markers.joinToString(",")
        return "container=$isLikelyContainer harmony=$isHarmonyContainer droi=$isDroiContainer " +
            "brand=$brand/$manufacturer model=$model hw=$hardware sdk=$sdkInt markers=[$markerText]"
    }
}

object ContainerCompatDetector {

    /**
     * Injectable snapshot of Build fields, selected Android SystemProperties, and discovered
     * MediaCodec names so every detection branch is deterministically unit-testable on the JVM.
     */
    data class EnvironmentSnapshot(
        val manufacturer: String = "",
        val brand: String = "",
        val model: String = "",
        val device: String = "",
        val hardware: String = "",
        val board: String = "",
        val product: String = "",
        val fingerprint: String = "",
        val sdkInt: Int = 0,
        val properties: Map<String, String> = emptyMap(),
        val codecNames: List<String> = emptyList(),
    )

    private val PROBED_PROPERTY_KEYS = listOf(
        "hw_sc.build.platform.version",
        "ro.build.ohos.version",
        "ro.build.ohos.apiversion",
        "ro.build.ohos.devicetype",
        "ro.build.ohos.releasetype",
        "ro.build.ohos.osname",
        "ro.droi.version",
        "ro.droi.product",
        "ro.droi.container",
        "ro.droi.build.version",
        "ro.droi.build.id",
        "persist.droi.version",
        "persist.droi.container",
        "persist.droi.mode",
        "persist.droi.display",
    )

    private val DROI_TOKEN_REGEX = Regex("(^|[^a-z])droi([^a-z]|$)")
    private val OHOS_TOKEN_REGEX = Regex("(^|[^a-z])ohos([^a-z]|$)")
    private val DROI_SUBSTRING_TOKENS = listOf("zhuoyitong", "easyabroad", "chujingyi")
    private val OHOS_SUBSTRING_TOKENS = listOf("openharmony", "harmonyos")
    private val CONTAINER_CODEC_SUBSTRINGS = listOf("harmony", "vdec.bridge")

    /**
     * Parses the leading major version integer from a platform version string such as
     * `"5.0.0"`, `"4.2.0.120"`, or `"6"`. Returns `null` when non-numeric.
     */
    internal fun parseMajorVersion(raw: String): Int? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val firstSegment = trimmed.substringBefore('.')
        return firstSegment.toIntOrNull()
    }

    /**
     * Runtime entry point reading [Build] fields and reflective `android.os.SystemProperties`.
     */
    fun detect(codecNames: List<String> = emptyList()): ContainerCompatReport {
        val props = LinkedHashMap<String, String>(PROBED_PROPERTY_KEYS.size)
        for (key in PROBED_PROPERTY_KEYS) {
            val value = readSystemProperty(key)
            if (value.isNotEmpty()) {
                props[key] = value
            }
        }
        val snapshot = EnvironmentSnapshot(
            manufacturer = safeBuildString { Build.MANUFACTURER },
            brand = safeBuildString { Build.BRAND },
            model = safeBuildString { Build.MODEL },
            device = safeBuildString { Build.DEVICE },
            hardware = safeBuildString { Build.HARDWARE },
            board = safeBuildString { Build.BOARD },
            product = safeBuildString { Build.PRODUCT },
            fingerprint = safeBuildString { Build.FINGERPRINT },
            sdkInt = Build.VERSION.SDK_INT,
            properties = props,
            codecNames = codecNames,
        )
        return detect(snapshot)
    }

    /**
     * Pure deterministic detection from an [EnvironmentSnapshot].
     *
     * Note: `hw_sc.build.platform.version` alone marks a container ONLY when its major version is
     * `>= 5` (HarmonyOS NEXT / 5.x+ pure Harmony container). Legacy HarmonyOS 2–4 Android devices
     * (e.g. `4.2.0`) are NOT treated as containers unless corroborated by `ro.build.ohos.*`, DroI
     * properties/tokens, or `codec:huawei_sw_only`.
     */
    fun detect(snapshot: EnvironmentSnapshot): ContainerCompatReport {
        val markers = LinkedHashSet<String>()
        var isHarmony = false
        var isDroi = false
        var legacyHarmonyPlatformMarker: String? = null

        val manufacturerLower = snapshot.manufacturer.trim().lowercase()
        val brandLower = snapshot.brand.trim().lowercase()
        val isHuaweiOrHonor = manufacturerLower.contains("huawei") ||
            manufacturerLower.contains("honor") ||
            brandLower.contains("huawei") ||
            brandLower.contains("honor")

        // 1. Inspect SystemProperties markers (HarmonyOS / OpenHarmony / DroI)
        for ((rawKey, rawValue) in snapshot.properties) {
            val key = rawKey.trim()
            val value = rawValue.trim()
            if (key.isEmpty() || value.isEmpty()) continue
            val keyLower = key.lowercase()
            when {
                keyLower == "hw_sc.build.platform.version" -> {
                    val major = parseMajorVersion(value)
                    if (major != null && major >= 5) {
                        isHarmony = true
                        markers.add("prop:$key=$value")
                    } else {
                        legacyHarmonyPlatformMarker = "prop:$key=$value"
                    }
                }
                keyLower.startsWith("ro.build.ohos.") -> {
                    isHarmony = true
                    markers.add("prop:$key=$value")
                }
                keyLower.startsWith("ro.droi.") || keyLower.startsWith("persist.droi.") -> {
                    isDroi = true
                    markers.add("prop:$key=$value")
                }
            }
        }

        // 2. Inspect Build fields for DroI / OHOS container fingerprints
        val buildFields = listOf(
            "manufacturer" to snapshot.manufacturer,
            "brand" to snapshot.brand,
            "model" to snapshot.model,
            "device" to snapshot.device,
            "hardware" to snapshot.hardware,
            "board" to snapshot.board,
            "product" to snapshot.product,
            "fingerprint" to snapshot.fingerprint,
        )
        for ((fieldName, fieldVal) in buildFields) {
            val lower = fieldVal.trim().lowercase()
            if (lower.isEmpty()) continue
            if (DROI_TOKEN_REGEX.containsMatchIn(lower)) {
                isDroi = true
                markers.add("build:$fieldName=droi")
            }
            for (token in DROI_SUBSTRING_TOKENS) {
                if (lower.contains(token)) {
                    isDroi = true
                    markers.add("build:$fieldName=$token")
                }
            }
            if (OHOS_TOKEN_REGEX.containsMatchIn(lower)) {
                isHarmony = true
                markers.add("build:$fieldName=ohos")
            }
            for (token in OHOS_SUBSTRING_TOKENS) {
                if (lower.contains(token)) {
                    isHarmony = true
                    markers.add("build:$fieldName=$token")
                }
            }
        }

        // 3. Inspect codec names for container proxies or Huawei/Honor software-only containers
        val normalizedCodecs = snapshot.codecNames.map { it.trim() }.filter { it.isNotEmpty() }
        for (codecName in normalizedCodecs) {
            val lower = codecName.lowercase()
            if (DROI_TOKEN_REGEX.containsMatchIn(lower)) {
                isDroi = true
                markers.add("codec:$codecName")
            }
            if (OHOS_TOKEN_REGEX.containsMatchIn(lower)) {
                isHarmony = true
                markers.add("codec:$codecName")
            }
            for (token in CONTAINER_CODEC_SUBSTRINGS) {
                if (lower.contains(token)) {
                    if (token == "harmony") isHarmony = true
                    markers.add("codec:$codecName")
                }
            }
        }
        if (isHuaweiOrHonor && normalizedCodecs.isNotEmpty() &&
            normalizedCodecs.all { VideoCodecSelector.isSoftwareCodecName(it) }
        ) {
            markers.add("codec:huawei_sw_only")
        }

        val isLikelyContainer = isDroi || isHarmony || markers.isNotEmpty()
        if (isLikelyContainer && legacyHarmonyPlatformMarker != null) {
            markers.add(legacyHarmonyPlatformMarker)
        }
        return ContainerCompatReport(
            isLikelyContainer = isLikelyContainer,
            isHuaweiOrHonor = isHuaweiOrHonor,
            isHarmonyContainer = isHarmony,
            isDroiContainer = isDroi,
            markers = markers.toList(),
            manufacturer = snapshot.manufacturer,
            brand = snapshot.brand,
            model = snapshot.model,
            hardware = snapshot.hardware,
            fingerprint = snapshot.fingerprint,
            sdkInt = snapshot.sdkInt,
        )
    }

    internal fun readSystemProperty(key: String): String {
        return try {
            val clazz = Class.forName("android.os.SystemProperties")
            val getMethod = clazz.getMethod("get", String::class.java, String::class.java)
            (getMethod.invoke(null, key, "") as? String)?.trim().orEmpty()
        } catch (_: Throwable) {
            ""
        }
    }

    private inline fun safeBuildString(getter: () -> String?): String {
        return try {
            getter()?.trim().orEmpty()
        } catch (_: Throwable) {
            ""
        }
    }
}
