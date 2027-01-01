package dev.echan.companion

import kotlin.math.roundToInt

internal data class FloatingFrame(val x: Int, val y: Int, val width: Int, val height: Int)

/** Positions are relative to the usable frame, excluding system bars, cutouts and keyboard. */
internal class FloatingPlacement(initialScale: Float = 1f, x: Float = .97f, y: Float = .28f) {
    private companion object {
        const val MIN_SCALE = 2f / 3f
        const val MAX_SCALE = 2.5f
    }
    var scale = initialScale.takeIf { it.isFinite() && it in MIN_SCALE..MAX_SCALE } ?: 1f
        private set
    var areaWidth = 1
        private set
    var areaHeight = 1
        private set
    private var density = 1f
    private var limit = MAX_SCALE
    private var layoutVersion = 0L
    var across = x.takeIf { it in 0f..1f } ?: .97f
        private set
    var down = y.takeIf { it in 0f..1f } ?: .28f
        private set
    private var rangeX = 0
    private var rangeY = 0
    var frame = FloatingFrame(0, 0, 1, 1)
        private set

    /** Only the balloon may need moving when a keyboard leaves the avatar in place. */
    fun refit(width: Int, height: Int, density: Float, reposition: () -> Unit): FloatingFrame {
        val previous = frame
        val version = layoutVersion
        val result = fit(width, height, density)
        if (previous == result && version != layoutVersion) reposition()
        return result
    }

    fun fit(availableWidth: Int, availableHeight: Int, density: Float): FloatingFrame {
        if (areaWidth != availableWidth || areaHeight != availableHeight || this.density != density) layoutVersion++
        areaWidth = availableWidth.coerceAtLeast(1)
        areaHeight = availableHeight.coerceAtLeast(1)
        this.density = density
        // A temporary keyboard or rotation must not overwrite the user's preferred scale.
        limit = minOf(MAX_SCALE, areaWidth / (144 * density), areaHeight / (240 * density))
            .coerceAtLeast(MIN_SCALE)
        val unit = density * scale.coerceAtMost(limit)
        val width = (144 * unit).roundToInt().coerceIn(1, areaWidth)
        val height = (240 * unit).roundToInt().coerceIn(1, areaHeight)
        rangeX = (availableWidth - width).coerceAtLeast(0)
        rangeY = (availableHeight - height).coerceAtLeast(0)
        frame = FloatingFrame((across * rangeX).roundToInt(), (down * rangeY).roundToInt(), width, height)
        return frame
    }

    fun pinchAt(x: Float, y: Float) = Pinch(x, y)

    /** Calculate every move from the same anchor so subpixel motion does not accumulate error. */
    inner class Pinch(x: Float, y: Float) {
        private val before = frame
        private val version = layoutVersion
        private val preference = scale
        private val initial = preference.coerceAtMost(limit)
        private val anchorX = x / before.width
        private val anchorY = y / before.height

        fun resize(factor: Float): FloatingFrame {
            if (version != layoutVersion) return frame
            if (!factor.isFinite() || factor <= 0 || !anchorX.isFinite() || !anchorY.isFinite()) return frame
            val next = (initial * factor).coerceIn(MIN_SCALE, limit)
            scale = if (next == initial) preference else next
            val after = fit(areaWidth, areaHeight, density)
            return move(before.x + ((before.width - after.width) * anchorX.coerceIn(0f, 1f)).roundToInt(),
                before.y + ((before.height - after.height) * anchorY.coerceIn(0f, 1f)).roundToInt())
        }
    }

    fun move(x: Int, y: Int): FloatingFrame {
        frame = frame.copy(x = x.coerceIn(0, rangeX), y = y.coerceIn(0, rangeY))
        if (rangeX > 0) across = frame.x.toFloat() / rangeX
        if (rangeY > 0) down = frame.y.toFloat() / rangeY
        return frame
    }
}

/** Use display coordinates: local coordinates change underneath a moving window. */
internal class AvatarDrag(private val slop: Int) {
    private var start: FloatingFrame? = null
    private var downX = 0f
    private var downY = 0f
    private var dragging = false

    fun down(x: Float, y: Float, frame: FloatingFrame) {
        start = frame
        downX = x
        downY = y
        dragging = false
    }

    fun move(x: Float, y: Float, onMove: (Int, Int) -> Unit) {
        val origin = start ?: return
        val dx = x - downX
        val dy = y - downY
        if (dx * dx + dy * dy > slop * slop) dragging = true
        if (dragging) onMove(origin.x + dx.roundToInt(), origin.y + dy.roundToInt())
    }

    fun up(): Boolean {
        val click = start != null && !dragging
        cancel()
        return click
    }

    fun cancel() { start = null }
}
