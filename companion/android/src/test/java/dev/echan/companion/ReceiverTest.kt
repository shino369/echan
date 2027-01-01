package dev.echan.companion

import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.nio.ByteBuffer

class ReceiverTest {
    private val sent = mutableListOf<JSONObject>()
    private val audio = FakeAudio()
    private val r = Receiver(audio) { sent.add(it) }
    private val grant = JSONObject().put("sessionId", "s1").put("label", "Codex · A")
        .put("grantId", "a".repeat(32))
    private val item = JSONObject().put("sessionId", "s1").put("id", "item-1").put("playable", true)
        .put("lines", JSONArray().put(JSONObject().put("text", "おかえり")))
    private val begin = message("speech.begin", "sessionId" to "s1", "streamId" to 7,
        "routeGen" to 2, "codec" to "pcm_s16le", "rate" to 24000)
    private val ready = message("reply.ready", "sessionId" to "s1", "grantId" to grant.getString("grantId"),
        "requestId" to "b".repeat(32), "mode" to "start")
    private fun snap(reply: Any? = grant, route: String = "phone") =
        message("snapshot", "route" to route, "routeGen" to 2, "reply" to reply, "captions" to true,
            "selectedSession" to "s1", "sessions" to JSONArray().put(grant),
            "inbox" to JSONArray().put(item))
    private fun frame(seq: Int) = ByteBuffer.allocate(16).putInt(2).putInt(7).putInt(seq).putInt(44).array()

    private val muteId = "a".repeat(32)
    private fun shared(muted: Boolean, first: Boolean = false) = snap()
        .put("selectionMode", "all-shared").put("selectedSession", JSONObject.NULL)
        .put("sessions", JSONArray().put(grant.put("muted", first).put("muteId", "b".repeat(32)))
            .put(JSONObject().put("sessionId", "s2").put("label", "語音 · agy")
                .put("muteId", muteId).put("muted", muted)))

    @Test fun aLaterSelectionCannotAdmitAnEarlierEventBetweenFrames() {
        val motion = CompanionMotion { 0 }
        r.receive(snap(null))
        motion.pose(0, r.state.value, true)
        val approval = message("state", "sessionId" to "s2", "kind" to "approval", "muteId" to muteId)
        r.receive(approval)
        r.receive(shared(false))
        assertNull(motion.pose(60, r.state.value, true))
        r.receive(approval)
        r.receive(shared(true))
        r.receive(shared(false))
        assertNull(motion.pose(120, r.state.value, true))
    }

    @Test fun aMutedStateCannotInterruptAnotherSessionsReaction() {
        val motion = CompanionMotion { 0 }
        r.receive(shared(true))
        motion.pose(0, r.state.value, true)
        r.receive(message("state", "sessionId" to "s1", "kind" to "approval"))
        assertEquals("surprised", motion.pose(100, r.state.value, true))
        r.receive(message("state", "sessionId" to "s2", "kind" to "post_tool",
            "muted" to true, "muteId" to muteId))
        assertEquals("surprised", motion.pose(200, r.state.value, true))
    }

    @Test fun identicalApprovalRequestsAreDistinctEvenWithoutOtherUpdates() {
        val motion = CompanionMotion { 0 }
        r.receive(snap(null))
        motion.pose(0, r.state.value, true)
        val approval = message("state", "sessionId" to "s1", "kind" to "approval")
        r.receive(approval)
        assertEquals("surprised", motion.pose(100, r.state.value, true))
        assertNull(motion.pose(4000, r.state.value, true))
        r.receive(approval)
        assertEquals("surprised", motion.pose(5100, r.state.value, true))
    }

    private fun fullSnapshot(): JSONObject {
        val rows = JSONArray()
        for (i in 1..128) rows.put(JSONObject().put("sessionId", "s$i")
            .put("label", "Work $i").put("muteId", muteId))
        return snap(null).put("sessions", rows).put("selectionMode", "all-shared")
            .put("selectedSession", JSONObject.NULL)
    }

