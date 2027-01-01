package dev.echan.companion

import android.Manifest
import android.app.AppOpsManager
import android.app.KeyguardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.PixelFormat
import android.os.Looper
import android.os.PowerManager
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager.LayoutParams
import android.view.inspector.WindowInspector
import android.webkit.WebView
import android.widget.TextView
import androidx.core.view.descendants
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSettings
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w411dp-h891dp-420dpi")
class FloatingAvatarTest {
    private val controller by lazy { Robolectric.buildService(PlaybackService::class.java).create() }
    private val service get() = controller.get()
    private val avatar get() = service.floating
    private val main get() = shadowOf(Looper.getMainLooper())
    private val power get() = shadowOf(service.getSystemService(PowerManager::class.java))
    private val lock get() = shadowOf(service.getSystemService(KeyguardManager::class.java))
    private fun windows() = WindowInspector.getGlobalWindowViews().filterIsInstance<FloatingView>()
    private fun button(label: String) = windows().single().descendants
        .filterIsInstance<TextView>().single { it.text == label }

    @Before fun prepare() {
        power.turnScreenOn(true)
        lock.setKeyguardLocked(false)
        ShadowSettings.setCanDrawOverlays(true)
        service.connection.model.value = ModelData("{}".toByteArray(), byteArrayOf(1))
        service.receiver.state.value = Feed(online = true, route = "phone", armed = true,
            playing = "s4", caption = Caption("s4", "private words"))
        main.idle()
    }

    @After fun cleanup() {
        controller.destroy()
        ShadowSettings.setCanDrawOverlays(false)
    }

    @Suppress("DEPRECATION")
    @Test fun requiresManualPermissionModelAndUnlockedScreenOnEachNewStart() {
        val pkg = service.packageManager.getPackageInfo(service.packageName, PackageManager.GET_PERMISSIONS)
        assertTrue(Manifest.permission.SYSTEM_ALERT_WINDOW in pkg.requestedPermissions.orEmpty())
        ShadowSettings.setCanDrawOverlays(false)
        assertFalse(avatar.show())
        ShadowSettings.setCanDrawOverlays(true)
        main.idle()
        assertTrue(windows().isEmpty())
        lock.setKeyguardLocked(true)
        assertFalse(avatar.show())
        lock.setKeyguardLocked(false)
        service.connection.hideModel()
        assertFalse(avatar.show())
        assertFalse(avatar.active.value)
        assertEquals("s4", service.receiver.state.value.playing)
    }

    @Test fun oneTransparentTouchableSecureWindowWithoutSessionTextOrKeyboardFocus() {
        assertTrue(avatar.show())
        assertTrue(avatar.show())
        main.idle()
        val window = windows().single()
        val params = window.layoutParams as LayoutParams
        assertEquals(LayoutParams.TYPE_APPLICATION_OVERLAY, params.type)
        assertEquals(PixelFormat.TRANSLUCENT, params.format)
        assertEquals(1f, params.alpha)
        assertTrue(params.flags and LayoutParams.FLAG_SECURE != 0)
        assertTrue(params.flags and LayoutParams.FLAG_NOT_FOCUSABLE != 0)
        assertTrue(params.flags and LayoutParams.FLAG_ALT_FOCUSABLE_IM != 0)
        assertEquals(0, params.flags and LayoutParams.FLAG_NOT_TOUCHABLE)
        assertTrue(params.width in 100..500 && params.height in 200..800)
        assertFalse(window.descendants.filterIsInstance<TextView>().any { it.text.contains("private") })
        val view = window.descendants.filterIsInstance<WebView>().single()
        assertFalse(view.settings.allowFileAccess)
        assertFalse(view.settings.allowContentAccess)
        assertTrue(view.url.orEmpty().startsWith("https://appassets.androidplatform.net/"))
        assertFalse(button("停止").isShown)
        avatar.close()
        avatar.close()
        assertTrue(windows().isEmpty())
        assertEquals("s4", service.receiver.state.value.playing)
    }

    private fun touch(window: FloatingView, action: Int, x: Float = 112f, y: Float = 110f) {
        val now = android.os.SystemClock.uptimeMillis()
        val event = MotionEvent.obtain(now, now, action, x, y, 0)
        try { window.dispatchTouchEvent(event) } finally { event.recycle() }
    }

    @Test fun longPressPinsTheGrantBeforeOtherCaptionsAndDoesNotSendOrUseTheMic() {
        val state = service.receiver.state
        val grant = Grant("s4", "d".repeat(32), "Codex")
        state.value = state.value.copy(grant = grant, sessions = listOf(Conversation("s4", "Codex", "stop")))
        assertTrue(avatar.show())
        main.idle()
        val root = windows().single()
        touch(root, MotionEvent.ACTION_DOWN)
        state.value = state.value.copy(caption = Caption("s9", "another reply"))
        main.idleFor(850, TimeUnit.MILLISECONDS)
        val form = state.value.form
        assertEquals(grant, form?.grant)
        assertEquals("", form?.draft?.value)
        assertNull(state.value.receipt)
        assertFalse(avatar.active.value)
        assertEquals(MainActivity::class.java.name,
            shadowOf(service.application).nextStartedActivity.component?.className)
    }

