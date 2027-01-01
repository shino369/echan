package dev.echan.companion

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.nio.ByteBuffer

class ProtocolTest {
    private val origin = "https://host.sample.ts.net:8444"
    private val code = "01".repeat(16)

    @Test fun pairingConsumesOnlyTheFragment() {
        val pair = Pairing.parse(" $origin/#pair=$code ", "")
        assertEquals(origin, pair.origin)
        assertEquals(code, pair.code)
        assertFalse(pair.toString().contains(code))
        assertEquals(code, Pairing.parse(origin, code).code)
    }

    @Test fun rejectsUntrustedOriginsAndAmbiguousInput() {
        for (s in listOf("http://host.sample.ts.net:8444","$origin/other","$origin?code=$code",
            "https://x@host.sample.ts.net","$origin/#foo=bar","https://server.ts.net.evil.test",
            "https://host.sample.ts.net:8444\\@other.test","https://host.sample.ts.net/../")) {
            assertThrows(IllegalArgumentException::class.java) { Pairing.parse(s,code) }
        }
        assertThrows(IllegalArgumentException::class.java) { Pairing.parse("$origin/#pair=$code","f".repeat(32)) }
        assertThrows(IllegalArgumentException::class.java) { Pairing.parse(origin,"123") }
    }

    @Test fun shortBinaryFramesAndOutOfOrderPcmAreRejected() {
        val stream = Stream(2,5,24000,"s1","id")
        fun frame(route:Int=2,id:Int=5,seq:Int=0,bytes:Int=4):ByteArray =
            ByteBuffer.allocate(12+bytes).putInt(route).putInt(id).putInt(seq).array()
        assertNull(stream.append(ByteArray(8)))
        assertNull(stream.append(frame(1)))
        assertNull(stream.append(frame(id=6)))
        assertNull(stream.append(frame(bytes=3)))
        assertNull(stream.append(frame(bytes=65538)))
        assertNull(stream.append(frame(seq=1)))
        assertEquals(4,stream.append(frame())!!.size)
        assertNull(stream.append(frame()))
        assertEquals(4,stream.append(frame(seq=1))!!.size)
        assertEquals(4L,stream.samples)
    }

    @Test fun schedulesCaptionsAtPlaybackHeadAndDropsSkippedCues() {
        val s=Stream(3,4,48000,"s1",null)
        s.line(Line(0,"あ","gentle"))
        s.line(Line(12000,"い","think"))
        s.line(Line(48000,"う","smile"))
        assertNull(s.due(-1))
        assertEquals("あ",s.due(0)?.text)
        assertNull(s.due(1))
        assertEquals("う",s.due(48000)?.text)
        s.line(Line(12000,"late","think"))
        assertNull(s.due(49000))
    }

    @Test fun queueSupportIsExplicitAndTheTicketCannotChangeModesOrRepeat() {
        val grant = checkNotNull(Grant.read(JSONObject().put("sessionId","s1")
            .put("grantId","c".repeat(32)).put("label","Desktop A").put("queued",true)))
        val reply = Reply(grant)
        val preparation = reply.prepare()
        assertTrue(preparation.optBoolean("acceptsQueue"))
        val prepareId = preparation.getString("prepareId")
        val ready = JSONObject().put("type","reply.ready").put("sessionId","s1")
            .put("grantId",grant.id).put("requestId",code)
        assertFalse(reply.ready(ready.put("mode","queue").put("prepareId","f".repeat(32))))
        ready.put("prepareId",prepareId)
        assertFalse(reply.ready(ready.put("mode","unrecognized")))
        assertFalse(reply.ready(ready.put("mode","start")))
        assertFalse(reply.ready(ready.put("mode","steer")))
        val direct = Reply(Grant("s1",grant.id,grant.label))
        assertFalse(direct.ready(JSONObject(ready.toString()).put("mode","queue").apply { remove("prepareId") }))
        assertTrue(reply.ready(ready.put("mode","queue")))
        assertFalse(reply.ready(ready.put("mode","start")))
        assertFalse(reply.ready(ready.put("mode","queue").put("requestId", "d".repeat(32))))
        assertEquals("queue",reply.mode)
        val sent = checkNotNull(reply.send("確認したよ"))
        assertEquals(code,sent.getString("requestId"))
        assertEquals("queue",sent.getString("mode"))
        assertEquals("s1",sent.getString("sessionId"))
        assertNull(reply.send("duplicate"))
        assertFalse(reply.ready(ready.put("mode","start")))
    }

    @Test fun prepareAndSendPinTargetAndDoNotRetryAfterDisconnect() {
        val grant=Grant("s1","b".repeat(32),"Codex A")
        val form=Reply(grant)
        val ready=JSONObject().put("type","reply.ready").put("sessionId","s2")
            .put("grantId",grant.id).put("requestId",code).put("mode","start")
        assertFalse(form.ready(ready))
        assertNull(form.send("x"))
        assertTrue(form.ready(ready.put("sessionId","s1")))
        assertFalse(form.ready(ready.put("mode","steer")))
        assertEquals("start",form.mode)
        assertNull(form.send(" "))
        assertEquals("s1",form.send("続けて")?.getString("sessionId"))
        assertNull(form.send("again"))
        assertEquals("reply.status",form.status()?.getString("type"))
        assertNull(form.status()?.opt("text"))
        assertFalse(form.ready(ready))
    }
}