    @Test fun aSnapshotAndNewStatesBothKeepNewestFirst() {
        r.receive(fullSnapshot())
        assertEquals("s128", r.state.value.displayedSession)
        assertEquals((128 downTo 1).map { "s$it" }, r.state.value.sessions.map { it.id })
        r.receive(message("state", "sessionId" to "s129", "label" to "Work 129"))
        assertEquals((129 downTo 2).map { "s$it" }, r.state.value.sessions.map { it.id })
    }

    @Test fun anIncomingStateCannotEvictAnActiveRowBeforeItsMuteAck() {
        val snapshot = fullSnapshot()
        r.receive(snapshot)
        r.arm(true)
        r.receive(begin.put("sessionId", "s1"))
        val live = audio.stream!!
        r.muteSession(r.state.value.sessions.single { it.id == "s1" }, true)
        r.receive(snapshot)
        r.receive(message("state", "sessionId" to "s129", "label" to "Work 129", "muteId" to "c".repeat(32)))
        assertSame(live, audio.stream)
        assertFalse(r.state.value.sessions.any { it.id == "s2" })
        assertEquals(128, r.state.value.sessions.size)
        assertEquals("s129", r.state.value.sessions.first().id)
        r.receive(message("session.muted", "sessionId" to "s1", "muteId" to muteId, "muted" to true))
        assertNull(audio.stream)
        assertTrue(r.state.value.sessions.first { it.id == "s1" }.muted)
        assertFalse(r.state.value.sessions.first().muted)
    }

    @Test fun aMuteAckCannotDropAnUnrelatedVoiceBeyondTheVisibleSessionLimit() {
        val rows = JSONArray()
        for (i in 1..129) rows.put(JSONObject().put("sessionId", "s$i").put("label", "Work $i")
            .put("muteId", if (i == 2) muteId else "b".repeat(32)))
        val snapshot = snap(null).put("sessions", rows).put("selectionMode", "all-shared")
        r.receive(shared(false))
        r.arm(true)
        r.receive(message("state", "sessionId" to "s129", "label" to "Work 129", "muteId" to "b".repeat(32)))
        r.receive(begin.put("sessionId", "s129"))
        val voice = audio.stream!!
        r.receive(message("session.muted", "sessionId" to "s2", "muteId" to muteId, "muted" to true))
        assertTrue(r.state.value.sessions.first { it.id == "s2" }.muted)
        assertSame(voice, audio.stream)
        rows.getJSONObject(1).put("muted", true)
        r.receive(snapshot)
        assertTrue(r.state.value.sessions.size <= 128)
        assertTrue(r.state.value.sessions.any { it.id == "s129" })
        assertSame(voice, audio.stream)
        r.receive(message("session.muted", "sessionId" to "s129", "muteId" to muteId, "muted" to true))
        assertSame(voice, audio.stream)
        r.receive(message("session.muted", "sessionId" to "s129", "muteId" to "b".repeat(32), "muted" to true))
        assertNull(audio.stream)
    }

    @Test fun orderedVoicesReportOnlyTheConfirmedHeadAndPauseWithTheMicrophone() {
        r.receive(shared(false))
        r.arm(true)
        r.receive(begin.put("orderedPlayback", true))
        val voice = audio.stream!!
        for (seq in 0..1) {
            r.bytes(ByteBuffer.allocate(48012).putInt(2).putInt(7).putInt(seq).array())
        }
        r.heard(voice, 100)
        assertTrue(sent.isEmpty())
        r.heard(voice, 24000)
        r.heard(voice, 24001)
        r.recording(true)
        r.heard(voice, 48000)
        assertEquals(24000, sent.single().getInt("samples"))
        assertEquals("speech.progress", sent.single().text("type"))
        assertEquals(7, sent.single().getInt("streamId"))
        r.recording(false)
        r.heard(voice, 48000)
        assertEquals(48000, sent.last().getInt("samples"))
        assertEquals(2, sent.size)
    }

