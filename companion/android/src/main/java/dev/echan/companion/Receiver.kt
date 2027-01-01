package dev.echan.companion

import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import java.nio.ByteBuffer
import java.util.UUID

/** Serialized on the service's main thread. No message bodies survive a submission. */
internal class Receiver(
    private val audio: AudioPort,
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
    private val send: (JSONObject) -> Boolean
) {
    val state = MutableStateFlow(Feed())
    private var view: Feed
        get() = state.value
        set(value) {
            // A brief change of source must revoke consent even between two UI frames.
            val previous = state.value
            val next = if (previous.demoSource != null && previous.demoSource != value.demoSource)
                value.copy(demoEpoch = previous.demoEpoch + 1) else value
            // Discard out-of-scope events immediately, even if selection changes again before a draw.
            state.value = if (next.activity?.eligible(next) == false) next.copy(activity = null) else next
        }

    private var current: Stream? = null
    private var orderedStream: Stream? = null
    private var reportedHead = 0L
    private var quietCaption: Caption? = null
    // The overlay can opt in after a line arrives but before it becomes visible.
    var captionSerial = 0L
        private set
    private var ignoredStream: Long? = null
    private var waitingForPhone = false
    private var replay: Clip? = null
    private var draft: Reply? = null
    private var submitted: Reply? = null
    private var recording = false
    var expression: String? = null
        private set

    fun disconnect(forget: Boolean = false) {
        disarm()
        cancelForm()
        recording = false
        if (forget) submitted = null
        view = Feed(muted = view.muted, receipt = submitted?.let { "unknown" })
    }

    private fun request(type: String, vararg pairs: Pair<String, Any?>) =
        view.online && send(message(type, *pairs, "requestId" to UUID.randomUUID().toString()))

    fun subscribe(session: String?) {
        if (session != null && view.sessions.none { it.id == session }) return
        request("subscribe", "selectionMode" to if (session == null) "all-shared" else "single",
            "sessionId" to session)
    }

    fun nameSession(session: Conversation, value: String) {
        val binding = session.muteId ?: return
        if (session.nickname == null || !validNickname(value) ||
            view.sessions.none { it.id == session.id && it.muteId == binding }) return
        if (!request("session.name", "sessionId" to session.id, "muteId" to binding, "name" to value.trim()))
            notice("表示名を保存できませんでした")
    }

    private fun nameChanged(msg: JSONObject) {
        val id = msg.sessionId() ?: return
        val binding = msg.text("muteId") ?: return
        val name = (msg.opt("name") as? String)?.takeIf(::validNickname) ?: return
        view = view.copy(sessions = view.sessions.map {
            if (it.id == id && it.muteId == binding) it.copy(nickname = name) else it
        })
    }

    fun muteSession(session: Conversation, muted: Boolean) {
        val id = session.muteId ?: return
        if (view.sessions.none { it.id == session.id && it.muteId == id && it.muted != muted }) return
        // Match the acknowledgement to this exact row. A delayed tap cannot
        // affect a new conversation that reuses the same short ID.
        if (!request("session.mute", "sessionId" to session.id, "muteId" to id, "muted" to muted))
            notice("ミュート設定を変更できませんでした")
    }

    private fun muteChanged(msg: JSONObject) {
        val id = msg.sessionId() ?: return
        val binding = msg.text("muteId") ?: return
        val muted = msg.opt("muted") as? Boolean ?: return
        val row = view.sessions.find { it.id == id && it.muteId == binding } ?: return
        if (muted && current?.session == id && current?.item == null) localStop()
        view = view.copy(sessions = view.sessions.map { if (it == row) it.copy(muted = muted) else it })
    }

    fun captions(value: Boolean) { request("subscribe", "captions" to value) }

    fun arm(headphones: Boolean, phoneOnly: Boolean = false) {
        if (!view.online || recording) return
        disarm()
        if (!audio.arm(headphones)) return notice("イヤホンの接続を確認してください")
        waitingForPhone = !view.phone || (phoneOnly && view.route != "phone")
        view = view.copy(armed = true, privateOnly = headphones, notice = null)
        if (waitingForPhone && !request("route.request", "route" to "phone")) {
            disarm()
            notice("PC に接続できません。再生先を確認してください")
        }
    }

    fun cancelUnconfirmedRoute() {
        if (waitingForPhone) routeToPc(hold = true)
    }

    fun routeToPc(hold: Boolean) {
        disarm()
        request("route.request", "route" to if (hold) "hold" else "pc")
    }

    fun replay(id: String, headphones: Boolean) {
        val clip = view.inbox.firstOrNull { it.id == id && it.playable } ?: return
        if (!view.online || recording) return
        stop()
        if (!view.armed && !audio.arm(headphones)) return notice("イヤホンの接続を確認してください")
        replay = clip
        if (!request("replay", "itemId" to id)) disarm()
    }

    fun pause(value: Boolean) {
        if (current == null) return
        view = view.copy(paused = value)
        audio.pause(value || recording)
    }

    fun recording(value: Boolean) {
        recording = value
        if (current != null) audio.pause(view.paused || value)
    }

    fun mute(value: Boolean) {
        view = view.copy(muted = value)
        audio.mute(value)
    }

    fun stop() {
        // Ordered playback releases just this stream in discard(). A broad stop clears the queue.
        if (orderedStream == null && (current != null || replay != null)) request("stop")
        localStop()
    }

    private fun localStop() {
        val pending = quietCaption
        discard()
        if (pending != null && view.includes(pending.session))
            view = view.copy(caption = pending, lastSpeech = null)
        if (!view.armed) audio.disarm()
    }

    private fun discard() {
        quietCaption = null
        ignoredStream = null
        replay = null
        current = null
        expression = null
        audio.stop()
        orderedStream?.let { release(it.route, it.id) }
        orderedStream = null
        view = view.copy(playing = null, paused = false)
    }

    private fun disarm() {
        discard()
        audio.disarm()
        waitingForPhone = false
        view = view.copy(armed = false)
    }

    fun interrupted() {
        val hold = view.armed && view.route == "phone"
        disarm()
        if (hold) request("route.request", "route" to "hold")
        notice("再生を停止しました。接続と出力先を確認してください")
    }

    private fun route(msg: JSONObject): Boolean {
        val gen = msg.optLong("routeGen", -1)
        val target = msg.text("route") ?: return false
        if (gen < 0 || gen < view.generation || target !in setOf("pc", "phone", "both", "hold")) return false
        if (gen != view.generation || target != view.route) {
            if (waitingForPhone && target == "phone") waitingForPhone = false else disarm()
            view = view.copy(route = target, generation = gen)
        }
        return true
    }

    // Releasing the playback slot is independent of marking an inbox item heard.
    // Even a paused, unarmed or interrupted device must be able to leave the queue.
    private fun release(route: Long, id: Long) {
        if (route in 0..0xffffffffL && id in 1..0xffffffffL)
            send(message("speech.release", "routeGen" to route, "streamId" to id))
    }

    private fun begin(msg: JSONObject) {
        val id = msg.optLong("streamId", -1)
        val session = msg.sessionId() ?: return
        val rate = msg.optInt("rate", 0)
        val item = msg.text("itemId")
        val isReplay = msg.optBoolean("replay")
        if (msg.optLong("routeGen", -1) != view.generation || id !in 1..0xffffffffL ||
            rate !in 8000..96000 || msg.text("codec") != "pcm_s16le") return
        if (!isReplay && view.sessions.any { it.id == session && it.muted }) {
            ignoredStream = id
            return
        }
        if (isReplay) {
            if (item == null || item != replay?.id || session != replay?.session) return
        } else if (!view.armed || !view.phone || waitingForPhone || replay != null ||
            (!view.allShared && view.selected != null && session != view.selected) ||
            (view.selected == null && view.sessions.none { it.id == session })) return
        val samples = replay?.samples ?: 0
        discard()
        val stream = Stream(view.generation, id, rate, session, if (isReplay) item else null, samples)
        current = stream
        view = view.copy(playing = session, caption = null, lastSpeech = null, notice = null)
        if (!audio.start(stream)) return interrupted()
        if (recording) audio.pause(true)
    }

    fun bytes(frame: ByteArray) {
        val stream = current ?: return
        if (ignoredStream != null && frame.size >= 12) {
            val header = ByteBuffer.wrap(frame)
            if ((header.int.toLong() and 0xffffffffL) == view.generation &&
                (header.int.toLong() and 0xffffffffL) == ignoredStream) return
        }
        val samples = stream.append(frame)
        if (samples == null || !audio.offer(samples)) interrupted()
    }

    fun heard(stream: Stream, head: Long) {
        if (stream !== current) return
        // Let the bridge pace long voices against actual playback. A pause
        // or dictation freezes this window without blocking the control socket.
        if (stream === orderedStream && !stream.ended && !view.paused && !recording &&
            head <= stream.samples && head - reportedHead >= stream.rate) {
            reportedHead = head
            send(message("speech.progress", "routeGen" to stream.route,
                "streamId" to stream.id, "samples" to head))
        }
        val line = stream.due(head - 1) ?: return
        expression = line.cue
        if (view.captions && line.text != null) {
            view = view.copy(caption = Caption(stream.session, line.text, replay = stream.item != null,
                selectedAtReceipt = view.includes(stream.session), serial = line.serial))
        }
    }

    fun completed(stream: Stream) {
        if (stream !== current || !stream.ended) return
        localStop()
        // The visible caption may have changed while the last PCM was draining.
        val item = stream.receiptItem
        if (item != null && stream.samples > 0) request("played", "itemId" to item)
    }

    fun floatingShortcuts(openApp: () -> Boolean): AvatarShortcuts {
        if (!view.online || recording || view.form != null) return AvatarShortcuts()
        val generation = view.generation
        val target = view.grant?.takeIf { it.session == view.displayedSession && submitted == null }
        val item = view.repeatId?.takeIf { view.listening }
        fun valid() = view.online && view.generation == generation && !recording && view.form == null
        return AvatarShortcuts(
            reply = target?.let { grant ->
                {
                    if (valid() && view.grant == grant && submitted == null && openApp()) prepare(grant.session)
                }
            },
            repeat = item?.let { id ->
                {
                    if (valid() && view.listening && view.repeatId == id) replay(id, true)
                }
            }
        )
    }

    fun prepare(session: String) {
        if (submitted != null || !view.online) return
        val target = view.grant?.takeIf { it.session == session } ?: return
        val reply = Reply(target)
        draft = reply
        val form = view.form?.takeIf { it.grant == target } ?: Form(target)
        view = view.copy(form = form.copy(mode = null, unavailable = false, until = now() + 14000),
            receipt = null)
        if (!send(reply.prepare())) unavailable()
    }

    fun cancelForm() {
        view.form?.draft?.value = ""
        draft = null
        view = view.copy(form = null)
    }

    fun sendReply(text: String) {
        val reply = draft ?: return
        val form = view.form ?: return
        if (view.grant != reply.grant || !view.online || recording || form.mode == null || now() >= form.until) return
        val payload = reply.send(text) ?: return
        submitted = reply
        form.draft.value = ""
        draft = null
        view = view.copy(form = null, receipt = "pending")
        if (!send(payload)) view = view.copy(receipt = "unknown")
    }

    fun checkReceipt() { if (view.online) submitted?.status()?.let(send) }
    fun clearReceipt() {
        submitted = null
        view = view.copy(receipt = null)
    }

    private fun unavailable() {
        draft = null
        view = view.copy(form = view.form?.copy(mode = null, unavailable = true))
    }

    private fun access(grant: Grant?) {
        if (view.grant == grant) return
        cancelForm()
        view = view.copy(grant = grant)
    }

    private fun pinned(selected: String?, grant: Grant?) =
        setOfNotNull(current?.session, replay?.session, selected, grant?.session, quietCaption?.session)

    private fun snapshot(msg: JSONObject) {
        val first = !view.online
        if (!route(msg)) return
        val captions = msg.optBoolean("captions")
        if (!captions) current?.redactCaptions()
        val selected = msg.text("selectedSession")
        val grant = Grant.read(msg.optJSONObject("reply"))
        val sessions = msg.optJSONArray("sessions").conversations(pinned(selected, grant))
        val all = msg.text("selectionMode") == "all-shared"
        val retained = sessions.map { it.id }.toSet()
        quietCaption = quietCaption?.takeIf { captions && it.session in retained && (all || selected == it.session) }
        if (current != null && (current?.session !in retained ||
            (current?.item == null && ((!all && selected != current?.session) ||
                sessions.any { it.id == current?.session && it.muted })))) localStop()
        if (replay != null && replay?.session !in retained) localStop()
        view = view.copy(online = true, sessions = sessions, selected = selected, allShared = all,
            // Count revocations on receipt. StateFlow can conflate consecutive off/on snapshots.
            captionEpoch = if (view.captions && !captions) view.captionEpoch + 1 else view.captionEpoch,
            captions = captions, caption = view.caption?.takeIf {
                captions && it.session in retained && (it.replay || all || selected == it.session)
            },
            lastSpeech = view.lastSpeech?.takeIf { it.session in retained },
            inbox = msg.optJSONArray("inbox").clips(captions))
        access(grant)
        if (first) checkReceipt()
    }

    private fun retire(id: String) {
        if (quietCaption?.session == id) quietCaption = null
        if (current?.session == id || replay?.session == id) localStop()
        if (view.grant?.session == id) access(null)
        view = view.copy(sessions = view.sessions.filterNot { it.id == id },
            selected = view.selected?.takeUnless { it == id },
            caption = view.caption?.takeUnless { it.session == id },
            lastSpeech = view.lastSpeech?.takeUnless { it.session == id },
            inbox = view.inbox.filterNot { it.session == id })
    }

    fun notice(text: String?) { view = view.copy(notice = text) }

    fun receive(msg: JSONObject) {
        if (msg.optInt("v") != 1) return
        if (msg.text("type") == "snapshot") return snapshot(msg)
        if (!view.online) return
        val stream = current?.takeIf { it.matches(msg) }
        when (msg.text("type")) {
            "state" -> msg.conversation()?.let { s ->
                val rows = view.sessions.filterNot { it.id == s.id }.toMutableList()
                if (rows.size >= 128) {
                    val keep = pinned(view.selected, view.grant)
                    rows.removeAt(rows.indexOfLast { it.id !in keep })
                }
                val next = view.copy(sessions = listOf(s) + rows)
                val event = AvatarEvent(s)
                view = if (event.eligible(next)) next.copy(activity = event) else next
            }
            "route" -> route(msg)
            "session.retired" -> msg.sessionId()?.let(::retire)
            "session.muted" -> muteChanged(msg)
            "session.named" -> nameChanged(msg)
            "inbox.page" -> view = view.copy(inbox = msg.optJSONArray("items").clips(view.captions))
            "unavailable" -> {
                val id = msg.text("itemId") ?: return
                if (replay?.id == id) {
                    localStop()
                    notice("この音声は再生できません。受信箱を更新しました")
                }
                view = view.copy(inbox = view.inbox.filterNot { it.id == id },
                    lastSpeech = view.lastSpeech?.takeUnless { it.itemId == id })
                send(message("inbox.list"))
            }
            "error" -> {
                if (waitingForPhone) disarm()
                notice("PC で設定を確認してください")
            }
            "speech.begin" -> {
                begin(msg)
                if (msg.optBoolean("orderedPlayback")) {
                    val accepted = current?.takeIf { it.matches(msg) }
                    if (accepted != null) {
                        orderedStream = accepted
                        reportedHead = 0L
                    } else release(msg.optLong("routeGen", -1), msg.optLong("streamId", -1))
                }
            }
            "speech.line" -> if (stream != null) {
                captionSerial++
                stream.line(msg.speechLine(view.captions).copy(serial = captionSerial))
            }
            "speech.end" -> if (stream != null) {
                if (!stream.finish(msg.optLong("totalSamples", -1), msg.text("itemId"))) return interrupted()
                val ref = stream.receiptItem?.let { LastSpeech(stream.session, it) }
                view = view.copy(lastSpeech = ref)
            }
            "speech.cancel" -> if (stream != null) localStop()
            "speech.caption" -> if (view.captions) {
                val id = msg.sessionId() ?: return
                val text = msg.captionText() ?: return
                captionSerial++
                val next = Caption(id, text, selectedAtReceipt = view.includes(id), serial = captionSerial)
                val muted = msg.text("reason") == "muted" || view.sessions.any { it.id == id && it.muted }
                // Keep the speaking face, current subtitle and reply action together.
                // Every result also has its own inbox row.
                if (muted && current != null) quietCaption = next
                else view = view.copy(caption = next, lastSpeech = null)
            }
            "reply.access" -> access(Grant.read(msg.optJSONObject("access")))
            "reply.ready" -> draft?.let {
                if (it.ready(msg)) view = view.copy(form = view.form?.copy(mode = it.mode, until = now() + 87000))
            }
            "reply.unavailable" -> if (draft?.awaiting(msg) == true) unavailable()
            "reply.result" -> submitted?.outcome(msg)?.let { result ->
                view = view.copy(receipt = result)
                if (result == "rejected" || result == "accepted") submitted = null
            }
        }
    }
}
