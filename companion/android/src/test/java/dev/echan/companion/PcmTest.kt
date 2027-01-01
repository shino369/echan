package dev.echan.companion

import org.junit.Assert.*
import org.junit.Test

class PcmTest {
    @Test fun wrappingDoesNotOverwriteUnheardPcmOrTheLipWindow() {
        val q = PcmQueue(capacity = 6, history = 2)
        fun pcm(vararg nums: Int) = nums.flatMap { listOf(it.toByte(), 0.toByte()) }.toByteArray()
        assertTrue(q.offer(pcm(1, 2, 3, 4)))
        assertFalse(q.offer(pcm(5)))
        assertFalse(q.offer(ByteArray(3)))
        val data = mutableListOf<Byte>()
        fun accept(bytes: ByteArray, start: Int, count: Int): Int {
            val written = count.coerceAtMost(4)
            data.addAll(bytes.slice(start until start + written))
            return written
        }
        assertEquals(2, q.writeTo(::accept))
        assertFalse(q.updateHead(3))
        assertTrue(q.updateHead(2))
        assertArrayEquals(pcm(1, 2), q.window())
        assertTrue(q.offer(pcm(5, 6)))
        assertEquals(2, q.writeTo(::accept))
        assertTrue(q.updateHead(4))
        assertTrue(q.offer(pcm(7, 8)))
        assertArrayEquals(pcm(3, 4), q.window())
        assertEquals(2, q.writeTo(::accept))
        assertEquals(2, q.writeTo(::accept))
        assertEquals(0, q.writeTo(::accept))
        assertTrue(q.updateHead(7))
        assertFalse(q.updateHead(5))
        assertArrayEquals(pcm(6, 7), q.window())
        assertArrayEquals(pcm(1, 2, 3, 4, 5, 6, 7, 8), data.toByteArray())
        assertFalse(q.drained)
        assertTrue(q.updateHead(8))
        assertTrue(q.drained)
    }

    @Test fun silenceBeforeTheFirstFrameAndShortWrites() {
        val q = PcmQueue(8, 3)
        assertArrayEquals(ByteArray(6), q.window())
        assertTrue(q.offer(byteArrayOf(1, 2)))
        assertEquals(0, q.writeTo { _, _, _ -> 0 })
        assertEquals(-1, q.writeTo { _, _, _ -> -3 })
        assertEquals(-1, q.writeTo { _, _, _ -> 1 })
        assertEquals(1, q.writeTo { _, _, n -> n })
        assertTrue(q.updateHead(1))
        assertArrayEquals(byteArrayOf(0, 0, 0, 0, 1, 2), q.window())
    }

    @Test fun headsetDiscoveryCannotForceTheFirstDevice() {
        val gate = OutputGate()
        gate.arm(headphones = true)
        assertFalse(gate.start(12, privateRoute = false))
        assertFalse(gate.armed)
        gate.arm(headphones = true)
        assertTrue(gate.start(31, privateRoute = true))
        assertFalse(gate.safe(12, privateRoute = false))
        assertFalse(gate.armed)
    }

    @Test fun audioRouteRequiresMatchingHeadphonesUntilExplicitRearm() {
        val gate = OutputGate()
        assertFalse(gate.start(4, privateRoute = true))
        gate.arm(headphones = true)
        assertFalse(gate.start(4, privateRoute = false))
        assertFalse(gate.armed)
        gate.arm(headphones = true)
        assertTrue(gate.start(4, privateRoute = true))
        assertTrue(gate.safe(4, privateRoute = true))
        assertFalse(gate.safe(5, privateRoute = true))
        assertFalse(gate.armed)
        gate.arm(headphones = false)
        assertTrue(gate.start(5, privateRoute = false))
        assertTrue(gate.safe(5, privateRoute = false))
        gate.disarm()
        assertFalse(gate.safe(5, privateRoute = false))
    }
}
