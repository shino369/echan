package dev.echan.companion

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.util.Base64
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.webkit.WebViewAssetLoader
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import org.json.JSONObject
import java.io.ByteArrayInputStream

private const val DOMAIN = "appassets.androidplatform.net"
private const val STAGE = "https://$DOMAIN/assets/index.html"

/** No fall-through to the network. The paired host can supply data, never executable assets. */
internal class StageContent(context: Context, model: ModelData) {
    private val loader = WebViewAssetLoader.Builder()
        .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context))
        .addPathHandler("/model/") { name ->
            when (name) {
                "rig.json" -> WebResourceResponse("application/json", "utf-8", model.rig.inputStream())
                "rig.p2lrt" -> WebResourceResponse("application/octet-stream", null, model.binary.inputStream())
                else -> null
            }
        }.build()

    fun read(uri: Uri): WebResourceResponse {
        if (uri.scheme == "https" && uri.encodedAuthority == DOMAIN && uri.query == null &&
            uri.fragment == null && uri.encodedPath in allowed) {
            loader.shouldInterceptRequest(uri)?.takeIf { it.data != null }?.let {
                it.setStatusCodeAndReasonPhrase(200, "OK")
                it.responseHeaders = mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff")
                if (uri.path?.endsWith(".js") == true) it.mimeType = "text/javascript"
                return it
            }
        }
        return WebResourceResponse("text/plain", "utf-8", 404, "Not found", emptyMap(),
            ByteArrayInputStream(ByteArray(0)))
    }

    private companion object {
        val allowed = setOf("/model/rig.json", "/model/rig.p2lrt", "/assets/index.html",
            "/assets/stage.js", "/assets/stage.css", "/assets/motions.json", "/assets/player/p2l.js",
            "/assets/player/p2l_runtime.wasm", "/assets/src/renderer/avatar.js") +
            listOf("chunks", "lipsync", "mixer", "motions", "procedural", "protocol", "timeline")
                .map { "/assets/src/shared/$it.js" }
    }
}

/** Both surfaces use the same restricted assets, speech clock and WebGL driver. */
@SuppressLint("SetJavaScriptEnabled")
internal class StageRenderer(
    context: Context,
    model: ModelData,
    private val service: PlaybackService,
    private val floating: Boolean = false,
    private val onLoading: (Boolean) -> Unit = {},
    private val walking: () -> Int = { 0 },
    private val interacting: () -> Boolean = { false },
    private val failure: () -> Unit
) {
    private val content = StageContent(context.applicationContext, model)
    private var ready = false
    private var closed = false
    private var failed = false
    val view = WebView(context).apply {
        setBackgroundColor(android.graphics.Color.TRANSPARENT)
        settings.apply {
            allowFileAccess = false
            allowContentAccess = false
            domStorageEnabled = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptEnabled = true
        }
        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                content.read(request.url)
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                fail()
                return true
            }
        }
        loadUrl(STAGE)
    }

    private fun fail() {
        if (closed || failed) return
        failed = true
        failure()
    }

    fun close() {
        if (closed) return
        closed = true
        view.destroy()
    }

    suspend fun draw() {
        if (closed || failed) return
        val drawing = currentCoroutineContext()
        view.onResume()
        // Each recovery gets a fresh deadline. A hung renderer can also stop replying after ready.
        var lastProgress = SystemClock.elapsedRealtime()
        val motion = CompanionMotion()
        var lastMotion: String? = null
        var lastCue: String? = null
        // The WebView can retain a pose across lifecycle pauses. Resend even a neutral first frame.
        var syncFrame = true
        var sentAudio = false
        var inFlight = false
        var width = 0
        var height = 0
        try {
            while (drawing.isActive && !closed && !failed) {
                if (SystemClock.elapsedRealtime() - lastProgress > 30000) {
                    fail()
                    break
                }
                val window = if (ready) service.output.window() else null
                val cue = service.receiver.expression
                if (!inFlight) {
                    val w = view.width
                    val h = view.height
                    val layout = if (!ready || w != width || h != height)
                        "window.echanLayout?.($w,$h,$floating);" else ""
                    val flow = service.receiver.state.value
                    val active = ready && flow.online && flow.playing == null && flow.form == null &&
                        !service.floating.recordingDemo && !interacting() && ValueAnimator.areAnimatorsEnabled()
                    val direction = if (active) walking() else 0
                    val pose = motion.pose(SystemClock.uptimeMillis(), flow,
                        active && direction == 0 && service.gestures)
                    val action = when (direction) {
                        -1 -> "walk-left"
                        1 -> "walk-right"
                        else -> pose
                    }
                    val command = if (ready && (syncFrame || window != null || sentAudio ||
                            cue != lastCue || action != lastMotion)) {
                        syncFrame = false
                        lastMotion = action
                        sentAudio = window != null
                        lastCue = cue
                        val bytes = window?.let { Base64.encodeToString(it.second, Base64.NO_WRAP) }
                        val pcm = bytes?.let { JSONObject.quote(it) } ?: "null"
                        val name = cue?.let { JSONObject.quote(it) } ?: "null"
                        val move = action?.let { JSONObject.quote(it) } ?: "null"
                        "window.echanFrame?.($pcm,${window?.first ?: 0},$name,$move);"
                    } else ""
                    inFlight = true
                    view.evaluateJavascript(layout + command + "document.documentElement?.dataset.status") {
                        inFlight = false
                        if (drawing.isActive && !closed && !failed) {
                            if (it == "\"error\"") {
                                fail()
                            } else {
                                val rendered = it == "\"ready\"" && w > 0 && h > 0
                                if (rendered || ready) lastProgress = SystemClock.elapsedRealtime()
                                if (rendered) {
                                    width = w
                                    height = h
                                }
                                if (rendered != ready) {
                                    ready = rendered
                                    lastCue = null
                                    lastMotion = null
                                    syncFrame = true
                                    sentAudio = false
                                    onLoading(!ready)
                                }
                            }
                        }
                    }
                }
                delay(if (window == null) 60L else 16L)
            }
        } finally {
            if (!closed && !failed) view.onPause()
        }
    }
}

@Composable internal fun Stage(
    model: ModelData,
    service: PlaybackService,
    modifier: Modifier,
    failure: () -> Unit
) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val onFailure by rememberUpdatedState(failure)
    key(model, service, context) {
        val renderer = remember { StageRenderer(context, model, service) { onFailure() } }
        AndroidView(modifier = modifier, factory = { renderer.view },
            onRelease = { renderer.close() }, update = {})
        LaunchedEffect(renderer, owner) {
            owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { renderer.draw() }
        }
    }
}
