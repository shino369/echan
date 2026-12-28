package dev.echan.companion

import android.annotation.SuppressLint
import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.isVisible
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

/** Only the small local rectangle receives touch. No WebView input or session text here. */
@SuppressLint("ViewConstructor") // Created only by the service. There is no XML inflation.
internal class FloatingView(
    context: Context,
    private val placement: FloatingPlacement,
    private val move: (FloatingFrame) -> Unit,
    private val refit: () -> Unit,
    open: () -> Unit,
    stop: () -> Unit,
    close: () -> Unit,
    toggleBubble: () -> Unit = {},
    private val saveScale: (Float) -> Unit = {}
) : FrameLayout(context) {
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private val drag = AvatarDrag(slop)
    // Resolve at touch down. A second notification must not retarget a held gesture.
    var shortcuts: () -> AvatarShortcuts = { AvatarShortcuts() }
    private var pressedAction: AvatarShortcuts? = null
    private var repeatTap: (() -> Unit)? = null
    private var pendingTap: (() -> Unit)? = null
    private var tapX = 0f
    private var tapY = 0f
    private val tapDistance = ViewConfiguration.get(context).scaledDoubleTapSlop
    private val singleTap = Runnable {
        pendingTap = null
        performClick()
    }
    private val hold = Runnable {
        val action = pressedAction?.reply ?: return@Runnable
        cancelTouch()
        performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
        action()
    }

    private fun cancelTouch() {
        drag.cancel()
        removeCallbacks(hold)
        removeCallbacks(singleTap)
        pressedAction = null
        pendingTap = null
        repeatTap = null
    }

    override fun onDetachedFromWindow() {
        cancelTouch()
        super.onDetachedFromWindow()
    }

    private fun down(event: MotionEvent) {
        val second = pendingTap?.takeIf {
            hypot(event.rawX - tapX, event.rawY - tapY) <= tapDistance
        }
        cancelTouch()
        moved = false
        drag.down(event.rawX, event.rawY, placement.frame)
        if (controls.isVisible) return
        tapX = event.rawX
        tapY = event.rawY
        repeatTap = second
        pressedAction = shortcuts()
        if (pressedAction?.reply != null) postDelayed(hold, ViewConfiguration.getLongPressTimeout().toLong())
    }

    private fun up(): Boolean {
        removeCallbacks(hold)
        val repeat = repeatTap
        val first = pressedAction?.repeat
        repeatTap = null
        pressedAction = null
        if (!drag.up()) {
            if (moved) saveScale(placement.scale)
            moved = false
            return false
        }
        when {
            repeat != null -> repeat()
            first == null -> return true
            else -> {
                pendingTap = first
                postDelayed(singleTap, ViewConfiguration.getDoubleTapTimeout().toLong())
            }
        }
        return false
    }

    private var span = 0f
    private var moved = false
    private var anchor: FloatingPlacement.Pinch? = null
    private var compact = false
    private val icons = mutableMapOf<TextView, Int>()
    private var resizing = false

    // A small avatar can be narrower than ScaleGestureDetector's minimum span.
    private fun pinch(event: MotionEvent) {
        val action = event.actionMasked
        if (event.pointerCount != 2 || action == MotionEvent.ACTION_CANCEL ||
            action == MotionEvent.ACTION_POINTER_UP) {
            if (resizing) saveScale(placement.scale)
            resizing = false
            anchor = null
            span = 0f
            return
        }
        drag.cancel()
        val distance = hypot(event.getX(0) - event.getX(1), event.getY(0) - event.getY(1))
        if (action == MotionEvent.ACTION_POINTER_DOWN) {
            span = distance.coerceAtLeast(slop.toFloat())
            anchor = placement.pinchAt((event.getX(0) + event.getX(1)) / 2,
                (event.getY(0) + event.getY(1)) / 2)
        } else if (action == MotionEvent.ACTION_MOVE && span > 0 && distance > 0) {
            if (!resizing && abs(distance - span) <= slop) return
            resizing = true
            menu(false)
            anchor?.resize(distance / span)?.let(move)
        }
    }
    private fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()
    private fun panel() = GradientDrawable().apply {
        cornerRadius = dp(18).toFloat()
        setColor(0xf5221e39.toInt())
        setStroke(dp(1), 0x665e5484)
    }

    private val loading = TextView(context).apply {
        text = "読込中…"
        setTextColor(0xffece4ff.toInt())
        textSize = 13f
        setPadding(dp(14), dp(8), dp(14), dp(8))
        background = panel()
    }
    private val controls = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        background = panel()
        visibility = GONE
    }
    var onStroll: (() -> Boolean)? = null
    var onTouchStart: (() -> Unit)? = null
    private var touching = false
    val occupied get() = touching || pendingTap != null || controls.isVisible || loading.isVisible
    private val walkButton: TextView
    private val stopButton: TextView
    private val bubbleButton: TextView

    init {
        addView(loading, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.CENTER))
        addView(controls, LayoutParams(LayoutParams.MATCH_PARENT, dp(104), Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL))
        val top = row()
        action(top, "開く", "アプリを開く", R.drawable.ic_open_companion, open)
        bubbleButton = action(top, "吹き出し\nオフ", "吹き出しをオン", 0, toggleBubble)
        walkButton = action(row(), "お散歩　オフ", "お散歩をオン", 0) {
            val enabled = onStroll?.invoke() == true
            walking(enabled)
            menu(false)
        }
        (walkButton.parent as View).visibility = GONE
        val bottom = row()
        stopButton = action(bottom, "停止", "読み上げを停止", R.drawable.ic_stop_speech, stop)
        action(bottom, "閉じる", "小窓を閉じる", R.drawable.ic_dismiss_avatar, close)
        menu(false)
        setOnClickListener { menu(controls.visibility != VISIBLE) }
        setOnApplyWindowInsetsListener { _, insets -> refit(); insets }
    }

    private fun row() = LinearLayout(context).apply {
        controls.addView(this, LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f))
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        controls.layoutParams.width = minOf(dp(164), MeasureSpec.getSize(widthMeasureSpec))
        // Keep a draggable strip above the controls when an IME leaves very little height.
        val height = minOf(dp(if (onStroll == null) 104 else 150),
            MeasureSpec.getSize(heightMeasureSpec) * 3 / 4).coerceAtLeast(1)
        controls.layoutParams.height = height
        val short = height < dp(if (onStroll == null) 92 else 138)
        if (compact != short) {
            compact = short
            for ((button, icon) in icons) {
                button.setPadding(0, if (compact) 0 else dp(6), 0, if (compact) 0 else dp(4))
                button.setCompoundDrawablesWithIntrinsicBounds(0, if (compact) 0 else icon, 0, 0)
            }
        }
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    }

    private fun action(row: LinearLayout, label: String, description: String, icon: Int,
        click: () -> Unit): TextView {
        val button = TextView(context).apply {
            text = label
            contentDescription = description
            setTextColor(0xfff5f0ff.toInt())
            textSize = 11f
            if (icon != 0) setPadding(0, dp(6), 0, dp(4))
            gravity = Gravity.CENTER
            includeFontPadding = false
            compoundDrawablePadding = dp(2)
            setCompoundDrawablesWithIntrinsicBounds(0, icon, 0, 0)
            background = RippleDrawable(ColorStateList.valueOf(0x44dfcfff), null, panel())
            isFocusable = true
            setOnClickListener { click() }
        }
        if (icon != 0) icons[button] = icon
        row.addView(button, LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 1f))
        return button
    }

    fun bubbles(allowed: Boolean, enabled: Boolean) {
        val state = when {
            !allowed -> "字幕なし"
            enabled -> "オン"
            else -> "オフ"
        }
        bubbleButton.isEnabled = allowed
        bubbleButton.alpha = if (allowed) 1f else .60f
        bubbleButton.setTextColor(if (enabled) 0xff87f0ce.toInt() else 0xfff5f0ff.toInt())
        bubbleButton.text = context.getString(R.string.bubble_switch, state)
        bubbleButton.contentDescription = if (!allowed) "PC の字幕がオフです"
            else if (enabled) "吹き出しをオフ" else "吹き出しをオン"
        bubbleButton.stateDescription = state
    }

    fun walking(enabled: Boolean) {
        (walkButton.parent as View).isVisible = onStroll != null
        walkButton.text = if (enabled) "お散歩　オン" else "お散歩　オフ"
        walkButton.contentDescription = if (enabled) "お散歩をオフ" else "お散歩をオン"
        walkButton.stateDescription = if (enabled) "オン" else "オフ"
        walkButton.setTextColor(if (enabled) 0xff87f0ce.toInt() else 0xfff5f0ff.toInt())
    }

    fun playing(active: Boolean) {
        stopButton.isEnabled = active
        stopButton.alpha = if (active) 1f else .48f
    }

    fun loading(show: Boolean) { loading.visibility = if (show) VISIBLE else GONE }

    private fun menu(visible: Boolean) {
        controls.visibility = if (visible) VISIBLE else GONE
        contentDescription = if (visible) "エーちゃんの操作を隠す" else "エーちゃんの操作を表示"
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        cancelTouch()
        anchor = null
        refit()
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        // A complete drag can arrive between two walk ticks.
        if (event.actionMasked == MotionEvent.ACTION_DOWN) onTouchStart?.invoke()
        // Watch the entire sequence even when one finger starts on a menu button.
        touching = event.actionMasked != MotionEvent.ACTION_CANCEL && event.actionMasked != MotionEvent.ACTION_UP
        pinch(event)
        return super.dispatchTouchEvent(event)
    }

    override fun onInterceptTouchEvent(event: MotionEvent): Boolean =
        event.pointerCount > 1 || controls.visibility != VISIBLE || event.y < controls.top ||
            event.x < controls.left || event.x >= controls.right

    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> down(event)
            MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_CANCEL -> cancelTouch()
            MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP -> {
                drag.move(event.rawX, event.rawY) { x, y ->
                    moved = true
                    removeCallbacks(hold)
                    menu(false)
                    move(placement.move(x, y))
                }
                if (event.actionMasked == MotionEvent.ACTION_UP && up()) performClick()
            }
        }
        return true
    }

    override fun performClick(): Boolean = super.performClick()
}
