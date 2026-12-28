package dev.echan.companion

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.text.LineBreaker
import android.hardware.input.InputManager
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.WindowManager.LayoutParams
import android.widget.FrameLayout
import android.widget.TextView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/** A separate non-interactive window keeps the avatar's touch rectangle small. */
internal class FloatingBubble(
    private val context: Context,
    private val manager: WindowManager,
    private val placement: FloatingPlacement,
    private val avoid: Int,
    private val scope: CoroutineScope,
    private val recordDemo: Boolean = false
) {
    private var visible: SpeechBalloon? = null
    val showing get() = visible != null
    private var expiry: Job? = null

    @SuppressLint("RtlHardcoded") // Match the actor's physical display coordinates.
    fun show(text: String) {
        hide()
        if (text.isBlank()) return
        val opacity = context.getSystemService(InputManager::class.java).maximumObscuringOpacityForTouch
        if (opacity <= 0) return
        val params = LayoutParams(1, 1, LayoutParams.TYPE_APPLICATION_OVERLAY,
            LayoutParams.FLAG_NOT_TOUCHABLE or LayoutParams.FLAG_NOT_FOCUSABLE or
                LayoutParams.FLAG_ALT_FOCUSABLE_IM or (if (recordDemo) 0 else LayoutParams.FLAG_SECURE),
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.LEFT
            alpha = minOf(.8f, opacity)
            setFitInsetsTypes(avoid)
        }
        val view = SpeechBalloon(context)
        view.label.text = text
        if (!view.position(placement, params)) return
        visible = view
        try {
            manager.addView(view, params)
        } catch (_: RuntimeException) {
            hide()
            return
        }
        expiry = scope.launch {
            delay(4500L + text.length.coerceAtMost(96) * 90L)
            if (visible === view) hide()
        }
    }

    fun reposition() {
        val view = visible ?: return
        val params = view.layoutParams as LayoutParams
        if (!view.position(placement, params)) return hide()
        try {
            manager.updateViewLayout(view, params)
        } catch (_: RuntimeException) {
            hide()
        }
    }

    fun hide() {
        expiry?.cancel()
        expiry = null
        val view = visible ?: return
        visible = null
        view.label.text = ""
        if (view.parent != null) runCatching { manager.removeViewImmediate(view) }
    }
}

/** A short plain-text preview, with the tail pointing toward the avatar even at a screen edge. */
@SuppressLint("ViewConstructor")
internal class SpeechBalloon(context: Context) : FrameLayout(context) {
    private fun dp(n: Int) = (n * resources.displayMetrics.density).roundToInt()
    private val tail = dp(9)
    private val radius = dp(16).toFloat()
    private var anchor = 0f
    private val arrow = Path()
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xfffff8fc.toInt() }
    private val border = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xffdc84b6.toInt() }
    val label = TextView(context).apply {
        maxLines = 4
        gravity = Gravity.CENTER
        breakStrategy = LineBreaker.BREAK_STRATEGY_BALANCED
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            lineBreakWordStyle = android.graphics.text.LineBreakConfig.LINE_BREAK_WORD_STYLE_PHRASE
        }
        ellipsize = TextUtils.TruncateAt.END
        textSize = 15f
        setTextColor(0xff331742.toInt())
        setPadding(dp(14), dp(9), dp(14), dp(9))
        isFocusable = false
    }

    init {
        setWillNotDraw(false)
        addView(label, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
    }

    fun position(placement: FloatingPlacement, params: WindowManager.LayoutParams): Boolean {
        val actor = placement.frame
        val w = placement.areaWidth
        val h = placement.areaHeight
        val gap = dp(6)
        fun measureFor(width: Int) {
            measure(View.MeasureSpec.makeMeasureSpec(width.coerceIn(1, dp(288)), View.MeasureSpec.AT_MOST),
                View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.AT_MOST))
            params.width = measuredWidth.coerceIn(1, w)
            params.height = measuredHeight.coerceIn(1, h)
        }

        val center = actor.x + actor.width / 2
        setPadding(0, 0, 0, tail)
        measureFor(w - 2 * gap)
        val below = actor.y + actor.height
        if (actor.y >= params.height || below + params.height <= h) {
            val above = actor.y >= params.height
            if (!above) setPadding(0, tail, 0, 0)
            val margin = minOf(gap, (w - params.width) / 2)
            params.x = (center - params.width / 2).coerceIn(margin, w - params.width - margin)
            params.y = if (above) actor.y - params.height else below
            anchor = tailCenter(center - params.x, params.width)
        } else {
            // Short landscape or keyboard frame: put it beside her or skip the preview.
            val roomRight = w - actor.x - actor.width
            val onRight = roomRight > actor.x
            val room = maxOf(actor.x, roomRight) - gap
            if (room < dp(96) || h < dp(50)) return false
            setPadding(if (onRight) tail else 0, 0, if (onRight) 0 else tail, 0)
            measureFor(room)
            val head = actor.y + actor.height / 4
            params.x = if (onRight) actor.x + actor.width else actor.x - params.width
            params.y = (head - params.height / 2).coerceIn(0, h - params.height)
            anchor = tailCenter(head - params.y, params.height)
        }
        invalidate()
        return true
    }

    private fun tailCenter(target: Int, span: Int): Float {
        val edge = minOf(radius + tail, span / 2f)
        return target.toFloat().coerceIn(edge, span - edge)
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val left = paddingLeft.toFloat()
        val top = paddingTop.toFloat()
        val right = (width - paddingRight).toFloat()
        val bottom = (height - paddingBottom).toFloat()
        val inset = dp(2).toFloat()
        canvas.drawRoundRect(left, top, right, bottom, radius, radius, border)
        arrow.rewind()
        if (left > 0 || paddingRight > 0) {
            val base = if (left > 0) left else right
            arrow.moveTo(base, anchor - tail)
            arrow.lineTo(if (left > 0) 0f else width.toFloat(), anchor)
            arrow.lineTo(base, anchor + tail)
        } else {
            val base = if (top > 0) top else bottom
            arrow.moveTo(anchor - tail, base)
            arrow.lineTo(anchor, if (top > 0) 0f else height.toFloat())
            arrow.lineTo(anchor + tail, base)
        }
        arrow.close()
        canvas.drawPath(arrow, border)
        canvas.drawRoundRect(left + inset, top + inset, right - inset, bottom - inset,
            radius - inset, radius - inset, fill)
    }
}
