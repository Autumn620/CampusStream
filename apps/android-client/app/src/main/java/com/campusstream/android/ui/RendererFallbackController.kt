package com.campusstream.android.ui

import android.graphics.SurfaceTexture
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import com.campusstream.android.media.ContainerCompatReport
import com.campusstream.android.storage.StreamSettings

enum class RendererMode(val wireName: String) {
    SURFACE("surface"),
    TEXTURE("texture");

    companion object {
        fun fromWire(raw: String?): RendererMode {
            return if (raw?.trim()?.lowercase() == "texture") TEXTURE else SURFACE
        }
    }
}

data class RendererDecision(
    val mode: RendererMode,
    val reason: String,
    val autoPromoted: Boolean,
)

/**
 * Pure decision policy + lightweight runtime coordinator for SurfaceView vs TextureView selection.
 *
 * - Keeps default settings `rendererMode = "surface"` untouched on normal Android devices.
 * - Automatically boots on `TextureView` when `!rendererUserPinned && (harmonyCompatMode || containerCompat.isLikelyContainer)`.
 * - Promotes `SurfaceView -> TextureView` at runtime on `zero_render` or `surface_configure_fault`.
 */
class RendererFallbackController(
    initialSettings: StreamSettings,
    private val containerCompat: ContainerCompatReport,
    private val persistedPreferredRenderer: String? = null,
    private val onModeChanged: ((RendererDecision) -> Unit)? = null,
) {
    @Volatile
    var activeDecision: RendererDecision = resolveInitialRenderer(
        settings = initialSettings,
        containerCompat = containerCompat,
        persistedPreferredRenderer = persistedPreferredRenderer,
    )
        private set

    var fallbackPromotions: Int = 0
        private set

    val activeMode: RendererMode
        get() = activeDecision.mode

    val activeModeWireName: String
        get() = activeDecision.mode.wireName

    val isTextureActive: Boolean
        get() = activeDecision.mode == RendererMode.TEXTURE

    fun syncFromSettings(settings: StreamSettings, forceReevaluate: Boolean = false): RendererDecision {
        val next = resolveInitialRenderer(
            settings = settings,
            containerCompat = containerCompat,
            persistedPreferredRenderer = if (forceReevaluate) null else persistedPreferredRenderer,
        )
        // Preserve runtime Texture promotion unless user explicitly pinned Surface or cache reset was requested.
        val resolved = if (!forceReevaluate &&
            fallbackPromotions > 0 &&
            activeDecision.mode == RendererMode.TEXTURE &&
            !settings.rendererUserPinned &&
            next.mode == RendererMode.SURFACE
        ) {
            activeDecision
        } else {
            next
        }
        val changed = resolved.mode != activeDecision.mode
        activeDecision = resolved
        if (changed) {
            onModeChanged?.invoke(resolved)
        }
        return resolved
    }

    fun onFallbackSuggested(reason: String): RendererDecision? {
        val promoted = evaluateFallbackPromotion(activeDecision.mode, reason) ?: return null
        fallbackPromotions++
        activeDecision = promoted
        onModeChanged?.invoke(promoted)
        return promoted
    }

    fun resetForCacheClear(settings: StreamSettings): RendererDecision {
        fallbackPromotions = 0
        return syncFromSettings(settings, forceReevaluate = true)
    }

    companion object {
        const val REASON_ZERO_RENDER = "zero_render"
        const val REASON_SURFACE_CONFIGURE_FAULT = "surface_configure_fault"

        fun resolveInitialRenderer(
            settings: StreamSettings,
            containerCompat: ContainerCompatReport,
            persistedPreferredRenderer: String? = null,
        ): RendererDecision {
            val configured = RendererMode.fromWire(settings.rendererMode)
            if (settings.rendererUserPinned) {
                return RendererDecision(
                    mode = configured,
                    reason = "user_pinned",
                    autoPromoted = false,
                )
            }
            if (settings.harmonyCompatMode) {
                return RendererDecision(
                    mode = RendererMode.TEXTURE,
                    reason = "harmony_compat_mode",
                    autoPromoted = configured != RendererMode.TEXTURE,
                )
            }
            if (containerCompat.isLikelyContainer) {
                return RendererDecision(
                    mode = RendererMode.TEXTURE,
                    reason = "container_auto_compat",
                    autoPromoted = configured != RendererMode.TEXTURE,
                )
            }
            if (!persistedPreferredRenderer.isNullOrBlank() &&
                RendererMode.fromWire(persistedPreferredRenderer) == RendererMode.TEXTURE
            ) {
                return RendererDecision(
                    mode = RendererMode.TEXTURE,
                    reason = "persisted_last_good_texture",
                    autoPromoted = configured != RendererMode.TEXTURE,
                )
            }
            return RendererDecision(
                mode = configured,
                reason = "settings_default",
                autoPromoted = false,
            )
        }

        fun evaluateFallbackPromotion(
            currentMode: RendererMode,
            reason: String,
        ): RendererDecision? {
            if (currentMode != RendererMode.SURFACE) return null
            val clean = reason.trim().lowercase()
            if (clean != REASON_ZERO_RENDER && clean != REASON_SURFACE_CONFIGURE_FAULT) {
                return null
            }
            return RendererDecision(
                mode = RendererMode.TEXTURE,
                reason = "fallback:$clean",
                autoPromoted = true,
            )
        }
    }
}