    @Test fun withdrawingASelectionCannotPromoteAnotherExcludedSubtitle() {
        r.receive(shared(true))
        r.arm(true)
        r.receive(begin.put("orderedPlayback", true))
        val lines = JSONArray().put(JSONObject().put("text", "muted"))
        r.receive(message("speech.caption", "sessionId" to "s2", "lines" to lines, "reason" to "muted"))
        r.receive(message("speech.cancel", "routeGen" to 2, "streamId" to 7))
        val next = shared(true).put("selectionMode", "single").put("selectedSession", "s3")
        next.getJSONArray("sessions").put(JSONObject().put("sessionId", "s3").put("label", "C"))
        r.receive(next)
        assertNull(r.state.value.caption)
    }


    @Test fun pendingLineStaysRedactedWhenCaptionsAreReenabled() {
        r.receive(shared(false))
        r.arm(true)
        r.receive(begin.put("orderedPlayback", true))
        val voice = audio.stream!!
        r.bytes(frame(0))
        r.pause(true)
        r.receive(message("speech.line", "routeGen" to 2, "streamId" to 7,
            "offset" to 1, "text" to "stale", "cue" to "smile"))
        r.receive(shared(false).put("captions", false))
        assertNull(r.state.value.caption)
        r.receive(shared(false))
        r.pause(false)
        assertSame(voice, audio.stream)
        r.heard(voice, 2)
        assertNull("Old caption was re-displayed", r.state.value.caption?.text)
    }

    @Test fun stopOnlyReleasesCurrentOrderedStream() {
        r.receive(shared(false))
        r.arm(true)
        r.receive(begin.put("orderedPlayback", true))
        assertNotNull(audio.stream)
        r.stop()
        assertEquals("Should only release the current item", listOf("speech.release"), sent.map { it.text("type") })
    }

    @Test fun orderedVoiceReleasesOnlyAfterHardwareDrainEvenWithoutAnInboxItem() {
        r.receive(shared(false))
        r.arm(true)
        r.receive(begin.put("orderedPlayback", true))
        val voice = audio.stream!!
        r.bytes(frame(0))
        r.pause(true)
        r.receive(message("speech.end", "routeGen" to 2, "streamId" to 7, "totalSamples" to 2))
        assertTrue(sent.isEmpty())
        r.pause(false)
        r.completed(voice)
        r.completed(voice)
        val release = sent.single()
        assertEquals("speech.release", release.text("type"))
        assertEquals(2, release.getInt("routeGen"))
        assertEquals(7, release.getInt("streamId"))
    }

    @Test fun unarmedAndDiscardedAudioReleaseWithoutMarkingItHeard() {
        r.receive(shared(false))
        r.receive(begin.put("orderedPlayback", true))
        assertNull(audio.stream)
        assertEquals("speech.release", sent.single().text("type"))
        r.arm(true)
        r.receive(begin.put("streamId", 8))
        val voice = audio.stream!!
        r.receive(message("session.muted", "sessionId" to "s1", "muteId" to "b".repeat(32), "muted" to true))
        r.completed(voice)
        assertEquals(listOf(7, 8), sent.map { it.getInt("streamId") })
        assertTrue(sent.all { it.text("type") == "speech.release" })
    }

    @Test fun aMutedCaptionWaitsForTheActiveVoiceAndDoesNotStealTheReceipt() {
        r.receive(shared(false))
        r.arm(true)
        r.receive(begin)
        val voice = audio.stream!!
        r.receive(message("speech.line", "routeGen" to 2, "streamId" to 7, "offset" to 0, "text" to "先に読む"))
        r.bytes(frame(0))
        r.heard(voice, 1)
        val quiet = r.state.value.sessions.single { it.id == "s2" }
        r.muteSession(quiet, true)
        assertEquals("session.mute", sent.single().text("type"))
        assertEquals(muteId, sent.single().text("muteId"))
        assertEquals("s2", sent.single().text("sessionId"))
        assertTrue(sent.single().getBoolean("muted"))
        r.receive(shared(true))
        r.receive(message("speech.begin", "sessionId" to "s2", "streamId" to 8,
            "routeGen" to 2, "codec" to "pcm_s16le", "rate" to 24000))
        r.bytes(ByteBuffer.allocate(16).putInt(2).putInt(8).putInt(0).putInt(55).array())
        val lines = JSONArray().put(JSONObject().put("text", "<soft>你好</soft>"))
        r.receive(message("speech.caption", "sessionId" to "s2", "lines" to lines, "reason" to "muted"))
        r.receive(message("inbox.page", "items" to JSONArray().put(JSONObject()
            .put("id", "x").put("sessionId", "s2").put("lines", lines).put("playable", true))))
        assertSame(voice, audio.stream)
        assertEquals("先に読む", r.state.value.caption?.text)
        assertEquals("你好", r.state.value.inbox.single().title)
        r.receive(message("speech.end", "streamId" to 7, "routeGen" to 2, "totalSamples" to 2, "itemId" to "item-1"))
        r.completed(voice)
        assertEquals("s2", r.state.value.displayedSession)
        assertEquals("你好", r.state.value.caption?.text)
        assertEquals("item-1", sent.last().text("itemId"))
        assertFalse(r.state.value.muted)
        assertTrue(r.state.value.armed)
        assertFalse(sent.any { it.text("type") == "stop" || it.text("type") == "subscribe" })
    }