    @Test fun longPressCannotTransferToAReissuedGrantOrSurviveADrag() {
        val state = service.receiver.state
        val grant = Grant("s4", "d".repeat(32), "Codex")
        state.value = state.value.copy(grant = grant, sessions = listOf(Conversation("s4", "Codex", "stop")))
        assertTrue(avatar.show())
        main.idle()
        val root = windows().single()
        touch(root, MotionEvent.ACTION_DOWN)
        state.value = state.value.copy(grant = grant.copy(id = "a".repeat(32)))
        main.idleFor(850, TimeUnit.MILLISECONDS)
        touch(root, MotionEvent.ACTION_UP)
        touch(root, MotionEvent.ACTION_DOWN)
        touch(root, MotionEvent.ACTION_MOVE, 20f)
        main.idleFor(850, TimeUnit.MILLISECONDS)
        touch(root, MotionEvent.ACTION_UP, 20f)
        assertNull(state.value.form)
        assertNull(shadowOf(service.application).nextStartedActivity)
        assertTrue(avatar.active.value)
        touch(root, MotionEvent.ACTION_DOWN)
        avatar.close()
        main.idleFor(850, TimeUnit.MILLISECONDS)
        assertNull(state.value.form)
    }

    @Test fun doubleTapReplaysOnceAndSingleTapStillRevealsControls() {
        assertTrue(avatar.show())
        main.idle()
        val root = windows().single()
        var replays = 0
        root.shortcuts = { AvatarShortcuts(repeat = { replays++ }) }
        fun tap() {
            touch(root, MotionEvent.ACTION_DOWN)
            touch(root, MotionEvent.ACTION_UP)
        }
        tap()
        main.idleFor(70, TimeUnit.MILLISECONDS)
        tap()
        main.idleFor(400, TimeUnit.MILLISECONDS)
        assertEquals(1, replays)
        assertFalse(button("停止").isShown)
        tap()
        main.idleFor(400, TimeUnit.MILLISECONDS)
        assertTrue(button("停止").isShown)
        assertEquals(1, replays)
    }

    @Test fun dragMovesHerAndTapRevealsIndependentSpeechAndWindowControls() {
        assertTrue(avatar.show())
        main.idle()
        val window = windows().single()
        val params = window.layoutParams as LayoutParams
        fun touch(action: Int, x: Float, y: Float) {
            val event = MotionEvent.obtain(0, 10, action, x, y, 0)
            try { assertTrue(window.dispatchTouchEvent(event)) } finally { event.recycle() }
        }
        val x = params.x
        touch(MotionEvent.ACTION_DOWN, 230f, 120f)
        touch(MotionEvent.ACTION_MOVE, 112f, 135f)
        touch(MotionEvent.ACTION_UP, 112f, 135f)
        assertEquals(x - 118, params.x)
        assertFalse(button("停止").isShown)
        touch(MotionEvent.ACTION_DOWN, 112f, 125f)
        touch(MotionEvent.ACTION_UP, 113f, 125f)
        main.idle()
        assertTrue(button("停止").isShown)
        assertTrue(button("停止").performClick())
        assertNull(service.receiver.state.value.playing)
        assertTrue(service.receiver.state.value.listening)
        assertTrue(avatar.active.value)
        assertFalse(button("停止").isEnabled)
        button("閉じる").performClick()
        assertFalse(avatar.active.value)
        assertTrue(windows().isEmpty())
    }

