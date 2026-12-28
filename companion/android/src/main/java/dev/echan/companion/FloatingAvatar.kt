package dev.echan.companion

import android.annotation.SuppressLint
import android.animation.ValueAnimator
import android.app.AppOpsManager
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.view.Display
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.view.WindowManager.LayoutParams
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/** The exact sample shown when the user opened the confirmation, including its connection model. */
internal data class RecordingTarget(val id: String, val epoch: Long, val model: ModelData)

/** One opt-in window for the current connection. No separate service, stream or persisted switch. */
internal class FloatingAvatar(private val service: PlaybackService, private val scope: CoroutineScope) {
    val active = MutableStateFlow(false)
    private val displayPrefs by lazy { service.getSharedPreferences("floating_display", Context.MODE_PRIVATE) }
    private var strolling = false
    private fun savedPlacement() = FloatingPlacement(displayPrefs.getFloat("scale", 1f),
        displayPrefs.getFloat("across", .97f), displayPrefs.getFloat("down", .28f))
    private var placement = FloatingPlacement()
    private var window: AvatarWindow? = null
    private var observer: Job? = null
    private var model: ModelData? = null
    private var bubbleEpoch: Long? = null
    private var sample: RecordingTarget? = null
    val recordingDemo get() = sample != null

    private fun currentSample(feed: Feed) = sample?.let {
        it.id == feed.demoSource && it.epoch == feed.demoEpoch && it.model === service.connection.model.value
    } == true

    fun canRecordSample(stream: Stream): Boolean = active.value && stream.session == sample?.id &&
        currentSample(service.receiver.state.value) && allowed() && unlocked() &&
        service.connection.model.value === model

    private fun unlocked() = service.getSystemService(PowerManager::class.java).isInteractive &&
        !service.getSystemService(KeyguardManager::class.java).isKeyguardLocked

    private fun allowed() = Settings.canDrawOverlays(service) && service.receiver.state.value.let {
        it.online && it.form == null
    }

    private val permission = AppOpsManager.OnOpChangedListener { _, _ ->
        scope.launch { if (active.value && !allowed()) close() }
    }

