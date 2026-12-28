package dev.echan.companion

import kotlin.random.Random

/** A local expression, never a request to the PC. New surfaces start without replaying old activity. */
internal class CompanionMotion(private val pick: (Int) -> Int = { Random.nextInt(it) }) {
    private var observed: AvatarEvent? = null
    private var owner: AvatarEvent? = null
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
        if (now >= until || owner?.eligible(feed) == false || (owner != null && event == null)) {
            cue = null
            owner = null
        }
        if (changed && event != null && event.eligible(feed)) {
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