    @Test fun mutingWhileSpeakingAffectsOnlyAutomaticPlaybackAndDoesNotUnmuteAReplay() {
        r.receive(shared(false))
        r.arm(true)
        r.receive(begin)
        r.receive(shared(false, first = true))
        assertNull(audio.stream)
        r.receive(begin)
        assertNull(audio.stream)
        assertTrue(r.state.value.listening)
        r.replay("item-1", true)
        r.receive(begin.put("replay", true).put("itemId", "item-1"))
        assertNotNull(audio.stream)
        r.receive(shared(false, first = true))
        assertNotNull(audio.stream)
        val old = r.state.value.sessions.single { it.id == "s1" }
        r.muteSession(old, false)
        assertFalse(sent.last().getBoolean("muted"))
        r.receive(message("session.retired", "sessionId" to "s1"))
        r.receive(message("state", "sessionId" to "s1", "label" to "new", "muteId" to "c".repeat(32)))
        r.muteSession(old, true)
        assertEquals(1, sent.count { it.text("type") == "session.mute" })
    }

    @Test fun aQueuedMutedCaptionIsPurgedWhenThePcWithdrawsText() {
        r.receive(shared(true))
        r.arm(true)
        r.receive(begin)
        val source = audio.stream!!
        r.bytes(frame(0))
        r.receive(message("speech.caption", "sessionId" to "s2", "lines" to item.getJSONArray("lines")))
        r.receive(shared(true).put("captions", false))
        r.receive(shared(true))
        r.receive(message("speech.end", "streamId" to 7, "routeGen" to 2, "totalSamples" to 2))
        r.completed(source)
        assertNull(r.state.value.caption)
    }

    @Test fun aNicknameCannotRetargetAReplyOrBeAppliedToARecycledId() {
        r.receive(snap().put("sessions", JSONArray().put(JSONObject().put("sessionId", "s1")
            .put("label", "Work · codex").put("nickname", "旅行").put("muteId", muteId))))
        val first = r.state.value.sessions.single()
        assertEquals("旅行",r.state.value.label("s1"))
        r.prepare("s1")
        assertEquals("Codex · A", r.state.value.form?.grant?.label)
        r.cancelForm()
        r.receive(message("state", "sessionId" to "s1", "label" to "different",
            "muteId" to "b".repeat(32), "nickname" to ""))
        r.receive(message("session.named", "sessionId" to "s1", "muteId" to muteId, "name" to "旅行"))
        r.nameSession(first, "old")
        assertEquals("different",r.state.value.label("s1"))
        assertFalse(sent.any { it.text("type") == "session.name" })
    }