    private val screen = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (!active.value) return
            if (intent.action == Intent.ACTION_SCREEN_OFF || !unlocked()) {
                if (recordingDemo) close() else detach()
            } else attach()
        }
    }

    fun show() = open(null)
    fun showRecording(target: RecordingTarget) = open(target)

    private fun open(target: RecordingTarget?): Boolean {
        if (!allowed() || !unlocked()) {
            close()
            return false
        }
        val data = service.connection.model.value ?: return false
        if (active.value) return model === data && sample == target
        if (target != null) {
            val feed = service.receiver.state.value
            if (feed.playing != null || feed.demoSource != target.id ||
                feed.demoEpoch != target.epoch || data !== target.model) return false
            sample = target
            bubbleEpoch = feed.captionEpoch
        }
        placement = savedPlacement()
        strolling = false
        model = data
        active.value = true
        try {
            service.getSystemService(AppOpsManager::class.java).startWatchingMode(
                AppOpsManager.OPSTR_SYSTEM_ALERT_WINDOW, service.packageName, permission)
            ContextCompat.registerReceiver(service, screen, IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_USER_PRESENT)
            }, ContextCompat.RECEIVER_NOT_EXPORTED)
            attach()
            if (active.value) observer = scope.launch {
                service.connection.model.combine(service.receiver.state) { current, feed ->
                    if (current !== data || !feed.online || feed.form != null) null else feed
                }.collect { feed ->
                    if (feed == null || (recordingDemo && !currentSample(feed))) close() else {
                        if (!feed.captions || bubbleEpoch != feed.captionEpoch) bubbleEpoch = null
                        window?.update(feed)
                    }
                }
            }
        } catch (_: RuntimeException) {
            failed()
        }
        return active.value
    }

    private fun attach() {
        val data = model ?: return
        if (data !== service.connection.model.value || !allowed()) return close()
        if (window != null || !unlocked()) return
        try {
            val display = service.getSystemService(DisplayManager::class.java)
                .getDisplay(Display.DEFAULT_DISPLAY) ?: return failed()
            val context = service.createWindowContext(display, LayoutParams.TYPE_APPLICATION_OVERLAY, null)
            val next = AvatarWindow(context, data)
            window = next
            next.attach()
        } catch (_: RuntimeException) {
            // Access, display or provider can disappear between the check and addView.
            failed()
        }
    }

    private fun openApp(): Boolean {
        close()
        return try {
            service.startActivity(Intent(service, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            true
        } catch (_: RuntimeException) {
            service.receiver.notice("ホーム画面からアプリを開いてください")
            false
        }
    }

    private fun failed() {
        close()
        service.receiver.notice("小窓を表示できませんでした。権限と接続を確認してください")
    }

    private fun detach() {
        val prior = window
        window = null
        prior?.dispose()
    }

    fun close() {
        if (!active.value) return
        val captured = sample?.id
        sample = null
        active.value = false
        bubbleEpoch = null
        observer?.cancel()
        observer = null
        model = null
        runCatching { service.unregisterReceiver(screen) }
        runCatching { service.getSystemService(AppOpsManager::class.java).stopWatchingMode(permission) }
        detach()
        if (captured != null && service.output.isRecordableSample(captured)) service.receiver.stop()
    }

    private inner class AvatarWindow(context: Context, data: ModelData) {
        private val manager = context.getSystemService(WindowManager::class.java)
        private val avoid = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or
            WindowInsets.Type.ime()
        // rawX is measured from the physical left in every layout direction.
        @SuppressLint("RtlHardcoded")
        private val params = LayoutParams(1, 1, LayoutParams.TYPE_APPLICATION_OVERLAY,
            LayoutParams.FLAG_NOT_FOCUSABLE or LayoutParams.FLAG_ALT_FOCUSABLE_IM or
                LayoutParams.FLAG_HARDWARE_ACCELERATED or (if (recordingDemo) 0 else LayoutParams.FLAG_SECURE),
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.LEFT
            setFitInsetsTypes(avoid)
        }
        private val bubble = FloatingBubble(context, manager, placement, avoid, scope, recordingDemo)
        // A new window, including after unlock, must not replay the last visible caption.
        private var observed = service.receiver.state.value.caption
        private val stroll = Stroll()
        private var walking: Job? = null
        private var keyboard = false
        val root = FloatingView(context, placement, ::move, ::refit, { openApp() }, {
            bubble.hide()
            service.receiver.stop()
        }, ::close, ::toggleBubbles) {
            displayPrefs.edit {
                putFloat("scale", it)
                putFloat("across", placement.across)
                putFloat("down", placement.down)
            }
        }.apply {
            if (!recordingDemo) {
                onTouchStart = stroll::pause
                onStroll = {
                    strolling = !strolling
                    scheduleWalk()
                    strolling
                }
                walking(strolling)
            }
            shortcuts = {
                fun available() = window === this@AvatarWindow && !recordingDemo && allowed() && unlocked()
                if (!available()) AvatarShortcuts() else {
                    val captured = service.receiver.floatingShortcuts(::openApp)
                    AvatarShortcuts(
                        reply = captured.reply?.let { action -> { if (available()) action() } },
                        repeat = captured.repeat?.let { action -> { if (available()) action() } }
                    )
                }
            }
        }
        private val renderer = StageRenderer(context, data, service, floating = true,
            onLoading = root::loading, walking = { stroll.direction },
            interacting = { root.occupied || keyboard }) {
            if (window === this) failed()
        }
        private var drawing: Job? = null

        private fun scheduleWalk() {
            walking?.cancel()
            stroll.pause()
            if (!strolling || recordingDemo || window !== this) return
            walking = scope.launch {
                while (isActive && window === this@AvatarWindow) {
                    val feed = service.receiver.state.value
                    val free = root.isShown && !root.occupied && !keyboard && !bubble.showing &&
                        feed.playing == null && feed.form == null && feed.online &&
                        ValueAnimator.areAnimatorsEnabled()
                    val frame = stroll.tick(SystemClock.uptimeMillis(), placement, free)
                    if (frame != null) {
                        if (!allowed() || !unlocked()) {
                            stroll.pause()
                            continue
                        }
                        move(frame)
                    }
                    delay(if (stroll.direction == 0) 250L else 16L)
                }
            }
        }

        private fun toggleBubbles() {
            val feed = service.receiver.state.value
            if (window !== this || !feed.captions || !allowed() || !unlocked()) return
            bubbleEpoch = if (bubbleEpoch == feed.captionEpoch) null else feed.captionEpoch
            observed = feed.caption
            update(feed)
        }

        fun update(feed: Feed) {
            if (feed !== service.receiver.state.value || (recordingDemo && !currentSample(feed))) return
            val bubblesEnabled = feed.captions && bubbleEpoch == feed.captionEpoch
            root.playing(feed.playing != null)
            root.bubbles(feed.captions, bubblesEnabled)
            val line = feed.caption
            val fresh = observed !== line
            observed = line
            if (!bubblesEnabled || line == null || line.replay ||
                !line.selectedAtReceipt || !feed.includes(line.session)) {
                bubble.hide()
            } else if (fresh && unlocked() && allowed()) {
                bubble.show(line.text)
            }
        }

        fun attach() {
            update(service.receiver.state.value)
            renderer.view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            root.addView(renderer.view, 0)
            refit()
            manager.addView(root, params)
            drawing = scope.launch { renderer.draw() }
            scheduleWalk()
        }

        private fun refit() {
            if (window !== this) return
            val metrics = manager.currentWindowMetrics
            val insets = metrics.windowInsets.getInsets(avoid)
            val w = metrics.bounds.width() - insets.left - insets.right
            val h = metrics.bounds.height() - insets.top - insets.bottom
            keyboard = metrics.windowInsets.isVisible(WindowInsets.Type.ime())
            if (keyboard || w != placement.areaWidth || h != placement.areaHeight) stroll.pause()
            move(placement.refit(w, h, root.resources.displayMetrics.density, bubble::reposition))
        }

        private fun move(frame: FloatingFrame) {
            if (window !== this || (frame.x == params.x && frame.y == params.y &&
                frame.width == params.width && frame.height == params.height)) return
            params.x = frame.x
            params.y = frame.y
            params.width = frame.width
            params.height = frame.height
            if (root.isAttachedToWindow) {
                try {
                    manager.updateViewLayout(root, params)
                    bubble.reposition()
                } catch (_: RuntimeException) {
                    failed()
                }
            }
        }

        fun dispose() {
            bubble.hide()
            walking?.cancel()
            drawing?.cancel()
            if (root.parent != null) runCatching { manager.removeViewImmediate(root) }
            root.removeView(renderer.view)
            renderer.close()
        }
    }
}
