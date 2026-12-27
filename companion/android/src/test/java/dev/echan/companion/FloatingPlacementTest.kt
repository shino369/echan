package dev.echan.companion

import org.junit.Assert.*
import org.junit.Test

class FloatingPlacementTest {
    @Test fun smallTouchableWindowStaysInTheAvailableAreaAndTracksTheChosenEdge() {
        val placement = FloatingPlacement()
        val start = placement.fit(1080, 2200, 2.625f)
        assertEquals(378, start.width)
        assertTrue(start.height in 560..680)
        assertTrue(start.x > 650)
        assertTrue(start.y in 300..900)
        val left = placement.move(-1000, 4000)
        assertEquals(0, left.x)
        assertEquals(2200, left.y + left.height)
        val landscape = placement.fit(2280, 960, 2.625f)
        assertEquals(0, landscape.x)
        assertEquals(960, landscape.y + landscape.height)
        val right = placement.move(5000, -100)
        assertEquals(2280, right.x + right.width)
        assertEquals(0, right.y)
    }

    @Test fun temporaryKeyboardAndRotationPreservePositionEvenWhenTheWindowExactlyFits() {
        val placement = FloatingPlacement()
        placement.fit(412, 802, 1f)
        val chosen = placement.move(113, 376)
        val keyboard = placement.fit(412, 420, 1f)
        assertTrue(keyboard.y + keyboard.height <= 420)
        assertEquals(113, keyboard.x)
        val tiny = placement.fit(90, 110, 1f)
        assertTrue(tiny.width in 1..90 && tiny.height in 1..110)
        assertTrue(tiny.x >= 0 && tiny.y >= 0)
        assertEquals(chosen, placement.fit(412, 802, 1f))
    }

    @Test fun pinchFollowsTheFingerAnchorClampsAtEdgesAndKeepsThePreferredPortraitSize() {
        val p = FloatingPlacement()
        p.fit(420, 880, 1f)
        p.move(100, 240)
        assertEquals(FloatingFrame(64, 180, 216, 360), p.pinchAt(72f, 120f).resize(1.5f))
        val large = p.pinchAt(108f, 180f).resize(8f)
        assertTrue(large.x >= 0 && large.x + large.width <= 420)
        assertTrue(large.y >= 0 && large.y + large.height <= 880)
        assertTrue(large.width > 216)
        val landscape = p.fit(910, 320, 1f)
        assertTrue(landscape.height <= 320)
        assertEquals(large, p.fit(420, 880, 1f))
        val small = p.pinchAt(120f, 90f).resize(.01f)
        assertEquals(96, small.width)
        assertEquals(160, small.height)
        assertEquals(small, p.pinchAt(55f, 110f).resize(0f))
        assertEquals(small, p.pinchAt(0f, 0f).resize(Float.NaN))
        assertEquals(small, p.pinchAt(Float.POSITIVE_INFINITY, 0f).resize(2f))
    }

    @Test fun invalidStoredScaleCannotHideTheAvatar() {
        assertEquals(144, FloatingPlacement(Float.NaN).fit(411, 855, 1f).width)
        assertEquals(144, FloatingPlacement(-1f).fit(411, 855, 1f).width)
        val huge = FloatingPlacement(100f).fit(320, 650, 1f)
        assertTrue(huge.width in 96..320 && huge.height in 160..650)
    }

    @Test fun aLongPinchUsesTheSameAnchorAsASingleLargeMove() {
        val p = FloatingPlacement()
        p.fit(420, 880, 1f)
        p.move(100, 240)
        val pinch = p.pinchAt(48f, 120f)
        for (span in 153..288) pinch.resize(span / 144f)
        assertEquals(FloatingFrame(52, 120, 288, 480), p.frame)
        assertEquals(148, p.frame.x + p.frame.width / 3)
        pinch.resize(1f)
        assertEquals(FloatingFrame(100, 240, 144, 240), p.frame)
    }

    @Test fun outwardPinchAtALandscapeLimitDoesNotReplacePortraitPreference() {
        val p = FloatingPlacement(2.5f)
        val chosen = p.fit(420, 880, 1f)
        val short = p.fit(910, 320, 1f)
        assertEquals(short, p.pinchAt(60f, 40f).resize(1.6f))
        assertEquals(2.5f, p.scale)
        assertEquals(chosen, p.fit(420, 880, 1f))
    }

    @Test fun displayChangeCancelsTheCurrentPinchAndPreservesTheOriginalSize() {
        val p = FloatingPlacement(2f)
        val portrait = p.fit(420, 880, 1f)
        val pinch = p.pinchAt(60f, 40f)
        val fitted = p.fit(420, 320, 1f)
        assertEquals(fitted, pinch.resize(1.1f))
        assertEquals(2f, p.scale)
        assertEquals(portrait, p.fit(420, 880, 1f))
    }

    @Test fun jitterOpensTheMenuButDraggingBackToTheSamePointNeverClicks() {
        val gesture = AvatarDrag(slop = 8)
        val start = FloatingFrame(100, 200, 144, 240)
        val moves = mutableListOf<Pair<Int, Int>>()
        fun move(x: Float, y: Float) = gesture.move(x, y) { a, b -> moves += a to b }
        gesture.down(24f, 48f, start)
        move(26f, 46f)
        assertTrue(gesture.up())
        assertTrue(moves.isEmpty())
        assertFalse(gesture.up())
        gesture.down(24f, 48f, start)
        move(30f, 54f)
        move(124f, 28f)
        move(24f, 48f)
        assertEquals(listOf(106 to 206, 200 to 180, 100 to 200), moves)
        assertFalse(gesture.up())
    }

    @Test fun cancellationOrASecondFingerCannotTriggerAnAction() {
        val gesture = AvatarDrag(slop = 12)
        gesture.down(15f, 20f, FloatingFrame(0, 0, 144, 240))
        gesture.cancel()
        gesture.move(200f, 200f) { _, _ -> fail("unexpected motion") }
        assertFalse(gesture.up())
    }
}