    @Test fun outingRoutesPrivatelyBeforeFetchingAndNeverTurnsBothIntoSpeakerConsent() = kotlinx.coroutines.runBlocking {
        r.receive(snap(route = "both"))
        var loaded = 0
        var shown = 0
        val handoff = launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
            takeAlong(r, { loaded++; true }) { shown++; true }
        }
        assertTrue(r.state.value.privateOnly)
        assertEquals("phone", sent.single().text("route"))
        assertEquals(0, loaded)
        r.receive(message("route", "route" to "phone", "routeGen" to 3))
        handoff.join()
        assertTrue(r.state.value.listening)
        assertEquals(1, loaded)
        assertEquals(1, shown)
        r.routeToPc(false)
        assertFalse(r.state.value.armed)
        assertEquals("pc", sent.last().text("route"))
    }

    @Test fun outingRefusesMissingHeadphonesAndTimesOutToHold() = kotlinx.coroutines.runBlocking {
        val speaker = object : AudioPort by FakeAudio() {
            override fun arm(headphones: Boolean): Boolean {
                assertTrue(headphones)
                return false
            }
        }
        val privateReceiver = Receiver(speaker) { sent.add(it) }
        privateReceiver.receive(snap(route = "pc"))
        privateReceiver.state.value = privateReceiver.state.value.copy(privateOnly = false)
        takeAlong(privateReceiver, { error("no model fetch") }) { error("no overlay") }
        assertFalse(privateReceiver.state.value.armed)
        assertTrue(sent.isEmpty())
        r.receive(snap(route = "pc"))
        takeAlong(r, { error("route was never confirmed") }, 20) { error("no overlay") }
        assertFalse(r.state.value.armed)
        assertEquals(listOf("phone", "hold"), sent.map { it.text("route") })
        r.receive(message("route", "route" to "phone", "routeGen" to 3))
        assertFalse(r.state.value.armed)
    }

    @Test fun aLateModelCanNeverStartFloatingAfterDisconnection() = kotlinx.coroutines.runBlocking {
        r.receive(snap())
        takeAlong(r, { r.disconnect(); r.receive(snap()); true }) { error("old request") }
        assertFalse(r.state.value.armed)
        takeAlong(r, { false }) { error("no model") }
        assertTrue(r.state.value.listening)
        assertTrue(r.state.value.privateOnly)
    }

    @Test fun floatingReplayPinsTheClipAndNeverArmsTheSpeakers() {
        r.receive(snap())
        r.state.value = r.state.value.copy(lastSpeech = LastSpeech("s1", "item-1"))
        assertNull(r.floatingShortcuts { true }.repeat)
        r.arm(true)
        val actions = r.floatingShortcuts { true }
        assertNotNull(actions.repeat)
        actions.repeat!!.invoke()
        assertEquals("item-1", sent.single { it.text("type") == "replay" }.getString("itemId"))
        r.state.value = r.state.value.copy(lastSpeech = LastSpeech("s1", "new"))
        actions.repeat.invoke()
        assertEquals(1, sent.count { it.text("type") == "replay" })
        r.disconnect()
        actions.reply?.invoke()
        assertFalse(sent.any { it.text("type") == "reply.prepare" })
    }

    @Test fun neverStartsAudioAfterOpeningOrReconnectingWithoutExplicitConsent() {
        r.receive(snap())
        r.receive(begin)
        assertNull(audio.stream)
        r.arm(true)
        r.receive(begin)
        val stream = audio.stream!!
        r.receive(message("speech.line", "routeGen" to 2, "streamId" to 7, "offset" to 1, "text" to "あ"))
        r.bytes(frame(0))
        assertEquals(2L, stream.samples)
        r.heard(stream, 1)
        assertNull(r.state.value.caption)
        r.heard(stream, 2)
        assertEquals("あ", r.state.value.caption?.text)
        r.disconnect()
        assertNull(audio.stream)
        assertNull(r.state.value.caption)
        r.receive(snap())
        r.receive(begin)
        assertNull(audio.stream)
        assertNull(r.state.value.form)
    }

    @Test fun routeChangesGapsAndBadLengthsDiscardOldFrames() {
        r.receive(snap())
        r.arm(true)
        r.receive(begin)
        r.bytes(frame(1))
        assertNull(audio.stream)
        r.arm(true)
        r.receive(begin)
        r.bytes(frame(0))
        r.receive(message("speech.end", "routeGen" to 2, "streamId" to 7, "totalSamples" to 3))
        assertNull(audio.stream)
        r.arm(true)
        r.receive(begin)
        r.receive(message("route", "routeGen" to 3, "route" to "hold"))
        assertNull(audio.stream)
        r.receive(begin)
        assertNull(audio.stream)
        assertFalse(r.state.value.armed)
    }

    @Test fun aStoredReplayKeepsItsOriginWhenPlaybackReachesASubtitle() {
        r.receive(snap(null, "pc"))
        r.replay("item-1", true)
        r.receive(begin.put("replay", true).put("itemId", "item-1"))
        val stream = audio.stream!!
        r.receive(message("speech.line", "routeGen" to 2, "streamId" to 7, "offset" to 0,
            "text" to "保存した字幕"))
        r.bytes(frame(0))
        r.heard(stream, 1)
        assertEquals("保存した字幕", r.state.value.caption?.text)
        assertTrue(r.state.value.caption!!.replay)
    }

    @Test fun replayIsExplicitSingleUseAndAcknowledgedOnlyAfterDrain() {
        r.receive(snap(null, "pc"))
        val play = begin.put("replay", true).put("itemId", "item-1")
        r.receive(play)
        assertNull(audio.stream)
        r.replay("item-1", true)
        assertEquals("replay", sent.last().text("type"))
        r.receive(play)
        val stream = audio.stream!!
        r.bytes(frame(0))
        r.receive(message("speech.end", "routeGen" to 2, "streamId" to 7, "totalSamples" to 2))
        assertNotEquals("played", sent.last().text("type"))
        r.completed(stream)
        assertEquals("played", sent.last().text("type"))
        r.receive(play)
        assertNull(audio.stream)
    }

    @Test fun lineDisplaysOnlyReadableTextAndUsesASafeCue() {
        r.receive(snap())
        r.arm(true)
        r.receive(begin)
        r.receive(message("speech.line", "routeGen" to 2, "streamId" to 7, "offset" to 0,
            "text" to "[優しく]<soft>おかえり</soft>"))
        r.bytes(frame(0))
        r.heard(audio.stream!!, 1)
        assertEquals("おかえり", r.state.value.caption?.text)
        assertEquals("[優しく]", r.expression)
        r.receive(message("speech.line", "routeGen" to 2, "streamId" to 7, "offset" to 1,
            "text" to "[優しく]次", "cue" to null))
        r.heard(audio.stream!!, 2)
        assertNull(r.expression)
    }

    @Test fun changesToListeningTargetNeverRedirectTheDraft() {
        r.receive(snap())
        r.prepare("s2")
        assertTrue(sent.isEmpty())
        r.prepare("s1")
        r.receive(ready)
        r.receive(message("state", "kind" to "thinking", "sessionId" to "s2", "label" to "B"))
        r.subscribe("s2")
        assertEquals("s2", sent.last().text("sessionId"))
        assertEquals("s1", r.state.value.form?.grant?.session)
        r.sendReply("続けて")
        r.sendReply("もう一度")
        assertEquals(1, sent.count { it.text("type") == "reply.send" })
        assertEquals("s1", sent.last().text("sessionId"))
        r.disconnect()
        r.receive(snap(null))
        assertEquals("reply.status", sent.last().text("type"))
        assertFalse(sent.last().has("text"))
        r.receive(message("reply.result", "requestId" to "a".repeat(32), "outcome" to "accepted"))
        assertNotEquals("accepted", r.state.value.receipt)
        r.receive(message("reply.result", "requestId" to "b".repeat(32), "outcome" to "accepted"))
        assertEquals("accepted", r.state.value.receipt)
    }

    @Test fun retirementClearsTheOldEntryEvenIfTheSameIdAppearsAgain() {
        r.receive(snap())
        r.prepare("s1")
        r.receive(ready)
        r.receive(message("session.retired", "sessionId" to "s1"))
        assertNull(r.state.value.grant)
        assertNull(r.state.value.form)
        assertTrue(r.state.value.inbox.isEmpty())
        r.receive(snap())
        r.sendReply("test")
        assertFalse(sent.any { it.text("type") == "reply.send" })
    }

    @Test fun disallowWhilePreparingAndNoFallbackToAnUnsupportedClient() {
        r.receive(snap())
        r.prepare("s1")
        r.receive(message("reply.access", "access" to null))
        r.receive(ready)
        assertNull(r.state.value.form)
        r.receive(snap(null))
        r.prepare("s1")
        assertEquals(1, sent.size)
        r.receive(message("speech.caption", "sessionId" to "s1", "lines" to item.getJSONArray("lines")))
        assertEquals("おかえり", r.state.value.caption?.text)
        r.receive(snap(null).put("captions", false))
        assertNull(r.state.value.caption)
    }

    @Test fun acceptsTheFirstSharedUtteranceBeforeTheBridgeKnowsTheDisplayId() {
        r.receive(snap().put("selectedSession", JSONObject.NULL).put("sessions", JSONArray()))
        r.arm(true)
        r.receive(message("state", "sessionId" to "s1", "label" to "new", "kind" to "stop"))
        r.receive(begin)
        assertNotNull(audio.stream)
        r.recording(true)
        assertTrue(audio.paused)
        r.prepare("s1")
        r.receive(ready)
        r.sendReply("録音中")
        assertFalse(sent.any { it.text("type") == "reply.send" })
        r.recording(false)
        assertFalse(audio.paused)
        r.interrupted()
        assertEquals("hold", sent.last().text("route"))
        assertFalse(r.state.value.armed)
        r.receive(begin)
        assertNull(audio.stream)
    }

    @Test fun replayFollowsTheExactDisplayedClipAndExpiresWithIt() {
        val second = JSONObject(item.toString()).put("id", "item-2").put("sessionId", "s2")
        val newerA = JSONObject(item.toString()).put("id", "item-3")
        r.receive(snap())
        r.replay("item-1", true)
        r.receive(begin.put("replay", true).put("itemId", "item-1"))
        val first = audio.stream!!
        r.bytes(frame(0))
        r.receive(message("speech.line", "streamId" to 7, "routeGen" to 2, "text" to "おかえり", "offset" to 0))
        r.heard(first, 2)
        r.receive(message("speech.end", "streamId" to 7, "routeGen" to 2, "totalSamples" to 2))
        r.completed(first)
        r.receive(message("inbox.page", "items" to JSONArray().put(second).put(newerA).put(item)))
        assertEquals("item-1", r.state.value.repeatId)
        r.receive(message("inbox.page", "items" to JSONArray().put(second).put(newerA)))
        assertNull(r.state.value.repeatId)
    }

    @Test fun liveSpeechPinsTheItemEvenIfTheInboxArrivesLater() {
        r.receive(snap().put("inbox", JSONArray()))
        r.arm(true)
        r.receive(begin)
        val first = audio.stream!!
        r.bytes(frame(0))
        r.receive(message("speech.end", "streamId" to 7, "routeGen" to 2,
            "totalSamples" to 2, "itemId" to "item-1"))
        r.completed(first)
        assertNull(r.state.value.repeatId)
        r.receive(message("inbox.page", "items" to JSONArray().put(item)))
        assertEquals("item-1", r.state.value.repeatId)
        assertEquals("item-1", sent.last().text("itemId"))
    }

    @Test fun remoteCancellationDoesNotCancelTheNextStreamOnTheHost() {
        r.receive(snap())
        r.arm(true)
        r.receive(begin)
        r.receive(message("speech.cancel", "routeGen" to 2, "streamId" to 7))
        assertNull(audio.stream)
        assertFalse(sent.any { it.text("type") == "stop" })
        r.receive(begin.put("streamId", 8))
        assertEquals(8L, audio.stream?.id)
        r.stop()
        assertEquals(1, sent.count { it.text("type") == "stop" })
    }

    @Test fun voiceOffAndTtsFailurePreserveEveryCaptionLineWithoutMarkup() {
        val lines = JSONArray().put(JSONObject().put("text", "[優しく]Build finished."))
            .put(JSONObject().put("text", "<soft>Tests failed.</soft>"))
        r.receive(snap().put("inbox", JSONArray().put(item.put("lines", lines).put("playable", false))))
        r.receive(message("speech.caption", "sessionId" to "s1", "lines" to lines))
        assertEquals("Build finished.\nTests failed.", r.state.value.caption?.text)
        assertEquals("Build finished.\nTests failed.", r.state.value.inbox.single().title)
        assertNull(r.state.value.repeatId)
    }

    @Test fun draftAndTicketStayBoundAcrossRecreationAndClearOnRevocation() {
        var now = 100L
        val receiver = Receiver(audio, { now }) { sent.add(it) }
        receiver.receive(snap())
        receiver.prepare("s1")
        receiver.receive(ready)
        val editor = receiver.state.value.form!!.draft
        editor.value = "まだ送らない"
        now += 70000L
        val recreated = receiver.state.value.form!!
        assertEquals("まだ送らない", recreated.draft.value)
        assertTrue(recreated.until - now in 1..20000L)
        now += 30000L
        receiver.sendReply(editor.value)
        assertTrue(sent.none { it.text("type") == "reply.send" })
        receiver.prepare("s1")
        assertEquals("まだ送らない", receiver.state.value.form!!.draft.value)
        receiver.receive(message("reply.access", "access" to null))
        assertEquals("", editor.value)
        assertNull(receiver.state.value.form)
    }

    @Test fun longInboxPlaybackIsBoundedByTheActualAdmittedLength() {
        val samples = 24000 * 90
        r.receive(snap().put("inbox", JSONArray().put(item.put("totalSamples", samples))))
        r.replay("item-1", true)
        r.receive(begin.put("replay", true).put("itemId", "item-1"))
        val q = audio.stream!!.newQueue()
        repeat(90) { assertTrue(q.offer(ByteArray(48000))) }
        assertFalse(q.offer(ByteArray(2)))
        val tooLarge = item.put("totalSamples", 32L * 1024 * 1024)
        r.receive(message("inbox.page", "items" to JSONArray().put(tooLarge)))
        assertFalse(r.state.value.inbox.single().playable)
    }

    @Test fun expiredClipDisappearsFromRepeatAndCannotBeRequestedAgain() {
        r.receive(snap())
        r.replay("item-1", true)
        r.receive(begin.put("replay", true).put("itemId", "item-1"))
        val source = audio.stream!!
        r.bytes(frame(0))
        r.receive(message("speech.end", "streamId" to 7, "routeGen" to 2, "totalSamples" to 2))
        r.completed(source)
        assertEquals("item-1", r.state.value.repeatId)
        r.replay("item-1", true)
        r.receive(message("unavailable", "itemId" to "item-1", "reason" to "expired"))
        assertNull(r.state.value.repeatId)
        assertTrue(r.state.value.inbox.none { it.id == "item-1" && it.playable })
        r.replay("item-1", true)
        assertEquals(2, sent.count { it.text("type") == "replay" })
        assertEquals("inbox.list", sent.last().text("type"))
    }

    @Test fun anotherCaptionCannotStealThePlaybackReceipt() {
        r.receive(snap())
        r.replay("item-1", true)
        r.receive(begin.put("replay", true).put("itemId", "item-1"))
        val source = audio.stream!!
        r.bytes(frame(0))
        r.pause(true)
        r.receive(message("speech.end", "streamId" to 7, "routeGen" to 2, "totalSamples" to 2))
        r.receive(message("speech.caption", "sessionId" to "s2", "lines" to item.getJSONArray("lines")))
        r.pause(false)
        r.completed(source)
        assertEquals("s2", r.state.value.caption?.session)
        assertNull(r.state.value.repeatId)
        assertEquals("item-1", sent.single { it.text("type") == "played" }.text("itemId"))
    }

    internal class FakeAudio : AudioPort {
        var paused = false
        var stream: Stream? = null
        override fun arm(headphones: Boolean) = true
        override fun start(stream: Stream): Boolean { this.stream = stream; return true }
        override fun offer(bytes: ByteArray) = stream != null
        override fun stop() { stream = null }
        override fun disarm() = stop()
        override fun pause(value: Boolean) { paused = value }
        override fun mute(value: Boolean) = Unit
    }
}
