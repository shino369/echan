package dev.echan.companion

import org.junit.Assert.*
import org.junit.Test

class CompanionMotionTest {
    private val row = Conversation("s1", "project", "pre_tool", muteId = "a".repeat(32))
    private val online = Feed(online = true, allShared = true, sessions = listOf(row))

    @Test fun reactsOnceToFreshSelectedActivityAndYieldsToSpeech() {
        val motion = CompanionMotion { 0 }
        fun step(time: Long, feed: Feed = online) = motion.pose(time, feed, true)
        assertNull(step(0))
        val news = online.copy(activity = AvatarEvent(row))
        assertEquals("focus", step(500, news))
        assertNull(step(650, news.copy(playing = "s1")))
        assertNull(step(720, news))
        val urgent = row.copy(kind = "approval")
        val update = online.copy(activity = AvatarEvent(urgent), sessions = listOf(urgent))
        assertEquals("surprised", step(900, update))
        assertNull(step(1000, update.copy(sessions = emptyList())))
        assertNull(step(1010, update))
        assertNull(step(1030, news.copy(allShared = false, selected = "s2")))
        assertNull(step(1040, news.copy(sessions = listOf(row.copy(muted = true)))))
        assertNull(step(1050, news.copy(sessions = listOf(row.copy(muteId = "b".repeat(32))))))
        assertNull(motion.pose(2000, update, false))
        assertNull(motion.pose(2010, update, true))
    }

    @Test fun idleGesturesStayOccasionalAndDoNotReplayStaleState() {
        val motion = CompanionMotion { 0 }
        val initial = online.copy(activity = AvatarEvent(row))
        assertNull(motion.pose(0, initial, true))
        assertNull(motion.pose(5000, initial, true))
        val first = motion.pose(24000, initial, true)
        assertNotNull(first)
        assertNull(motion.pose(29000, initial, true))
        assertNotEquals(first, motion.pose(53000, initial, true))
        assertNull(motion.pose(53100, initial.copy(online = false), true))
        assertNull(motion.pose(80000, initial, false))
    }
}
