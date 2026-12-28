package dev.echan.companion

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.random.Random

/** A local expression, never a request to the PC. New surfaces start without replaying old activity. */
internal class CompanionMotion(private val pick: (Int) -> Int = { Random.nextInt(it) }) {
    private var observed: Conversation? = null
    private var owner: Conversation? = null
    private var cue: String? = null
    private var until = 0L
    private var next = -1L
    private var quietSince = 0L
    private var previous = -1
    private val idle = listOf("gentle", "think", "wink", "nod", "shy", "sleepy", "yawn")

    fun pose(now: Long, feed: Feed, enabled: Boolean): String? {
        val event = feed.activity
        val changed = observed !== event
        observed = event
        if (!enabled || !feed.online || feed.playing != null || feed.form != null || next < 0) {
            cue = null
            owner = null
            quietSince = now
            next = now + 14000 + pick(9000)
            return null
        }
        fun eligible(row: Conversation) = !row.muted && (feed.allShared || feed.selected == row.id) &&
            feed.sessions.any { it.id == row.id && it.muteId == row.muteId && !it.muted }
        if (now >= until || owner?.let { !eligible(it) } == true) {
            cue = null
            owner = null
        }
        if (changed && event != null && eligible(event)) {
            quietSince = now
            next = now + 16000 + pick(8000)
            if (cue == null || event.kind == "approval" || event.kind == "post_tool_error") {
                cue = when (event.kind) {
                    "pre_tool" -> "focus"
                    "post_tool" -> "nod"
                    "approval" -> "surprised"
                    "post_tool_error" -> "worried"
                    "stop" -> "gentle"
                    else -> null
                }
                owner = event
                until = now + 2300
            }
        } else if (now >= next) {
            val size = if (now - quietSince >= 90000) idle.size else idle.size - 2
            val index = pick(size)
            previous = if (previous == index) (index + 1) % size else index
            cue = idle[previous]
            owner = null
            until = now + 3500
            next = now + 17000 + pick(16000)
        }
        return cue
    }
}

/** Short horizontal walks in the same inset-safe geometry as a drag. Never persist these moves. */
internal class Stroll(private val pick: (Int) -> Int = { Random.nextInt(it) }) {
    var direction = 0
        private set
    private var start = -1L
    private var from = 0
    private var to = 0
    private var ground = 0
    private var travel = 0L

    fun pause() {
        start = -1L
        direction = 0
    }

    fun tick(now: Long, placement: FloatingPlacement, allowed: Boolean): FloatingFrame? {
        val frame = placement.frame
        val room = placement.areaWidth - frame.width
        if (!allowed || room < frame.width / 4) {
            pause()
            return null
        }
        if (start < 0) start = now + 5000 + pick(3000)
        if (now < start) return null
        if (direction == 0) {
            from = frame.x
            ground = frame.y
            direction = if (from * 2 >= room) -1 else 1
            val distance = frame.width * (70 + pick(51)) / 100
            to = (from + distance * direction).coerceIn(0, room)
            travel = ((abs(to - from) * 3300L) / frame.width).coerceIn(1600L, 4600L)
            start = now
        }
        val t = ((now - start).toDouble() / travel).coerceIn(0.0, 1.0)
        val x = from + ((to - from) * (.5 - .5 * cos(PI * t))).roundToInt()
        // A planted step every 420 ms, synchronized with the renderer's alternating hands.
        val lift = abs(sin(PI * (now - start) / 420)) * sin(PI * t)
        val y = ground - (frame.height * .014 * lift).roundToInt()
        if (t >= 1) {
            direction = 0
            start = now + 21000 + pick(24000)
        }
        return placement.move(x, y)
    }
}
