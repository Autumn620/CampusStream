package com.campusstream.android.ui

import com.campusstream.android.media.ContainerCompatDetector
import com.campusstream.android.media.ContainerCompatReport
import com.campusstream.android.storage.StreamSettings
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RendererFallbackDecisionTest {

    private fun normalDeviceReport(): ContainerCompatReport = ContainerCompatDetector.detect(
        ContainerCompatDetector.EnvironmentSnapshot(
            manufacturer = "Google",
            brand = "google",
            model = "Pixel 8",
            hardware = "shiba",
            sdkInt = 34,
            codecNames = listOf("c2.qti.avc.decoder", "c2.android.avc.decoder"),
        ),
    )

    private fun droiContainerReport(): ContainerCompatReport = ContainerCompatDetector.detect(
        ContainerCompatDetector.EnvironmentSnapshot(
            manufacturer = "HUAWEI",
            brand = "HUAWEI",
            model = "MatePad Pro",
            hardware = "kirin9000w",
            sdkInt = 31,
            properties = mapOf("ro.droi.version" to "2.4.1"),
            codecNames = listOf("c2.android.avc.decoder"),
        ),
    )

    @Test
    fun normalDeviceKeepsSurfaceByDefault() {
        val decision = RendererFallbackController.resolveInitialRenderer(
            settings = StreamSettings(),
            containerCompat = normalDeviceReport(),
        )
        assertEquals(RendererMode.SURFACE, decision.mode)
        assertFalse(decision.autoPromoted)
    }

    @Test
    fun containerDeviceAutoPromotesToTextureWhenNotUserPinned() {
        val decision = RendererFallbackController.resolveInitialRenderer(
            settings = StreamSettings(rendererMode = "surface", rendererUserPinned = false),
            containerCompat = droiContainerReport(),
        )
        assertEquals(RendererMode.TEXTURE, decision.mode)
        assertEquals("container_auto_compat", decision.reason)
        assertTrue(decision.autoPromoted)
    }

    @Test
    fun harmonyCompatModeForcesTextureWhenNotUserPinned() {
        val decision = RendererFallbackController.resolveInitialRenderer(
            settings = StreamSettings(
                rendererMode = "surface",
                rendererUserPinned = false,
                harmonyCompatMode = true,
            ),
            containerCompat = normalDeviceReport(),
        )
        assertEquals(RendererMode.TEXTURE, decision.mode)
        assertEquals("harmony_compat_mode", decision.reason)
        assertTrue(decision.autoPromoted)
    }

    @Test
    fun userPinnedSurfaceIsRespectedEvenInContainer() {
        val decision = RendererFallbackController.resolveInitialRenderer(
            settings = StreamSettings(
                rendererMode = "surface",
                rendererUserPinned = true,
                harmonyCompatMode = true,
            ),
            containerCompat = droiContainerReport(),
        )
        assertEquals(RendererMode.SURFACE, decision.mode)
        assertEquals("user_pinned", decision.reason)
        assertFalse(decision.autoPromoted)
    }

    @Test
    fun runtimeFallbackPromotesSurfaceToTextureOnZeroRenderOrConfigureFault() {
        val transitions = mutableListOf<RendererDecision>()
        val controller = RendererFallbackController(
            initialSettings = StreamSettings(),
            containerCompat = normalDeviceReport(),
            onModeChanged = { transitions.add(it) },
        )
        assertFalse(controller.isTextureActive)

        assertNull(controller.onFallbackSuggested("unrelated_warning"))
        assertFalse(controller.isTextureActive)

        val promoted = controller.onFallbackSuggested(RendererFallbackController.REASON_ZERO_RENDER)
        assertNotNull(promoted)
        assertEquals(RendererMode.TEXTURE, promoted!!.mode)
        assertTrue(controller.isTextureActive)
        assertEquals(1, controller.fallbackPromotions)
        assertEquals(1, transitions.size)

        // Second fallback suggestion while already on Texture is a no-op
        assertNull(controller.onFallbackSuggested(RendererFallbackController.REASON_SURFACE_CONFIGURE_FAULT))
        assertEquals(1, controller.fallbackPromotions)

        // Syncing unpinned settings keeps runtime Texture promotion
        val synced = controller.syncFromSettings(StreamSettings(rendererMode = "surface", rendererUserPinned = false))
        assertEquals(RendererMode.TEXTURE, synced.mode)

        // Cache reset re-evaluates cleanly back to Surface on non-container device
        val afterReset = controller.resetForCacheClear(StreamSettings(rendererMode = "surface", rendererUserPinned = false))
        assertEquals(RendererMode.SURFACE, afterReset.mode)
        assertFalse(controller.isTextureActive)
    }

    @Test
    fun surfaceConfigureFaultPromotesDirectlyFromSurfaceToTexture() {
        val decision = RendererFallbackController.evaluateFallbackPromotion(
            currentMode = RendererMode.SURFACE,
            reason = RendererFallbackController.REASON_SURFACE_CONFIGURE_FAULT,
        )
        assertNotNull(decision)
        assertEquals(RendererMode.TEXTURE, decision!!.mode)
        assertTrue(decision.autoPromoted)
    }

    @Test
    fun applyModeTextureDetachesSurfaceBeforeHidingSurfaceViewWhenTextureUnavailable() {
        val events = mutableListOf<String>()
        SessionSurfaceBinder.applyModeTransition(
            mode = RendererMode.TEXTURE,
            targetSurfaceReady = false,
            detachDecoderSurface = { events.add("detach:null") },
            setSurfaceVisibility = { v -> events.add("surface:$v") },
            setTextureVisibility = { v -> events.add("texture:$v") },
            applyViewportTransform = { events.add("transform") },
            attachTargetSurface = { events.add("attach") },
        )
        assertEquals(
            listOf("detach:null", "surface:false", "texture:true", "transform"),
            events,
        )
    }

    @Test
    fun applyModeSurfaceDetachesTextureBeforeHidingTextureViewWhenSurfaceUnavailable() {
        val events = mutableListOf<String>()
        SessionSurfaceBinder.applyModeTransition(
            mode = RendererMode.SURFACE,
            targetSurfaceReady = false,
            detachDecoderSurface = { events.add("detach:null") },
            setSurfaceVisibility = { v -> events.add("surface:$v") },
            setTextureVisibility = { v -> events.add("texture:$v") },
            applyViewportTransform = { events.add("transform") },
            attachTargetSurface = { events.add("attach") },
        )
        assertEquals(
            listOf("detach:null", "texture:false", "surface:true", "transform"),
            events,
        )
    }

    @Test
    fun applyModeAttachesReadyTargetSurfaceBeforeHidingPreviousView() {
        val events = mutableListOf<String>()
        SessionSurfaceBinder.applyModeTransition(
            mode = RendererMode.TEXTURE,
            targetSurfaceReady = true,
            detachDecoderSurface = { events.add("detach:null") },
            setSurfaceVisibility = { v -> events.add("surface:$v") },
            setTextureVisibility = { v -> events.add("texture:$v") },
            applyViewportTransform = { events.add("transform") },
            attachTargetSurface = { events.add("attach:texture") },
        )
        assertEquals(
            listOf("texture:true", "transform", "attach:texture", "surface:false"),
            events,
        )
    }
}