    @Test fun draggingPersistsTheRelativePositionForTheNextWindowOwner() {
        assertTrue(avatar.show())
        main.idle()
        val root = windows().single()
        val p = root.layoutParams as LayoutParams
        val oldX = p.x
        touch(root,MotionEvent.ACTION_DOWN, 180f, 130f)
        touch(root,MotionEvent.ACTION_MOVE, 64f, 180f)
        touch(root,MotionEvent.ACTION_UP, 64f, 180f)
        val x = p.x
        val y = p.y
        assertNotEquals(oldX, x)
        avatar.close()
        val scope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Main.immediate)
        val other = FloatingAvatar(service,scope)
        try {
            assertTrue(other.show())
            val next = windows().single().layoutParams as LayoutParams
            assertEquals(x, next.x)
            assertEquals(y, next.y)
        } finally {
            other.close()
            scope.cancel()
        }
    }

    @Test fun realTwoPointerSequenceResizesWithoutClickingAndSavesOnlySize() {
        assertTrue(avatar.show())
        main.idle()
        val root = windows().single()
        val params = root.layoutParams as LayoutParams
        val before = params.width
        fun touch(time: Long, action: Int, span: Float, count: Int = 2) {
            val pointers = Array(count) { i -> MotionEvent.PointerProperties().apply {
                id = i
                toolType = MotionEvent.TOOL_TYPE_FINGER
            } }
            val coords = Array(count) { i -> MotionEvent.PointerCoords().apply {
                x = 145f
                y = 290f + (if (i == 0) -span else span) / 2
                pressure = 1f
                size = 1f
            } }
            val event = MotionEvent.obtain(0, time, action, count, pointers, coords,
                0, 0, 1f, 1f, 0, 0, android.view.InputDevice.SOURCE_TOUCHSCREEN, 0)
            try { assertTrue(root.dispatchTouchEvent(event)) } finally { event.recycle() }
        }
        val second = 1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT
        touch(0, MotionEvent.ACTION_DOWN, 240f, 1)
        touch(10, MotionEvent.ACTION_POINTER_DOWN or second, 240f)
        touch(30, MotionEvent.ACTION_MOVE, 340f)
        // A 144dp-wide avatar can be smaller than Android's default scaling threshold.
        assertEquals(before * 340f / 240f, params.width.toFloat(), 1f)
        touch(60, MotionEvent.ACTION_MOVE, 490f)
        touch(75, MotionEvent.ACTION_MOVE, 525f)
        touch(90, MotionEvent.ACTION_MOVE, 570f)
        touch(120, MotionEvent.ACTION_POINTER_UP or second, 570f)
        touch(130, MotionEvent.ACTION_UP, 570f, 1)
        assertEquals(before * 570f / 240f, params.width.toFloat(), 1f)
        assertFalse(button("停止").isShown)
        assertEquals("s4", service.receiver.state.value.playing)
        val resized = params.width
        avatar.close()
        // Reuse the app preferences with a new window owner.
        val scope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Main.immediate)
        val other = FloatingAvatar(service, scope)
        try {
            assertTrue(other.show())
            assertEquals(resized, (windows().single().layoutParams as LayoutParams).width)
        } finally {
            other.close()
            scope.cancel()
        }
    }

    @Test fun openReturnsToTheAppAndDismissesOnlyTheOverlay() {
        val app = shadowOf(service.application)
        assertTrue(avatar.show())
        main.idle()
        windows().single().performClick()
        button("開く").performClick()
        assertEquals(MainActivity::class.java.name, app.nextStartedActivity.component?.className)
        assertFalse(avatar.active.value)
        assertEquals("s4", service.receiver.state.value.playing)
    }

    private fun broadcast(action: String) {
        service.sendBroadcast(Intent(action))
        main.idle()
    }

    @Test fun screenOffDropsRenderingWhileAudioContinuesAndUnlockRestoresOnlyTheActiveSession() {
        assertTrue(avatar.show())
        power.turnScreenOn(false)
        broadcast(Intent.ACTION_SCREEN_OFF)
        assertTrue(windows().isEmpty())
        assertEquals("s4", service.receiver.state.value.playing)
        lock.setKeyguardLocked(true)
        power.turnScreenOn(true)
        broadcast(Intent.ACTION_SCREEN_ON)
        assertTrue(windows().isEmpty())
        lock.setKeyguardLocked(false)
        broadcast(Intent.ACTION_USER_PRESENT)
        assertEquals(1, windows().size)
        service.receiver.disconnect()
        main.idle()
        assertTrue(windows().isEmpty())
        assertFalse(avatar.active.value)
        broadcast(Intent.ACTION_USER_PRESENT)
        assertTrue(windows().isEmpty())
    }

    @Test fun revokingSpecialAccessOrHidingTheModelRemovesTheWindowImmediately() {
        assertTrue(avatar.show())
        ShadowSettings.setCanDrawOverlays(false)
        val ops = service.getSystemService(AppOpsManager::class.java)
        shadowOf(ops).setMode(AppOpsManager.OPSTR_SYSTEM_ALERT_WINDOW, service.applicationInfo.uid,
            service.packageName, AppOpsManager.MODE_IGNORED)
        main.idle()
        assertFalse(avatar.active.value)
        assertTrue(windows().isEmpty())
        ShadowSettings.setCanDrawOverlays(true)
        assertTrue(avatar.show())
        service.connection.hideModel()
        main.idle()
        assertTrue(windows().isEmpty())
        assertFalse(avatar.active.value)
    }

    @Test fun failureToLoadDoesNotLeaveAnInvisibleTouchTargetOrInterruptAudio() {
        assertTrue(avatar.show())
        main.idleFor(31, TimeUnit.SECONDS)
        assertTrue(windows().isEmpty())
        assertFalse(avatar.active.value)
        assertEquals("s4", service.receiver.state.value.playing)
    }

    private fun measuredWebView(): org.robolectric.shadows.ShadowWebView {
        val root = windows().single()
        root.measure(View.MeasureSpec.makeMeasureSpec(378, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(630, View.MeasureSpec.EXACTLY))
        root.layout(0, 0, 378, 630)
        val view = root.descendants.filterIsInstance<WebView>().single()
        // ShadowWebView has no layout engine. Simulate Android's match-parent WebView.
        assertEquals(android.view.ViewGroup.LayoutParams.MATCH_PARENT, view.layoutParams.width)
        assertEquals(android.view.ViewGroup.LayoutParams.MATCH_PARENT, view.layoutParams.height)
        view.right = 378
        view.bottom = 630
        assertEquals(378, view.width)
        assertEquals(630, view.height)
        return shadowOf(view)
    }

    private fun assertCompactMenu() {
        val controls = button("停止").parent.parent as android.view.ViewGroup
        assertEquals(2, controls.childCount)
        assertTrue(button("開く").isShown)
        assertTrue(button("閉じる").isShown)
        assertTrue(controls.descendants.filterIsInstance<TextView>().none { it.text.startsWith("お散歩") })
    }

    @Test fun ordinaryMenuContainsOnlyTheTwoControlRows() {
        assertTrue(avatar.show())
        main.idle()
        val root = windows().single()
        root.performClick()
        measuredWebView()
        assertCompactMenu()
        assertNotNull(button("停止").compoundDrawables[1])
    }

    @Test fun idleGesturesAndSpeechKeepTheDraggedPosition() {
        val state = service.receiver.state
        state.value = state.value.copy(playing = null, caption = null)
        assertTrue(avatar.show())
        main.idle()
        val root = windows().single()
        val web = measuredWebView()
        val p = root.layoutParams as LayoutParams
        val start = p.x
        touch(root, MotionEvent.ACTION_DOWN, 200f)
        touch(root, MotionEvent.ACTION_MOVE, 120f)
        touch(root, MotionEvent.ACTION_UP, 120f)
        assertEquals(start - 80, p.x)
        val position = p.x to p.y
        var gesture = false
        repeat(190) { tick ->
            if (tick == 150) state.value = state.value.copy(playing = "s4")
            main.idleFor(200, TimeUnit.MILLISECONDS)
            if (web.lastEvaluatedJavascript.contains("echanFrame?.(null,0,null,\"")) gesture = true
            web.lastEvaluatedJavascriptCallback.onReceiveValue("\"ready\"")
            assertEquals(position, p.x to p.y)
        }
        assertTrue(gesture)
        avatar.close()
        assertTrue(avatar.show())
        main.idle()
        val next = windows().single().layoutParams as LayoutParams
        assertEquals(position, next.x to next.y)
    }

    @Test fun resumingAnExistingRendererClearsItsPreviousPose() {
        val scope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Main.immediate)
        val stage = StageRenderer(service, checkNotNull(service.connection.model.value), service) { fail() }
        val web = shadowOf(stage.view)
        stage.view.right = 320
        stage.view.bottom = 480
        val state = service.receiver.state
        state.value = Feed(online = true, allShared = true)
        try {
            val first = scope.launch { stage.draw() }
            web.lastEvaluatedJavascriptCallback.onReceiveValue("\"ready\"")
            main.idleFor(60, TimeUnit.MILLISECONDS)
            web.lastEvaluatedJavascriptCallback.onReceiveValue("\"ready\"")
            service.receiver.receive(message("state", "sessionId" to "s4", "kind" to "pre_tool"))
            main.idleFor(60, TimeUnit.MILLISECONDS)
            assertTrue(web.lastEvaluatedJavascript.contains("\"focus\""))
            first.cancel()
            state.value = state.value.copy(sessions = emptyList())
            scope.launch { stage.draw() }
            assertTrue(web.lastEvaluatedJavascript.contains("echanFrame?.(null,0,null,null)"))
        } finally {
            scope.cancel()
            stage.close()
        }
    }

    @Test fun recoveringAfterLongUseRestoresTheIndicatorAndStartsANewDeadline() {
        assertTrue(avatar.show())
        main.idle()
        val web = measuredWebView()
        fun reply(status: String) {
            main.idleFor(80, TimeUnit.MILLISECONDS)
            web.lastEvaluatedJavascriptCallback.onReceiveValue("\"$status\"")
        }
        reply("loading")
        reply("ready")
        assertFalse(button("読込中…").isShown)
        repeat(4) {
            main.idleFor(10, TimeUnit.SECONDS)
            reply("ready")
        }
        reply("loading")
        assertTrue(button("読込中…").isShown)
        main.idleFor(1, TimeUnit.SECONDS)
        reply("ready")
        assertTrue(avatar.active.value)
        assertFalse(button("読込中…").isShown)
        reply("error")
        assertTrue(windows().isEmpty())
        assertEquals("s4", service.receiver.state.value.playing)
    }

    @Test fun stalledWebViewAfterAReadyFrameDoesNotCaptureTapsIndefinitely() {
        assertTrue(avatar.show())
        main.idle()
        val web = measuredWebView()
        web.lastEvaluatedJavascriptCallback.onReceiveValue("\"loading\"")
        main.idleFor(80, TimeUnit.MILLISECONDS)
        web.lastEvaluatedJavascriptCallback.onReceiveValue("\"ready\"")
        assertFalse(button("読込中…").isShown)
        main.idleFor(31, TimeUnit.SECONDS)
        assertTrue(windows().isEmpty())
        assertEquals("s4", service.receiver.state.value.playing)
    }

    private fun bubbles() = WindowInspector.getGlobalWindowViews().filterIsInstance<SpeechBalloon>()

    private fun enablePcCaptions() {
        val receiver = service.receiver
        receiver.state.value = receiver.state.value.copy(captions = true, selected = "s4", sessions = listOf(
            Conversation("s4", "private project", "stop"), Conversation("s5", "other", "stop")))
        main.idle()
    }

    private fun caption(text: String, id: String = "s4") {
        service.receiver.receive(org.json.JSONObject().put("v", 1).put("type", "speech.caption")
            .put("sessionId", id).put("lines", org.json.JSONArray().put(org.json.JSONObject().put("text", text))))
        main.idle()
    }

    private fun toggle() = windows().single().descendants.filterIsInstance<TextView>()
        .single { it.text.startsWith("吹き出し") }

    @Test fun localChoiceNeverEnablesThePcOrRevealsAnExistingOrUnselectedCaption() {
        assertTrue(avatar.show())
        main.idle()
        windows().single().performClick()
        assertFalse(toggle().isEnabled)
        toggle().performClick()
        assertFalse(service.receiver.state.value.captions)
        enablePcCaptions()
        assertTrue(toggle().isEnabled)
        caption("old")
        assertTrue(bubbles().isEmpty())
        toggle().performClick()
        assertTrue(toggle().text.endsWith("オン"))
        assertTrue(bubbles().isEmpty())
        caption("another session", "s5")
        assertTrue(bubbles().isEmpty())
        caption("新しい字幕")
        val balloon = bubbles().single()
        val label = balloon.descendants.filterIsInstance<TextView>().single()
        assertEquals("新しい字幕", label.text.toString())
        val params = balloon.layoutParams as LayoutParams
        assertTrue(params.flags and LayoutParams.FLAG_SECURE != 0)
        assertTrue(params.flags and LayoutParams.FLAG_NOT_TOUCHABLE != 0)
        assertTrue(params.flags and LayoutParams.FLAG_NOT_FOCUSABLE != 0)
        assertTrue(params.alpha in .01f..0.8f)
        val initial = windows().single().layoutParams as LayoutParams
        assertTrue(params.x >= 0 && params.y >= 0 && params.y + params.height <= initial.y)
        toggle().performClick()
        assertTrue(bubbles().isEmpty())
        assertTrue(service.receiver.state.value.captions)
        toggle().performClick()
        service.receiver.notice("different state")
        main.idle()
        assertTrue(bubbles().isEmpty())
        caption("新しい字幕")
        assertEquals(1, bubbles().size)
        service.receiver.state.value = service.receiver.state.value.copy(captions = false)
        main.idle()
        assertTrue(bubbles().isEmpty())
        assertFalse(toggle().isEnabled)
        enablePcCaptions()
        caption("still private")
        assertTrue(bubbles().isEmpty())
    }

    @Test fun queuedDuringLockIsNotShown() { deferredWhilePrivate(true) }
    @Test fun queuedBeforeOptInIsNotShown() { deferredWhilePrivate(false) }

    private fun deferredWhilePrivate(locking: Boolean) {
        val r = service.receiver
        enablePcCaptions()
        r.state.value = r.state.value.copy(allShared = true, generation = 2, playing = null, caption = null)
        val speaker = org.robolectric.shadows.AudioDeviceInfoBuilder.newBuilder()
            .setType(android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER).build()
        org.robolectric.shadows.ShadowAudioTrack.setRoutedDevice(speaker)
        r.arm(false)
        assertTrue(avatar.show())
        main.idle()
        if (locking) toggle().performClick()
        r.receive(message("speech.begin", "sessionId" to "s4", "streamId" to 7,
            "routeGen" to 2, "codec" to "pcm_s16le", "rate" to 24000))
        assertEquals("s4", r.state.value.playing)
        if (locking) {
            power.turnScreenOn(false)
            broadcast(Intent.ACTION_SCREEN_OFF)
        }
        r.receive(message("speech.caption", "sessionId" to "s5", "reason" to "muted",
            "lines" to org.json.JSONArray().put(org.json.JSONObject().put("text", "test-pending"))))
        main.idle()
        assertTrue(bubbles().isEmpty())
        if (locking) {
            power.turnScreenOn(true)
            broadcast(Intent.ACTION_USER_PRESENT)
        } else toggle().performClick()
        assertTrue(bubbles().isEmpty())
        assertEquals("s4", r.state.value.playing)
        r.receive(message("speech.cancel", "streamId" to 7, "routeGen" to 2))
        main.idle()
        assertEquals("test-pending", r.state.value.caption?.text)
        assertEquals("Should stay out of the overlay", 0, bubbles().size)
    }

    @Test fun captionExpiresAndIsNeverReplayedOnUnlockOrReopening() {
        enablePcCaptions()
        assertTrue(avatar.show())
        main.idle()
        toggle().performClick()
        caption("fixed subtitle")
        assertEquals(1, bubbles().size)
        main.idleFor(15, TimeUnit.SECONDS)
        assertTrue(bubbles().isEmpty())
        caption("fixed subtitle")
        assertEquals(1, bubbles().size)
        power.turnScreenOn(false)
        broadcast(Intent.ACTION_SCREEN_OFF)
        assertTrue(bubbles().isEmpty())
        caption("届いたのはロック中")
        power.turnScreenOn(true)
        broadcast(Intent.ACTION_USER_PRESENT)
        assertTrue(bubbles().isEmpty())
        assertTrue(toggle().text.endsWith("オン"))
        caption("after unlock")
        assertEquals(1, bubbles().size)
        avatar.close()
        assertTrue(bubbles().isEmpty())
        assertTrue(avatar.show())
        main.idle()
        assertTrue(toggle().text.endsWith("オフ"))
        caption("new window is private")
        assertTrue(bubbles().isEmpty())
    }

    @Test fun changesOfSelectionAndDisconnectRemoveTheBalloonWithoutWaitingForItsTimer() {
        enablePcCaptions()
        assertTrue(avatar.show())
        main.idle()
        toggle().performClick()
        caption("visible")
        assertEquals(1, bubbles().size)
        val receiver = service.receiver
        receiver.state.value = receiver.state.value.copy(selected = "s5")
        main.idle()
        assertTrue(bubbles().isEmpty())
        receiver.state.value = receiver.state.value.copy(allShared = true)
        main.idle()
        assertTrue(bubbles().isEmpty())
        caption("new caption from shared session")
        assertEquals(1, bubbles().size)
        receiver.disconnect()
        main.idle()
        assertTrue(bubbles().isEmpty())
        assertTrue(windows().isEmpty())
    }

    @Test fun aCaptionFollowsTheAvatarAtBothCornersAndCanFitAShortJapaneseLine() {
        val context = service.createWindowContext(service.getSystemService(android.hardware.display.DisplayManager::class.java)
            .getDisplay(android.view.Display.DEFAULT_DISPLAY), LayoutParams.TYPE_APPLICATION_OVERLAY, null)
        val view = SpeechBalloon(context)
        val params = LayoutParams()
        val p = FloatingPlacement()
        val scale = context.resources.displayMetrics.density
        p.fit((411 * scale).toInt(), (840 * scale).toInt(), scale)
        val bottom = p.move(4000, 4000)
        view.label.text = "ふふっ、ピンチで大きくなれたよ♡"
        view.position(p, params)
        assertEquals(bottom.y, params.y + params.height)
        assertTrue(params.x + params.width <= p.areaWidth)
        assertEquals(android.text.Layout.BREAK_STRATEGY_BALANCED, view.label.breakStrategy)
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            assertEquals(android.graphics.text.LineBreakConfig.LINE_BREAK_WORD_STYLE_PHRASE, view.label.lineBreakWordStyle)
        }
        val top = p.move(0, 0)
        view.position(p, params)
        assertTrue(params.x >= 0)
        assertEquals(top.height, params.y)
        assertTrue(params.y + params.height <= p.areaHeight)
    }

    @Test fun withdrawalCannotBeSkippedBetweenTwoSnapshots() {
        enablePcCaptions()
        assertTrue(avatar.show())
        main.idle()
        toggle().performClick()
        caption("live")
        assertEquals(1, bubbles().size)
        fun snapshot(on: Boolean) = message("snapshot", "route" to "phone", "routeGen" to 2,
            "captions" to on, "selectedSession" to "s4",
            "sessions" to org.json.JSONArray().put(org.json.JSONObject().put("sessionId", "s4")))
        service.receiver.receive(snapshot(false))
        service.receiver.receive(snapshot(true))
        caption("must wait for an explicit tap")
        assertTrue(bubbles().isEmpty())
        assertTrue(toggle().text.endsWith("オフ"))
        toggle().performClick()
        caption("visible again")
        assertEquals(1, bubbles().size)
    }

    @Test fun replayCaptionsStayInTheMainApp() {
        enablePcCaptions()
        assertTrue(avatar.show())
        main.idle()
        toggle().performClick()
        caption("live speech")
        assertEquals(1, bubbles().size)
        val receiver = service.receiver
        receiver.state.value = receiver.state.value.copy(caption = Caption("s4", "replay transcript",
            replay = true, selectedAtReceipt = true))
        main.idle()
        assertEquals("replay transcript", receiver.state.value.caption?.text)
        assertTrue(bubbles().isEmpty())
    }

    @Test fun keyboardSizedAreaLeavesRoomToDragAndDoesNotPutTextOnHerFace() {
        val p = FloatingPlacement()
        val density = service.resources.displayMetrics.density
        val h = (90 * density).toInt()
        val w = (740 * density).toInt()
        p.fit(w, h, density)
        val actor = p.move(120, 0)
        val root = FloatingView(service, p, {}, {}, {}, {}, {})
        root.performClick()
        root.measure(View.MeasureSpec.makeMeasureSpec(actor.width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(actor.height, View.MeasureSpec.EXACTLY))
        root.layout(0, 0, actor.width, actor.height)
        val controls = root.descendants.filterIsInstance<android.widget.LinearLayout>().first()
        assertTrue(controls.top >= h / 4)
        assertTrue(controls.bottom <= h)
        val note = SpeechBalloon(service)
        note.label.text = "長い文章です。".repeat(22)
        val params = LayoutParams()
        if (note.position(p, params)) {
            assertTrue(params.x + params.width <= actor.x || params.x >= actor.x + actor.width)
        }
    }

    @Test fun changingSelectionRightAfterReceiptCannotPublishEarlierPrivateText() {
        enablePcCaptions()
        assertTrue(avatar.show())
        main.idle()
        toggle().performClick()
        val receiver = service.receiver
        receiver.receive(message("speech.caption", "sessionId" to "s5", "lines" to
            org.json.JSONArray().put(org.json.JSONObject().put("text", "before selection"))))
        receiver.state.value = receiver.state.value.copy(selected = "s5")
        assertEquals("before selection", receiver.state.value.caption?.text)
        main.idle()
        assertTrue(bubbles().isEmpty())
        caption("after selection", "s5")
        assertEquals(1, bubbles().size)
    }

    @Test fun changedBoundsRefitTheBubbleWhenTheAvatarStaysInPlace() {
        val p = FloatingPlacement()
        val scale = service.resources.displayMetrics.density
        val w = (740 * scale).toInt()
        val original = p.fit(w, (390 * scale).toInt(), scale)
        val actor = p.move(0, 0)
        val view = SpeechBalloon(service)
        view.label.text = "テスト"
        val params = LayoutParams()
        assertTrue(view.position(p, params))
        assertEquals(actor.height, params.y)
        val after = p.refit(w, original.height + 1, scale) {
            assertTrue(view.position(p, params))
        }
        assertEquals(actor, after)
        assertTrue(params.x >= actor.width)
        assertTrue(params.y + params.height <= p.areaHeight)
    }

    private fun demoTarget() = RecordingTarget("s4", service.receiver.state.value.demoEpoch,
        checkNotNull(service.connection.model.value))

    private fun demoFeed(): Feed {
        val row = org.json.JSONObject().put("sessionId", "s4")
            .put("label", "sample").put("harness", "recording-demo").conversation()!!
        return Feed(online = true, route = "phone", armed = true, selected = "s4",
            sessions = listOf(row), captions = true)
    }

    private fun capturePolicy(id: String = "s4", item: String? = null) =
        service.output.attributesFor(Stream(1, 1, 24000, id, item)).allowedCapturePolicy

    @Test fun sampleRecordingRequiresAnExplicitTapForTheOnlySelectedFixture() {
        val deny = android.media.AudioAttributes.ALLOW_CAPTURE_BY_NONE
        val allow = android.media.AudioAttributes.ALLOW_CAPTURE_BY_ALL
        val demo = demoFeed()
        val receiver = service.receiver
        for (invalid in listOf(demo.copy(online = false), demo.copy(captions = false), demo.copy(armed = false),
            demo.copy(selected = "s5"), demo.copy(allShared = true), demo.copy(playing = "s4"),
            demo.copy(grant = Grant("s4", "a".repeat(32), "private")),
            demo.copy(sessions = listOf(Conversation("s4", "sample", "stop"))),
            demo.copy(sessions = demo.sessions + Conversation("s5", "private", "stop")))) {
            receiver.state.value = invalid
            assertFalse(avatar.showRecording(demoTarget()))
            assertEquals(deny, capturePolicy())
        }
        receiver.state.value = demo
        assertTrue(avatar.show())
        main.idle()
        assertTrue((windows().single().layoutParams as LayoutParams).flags and LayoutParams.FLAG_SECURE != 0)
        assertEquals(deny, capturePolicy())
        avatar.close()
        assertTrue(avatar.showRecording(demoTarget()))
        main.idle()
        assertEquals(0, (windows().single().layoutParams as LayoutParams).flags and LayoutParams.FLAG_SECURE)
        assertEquals(allow, capturePolicy())
        val demoWindow = windows().single()
        demoWindow.performClick()
        assertCompactMenu()
        measuredWebView()
        assertNotNull(button("停止").compoundDrawables[1])
        assertEquals(deny, capturePolicy("s5"))
        assertEquals(deny, capturePolicy(item = "replay"))
        caption("new sample")
        assertEquals(0, (bubbles().single().layoutParams as LayoutParams).flags and LayoutParams.FLAG_SECURE)
        power.turnScreenOn(false)
        broadcast(Intent.ACTION_SCREEN_OFF)
        assertFalse(avatar.active.value)
        assertTrue(bubbles().isEmpty())
        assertEquals(deny, capturePolicy())
        power.turnScreenOn(true)
        broadcast(Intent.ACTION_USER_PRESENT)
        assertTrue(windows().isEmpty())
    }

    @Test fun removingTheDemoSourceEvenBrieflyEndsRecordingPermission() {
        val receiver = service.receiver
        receiver.state.value = demoFeed()
        assertTrue(avatar.showRecording(demoTarget()))
        main.idle()
        fun state(harness: String) = message("state", "sessionId" to "s4", "harness" to harness)
        receiver.receive(state("codex"))
        receiver.receive(state("recording-demo"))
        main.idle()
        assertFalse(avatar.active.value)
        assertEquals(android.media.AudioAttributes.ALLOW_CAPTURE_BY_NONE, capturePolicy())
        assertTrue(avatar.show())
        assertEquals(android.media.AudioAttributes.ALLOW_CAPTURE_BY_NONE, capturePolicy())
    }

    @Test fun aPromptCannotAuthorizeAChangedSampleOrReplacedModelBeforeRecomposition() {
        val receiver = service.receiver
        receiver.state.value = demoFeed()
        val shown = demoTarget()
        val replacement = Conversation("s5", "second", "stop", demo = true)
        receiver.state.value = demoFeed().copy(selected = "s5", sessions = listOf(replacement))
        assertFalse(avatar.showRecording(shown))
        receiver.state.value = demoFeed().copy(demoEpoch = 1)
        assertFalse(avatar.showRecording(shown))
        receiver.state.value = demoFeed()
        service.connection.model.value = ModelData("{}".toByteArray(), byteArrayOf(2))
        assertFalse(avatar.showRecording(shown))
        assertTrue(windows().isEmpty())
        assertEquals(android.media.AudioAttributes.ALLOW_CAPTURE_BY_NONE, capturePolicy())
    }

    @Test fun revocationStopsTheExistingRecordableAudioTrack() {
        val receiver = service.receiver
        receiver.state.value = demoFeed().copy(generation = 2)
        val speaker = org.robolectric.shadows.AudioDeviceInfoBuilder.newBuilder()
            .setType(android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER).build()
        org.robolectric.shadows.ShadowAudioTrack.setRoutedDevice(speaker)
        var track: android.media.AudioTrack? = null
        val observer = org.robolectric.shadows.ShadowAudioTrack.OnAudioDataWrittenListener { sink, _, _ ->
            track = sink
        }
        org.robolectric.shadows.ShadowAudioTrack.addAudioDataListener(observer)
        try {
            receiver.arm(false)
            assertTrue(avatar.showRecording(demoTarget()))
            receiver.receive(message("speech.begin", "sessionId" to "s4", "streamId" to 7,
                "routeGen" to 2, "codec" to "pcm_s16le", "rate" to 24000))
            val original = checkNotNull(track)
            assertEquals(android.media.AudioAttributes.ALLOW_CAPTURE_BY_ALL, original.audioAttributes.allowedCapturePolicy)
            assertEquals(android.media.AudioTrack.PLAYSTATE_PLAYING, original.playState)
            receiver.receive(message("state", "sessionId" to "s4", "harness" to "codex"))
            main.idle()
            assertFalse(avatar.active.value)
            assertNull(receiver.state.value.playing)
            assertEquals(android.media.AudioTrack.STATE_UNINITIALIZED, original.state)
        } finally {
            org.robolectric.shadows.ShadowAudioTrack.removeAudioDataListener(observer)
        }
    }

    @Test fun closingTheRecordingWindowLeavesAnUnrecordableReplayRunning() {
        val receiver = service.receiver
        receiver.state.value = demoFeed().copy(generation = 2)
        receiver.arm(false)
        assertTrue(avatar.showRecording(demoTarget()))
        val replay = Stream(2, 17, 24000, "s4", "item-1")
        val observer = org.robolectric.shadows.ShadowAudioTrack.OnAudioDataWrittenListener { track, _, _ ->
            assertEquals(android.media.AudioAttributes.ALLOW_CAPTURE_BY_NONE, track.audioAttributes.allowedCapturePolicy)
        }
        org.robolectric.shadows.ShadowAudioTrack.addAudioDataListener(observer)
        try {
            receiver.state.value = receiver.state.value.copy(playing = replay.session)
            assertTrue(service.output.start(replay))
            avatar.close()
            assertFalse(avatar.active.value)
            assertEquals("s4", receiver.state.value.playing)
            assertTrue(service.output.offer(ByteArray(256)))
        } finally {
            org.robolectric.shadows.ShadowAudioTrack.removeAudioDataListener(observer)
        }
    }

    @Test fun removingTheTaskDisposesTheWindowAndNeverRestartsIt() {
        assertTrue(avatar.show())
        service.onTaskRemoved(null)
        main.idle()
        assertTrue(windows().isEmpty())
        assertFalse(avatar.active.value)
    }
}