/**
 * Coordinates SurfaceView vs TextureView visibility and MediaCodec Surface binding
 * under the active [RendererFallbackController] mode.
 */
class SessionSurfaceBinder(
    private val surfaceView: SurfaceView,
    private val textureView: TextureView,
    private val fallbackController: RendererFallbackController,
    private val onSurfaceChanged: (Surface?) -> Unit,
    private val onResetDrawMetrics: () -> Unit,
    private val onTextureFrameUpdated: () -> Unit,
    private val onApplyViewportTransform: () -> Unit,
) : TextureView.SurfaceTextureListener, SurfaceHolder.Callback {

    private var textureDecoderSurface: Surface? = null
    private var surfaceHolderReady: Boolean = false
    @Volatile var hasMediaCodecFrameRendered: Boolean = false

    fun attach() {
        surfaceView.holder.addCallback(this)
        textureView.isOpaque = true
        textureView.surfaceTextureListener = this
    }

    fun applyMode(mode: RendererMode) {
        hasMediaCodecFrameRendered = false
        onResetDrawMetrics()
        val targetSurfaceReady = if (mode != RendererMode.TEXTURE) {
            val surf = surfaceView.holder.surface
            surfaceHolderReady && surf != null && surf.isValid
        } else {
            textureView.isAvailable && textureView.surfaceTexture != null
        }
        applyModeTransition(
            mode = mode,
            targetSurfaceReady = targetSurfaceReady,
            detachDecoderSurface = { onSurfaceChanged(null) },
            setSurfaceVisibility = { visible -> surfaceView.visibility = if (visible) View.VISIBLE else View.GONE },
            setTextureVisibility = { visible -> textureView.visibility = if (visible) View.VISIBLE else View.GONE },
            applyViewportTransform = onApplyViewportTransform,
            attachTargetSurface = {
                if (mode != RendererMode.TEXTURE) {
                    val surf = surfaceView.holder.surface
                    if (surfaceHolderReady && surf != null && surf.isValid) onSurfaceChanged(surf)
                } else if (textureView.isAvailable && textureView.surfaceTexture != null) {
                    if (textureDecoderSurface == null || textureDecoderSurface?.isValid != true) {
                        textureDecoderSurface?.release()
                        textureDecoderSurface = Surface(textureView.surfaceTexture)
                    }
                    onSurfaceChanged(textureDecoderSurface)
                }
            },
        )
    }

    override fun surfaceCreated(holder: SurfaceHolder) {
        surfaceHolderReady = true
        if (!fallbackController.isTextureActive) {
            hasMediaCodecFrameRendered = false
            onResetDrawMetrics()
            onSurfaceChanged(holder.surface)
        }
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        surfaceHolderReady = false
        if (!fallbackController.isTextureActive) {
            onResetDrawMetrics()
            onSurfaceChanged(null)
        }
    }

    override fun onSurfaceTextureAvailable(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
        textureDecoderSurface?.release()
        val surf = Surface(surfaceTexture)
        textureDecoderSurface = surf
        if (fallbackController.isTextureActive) {
            hasMediaCodecFrameRendered = false
            onResetDrawMetrics()
            onApplyViewportTransform()
            onSurfaceChanged(surf)
        }
    }

    override fun onSurfaceTextureSizeChanged(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
        if (fallbackController.isTextureActive) onApplyViewportTransform()
    }

    override fun onSurfaceTextureDestroyed(surfaceTexture: SurfaceTexture): Boolean {
        if (fallbackController.isTextureActive) {
            onResetDrawMetrics()
            onSurfaceChanged(null)
        }
        textureDecoderSurface?.release()
        textureDecoderSurface = null
        return true
    }

    override fun onSurfaceTextureUpdated(surfaceTexture: SurfaceTexture) {
        if (fallbackController.isTextureActive) {
            onTextureFrameUpdated()
        }
    }

    fun release() {
        textureDecoderSurface?.release()
        textureDecoderSurface = null
    }

    companion object {
        /**
         * Pure, testable transition order: always detaches the decoder surface via
         * [detachDecoderSurface] BEFORE toggling view visibility when the target surface is not
         * yet ready (symmetric for SURFACE <-> TEXTURE) so the decoder never writes to a dying view.
         */
        fun applyModeTransition(
            mode: RendererMode,
            targetSurfaceReady: Boolean,
            detachDecoderSurface: () -> Unit,
            setSurfaceVisibility: (Boolean) -> Unit,
            setTextureVisibility: (Boolean) -> Unit,
            applyViewportTransform: () -> Unit,
            attachTargetSurface: () -> Unit,
        ) {
            val wantSurface = mode != RendererMode.TEXTURE
            if (!targetSurfaceReady) {
                detachDecoderSurface()
                if (wantSurface) {
                    setTextureVisibility(false)
                    setSurfaceVisibility(true)
                } else {
                    setSurfaceVisibility(false)
                    setTextureVisibility(true)
                }
                applyViewportTransform()
            } else {
                if (wantSurface) {
                    setSurfaceVisibility(true)
                    applyViewportTransform()
                    attachTargetSurface()
                    setTextureVisibility(false)
                } else {
                    setTextureVisibility(true)
                    applyViewportTransform()
                    attachTargetSurface()
                    setSurfaceVisibility(false)
                }
            }
        }
    }
}
