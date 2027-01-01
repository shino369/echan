package dev.echan.companion

import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject

internal data class Conversation(
    val id: String, val label: String, val kind: String, val demo: Boolean = false,
    val muteId: String? = null, val muted: Boolean = false, val nickname: String? = null
) {
    val title get() = nickname?.takeIf { it.isNotBlank() } ?: label
}
// Each incoming event is distinct even if its fields compare equal in a StateFlow.
internal class AvatarEvent(row: Conversation) {
    val id = row.id
    val muteId = row.muteId
    val kind = row.kind
    fun eligible(feed: Feed) = (feed.allShared || feed.selected == id) &&
        feed.sessions.any { it.id == id && it.muteId == muteId && !it.muted }
}

internal data class Clip(
    val id: String, val session: String, val title: String?,
    val playable: Boolean, val played: Boolean, val time: Long, val samples: Int = 0
)
// Equal text can arrive twice. Keep each event distinct for transient, opt-in bubbles.
internal class Caption(
    val session: String, val text: String, val replay: Boolean = false,
    val selectedAtReceipt: Boolean = false, val serial: Long = 0
)
internal class AvatarShortcuts(val reply: (() -> Unit)? = null, val repeat: (() -> Unit)? = null)
internal data class LastSpeech(val session: String, val itemId: String)
internal data class Form(
    val grant: Grant, val mode: String? = null, val unavailable: Boolean = false,
    val until: Long = Long.MAX_VALUE, val draft: MutableStateFlow<String> = MutableStateFlow("")
)

internal data class Feed(
    val online: Boolean = false,
    val route: String = "hold",
    val generation: Long = -1,
    val selected: String? = null,
    val allShared: Boolean = false,
    val sessions: List<Conversation> = emptyList(),
    val activity: AvatarEvent? = null,
    val captions: Boolean = false,
    val captionEpoch: Long = 0,
    val demoEpoch: Long = 0,
    val caption: Caption? = null,
    val inbox: List<Clip> = emptyList(),
    val grant: Grant? = null,
    val form: Form? = null,
    val receipt: String? = null,
    val lastSpeech: LastSpeech? = null,
    val playing: String? = null,
    val armed: Boolean = false,
    val privateOnly: Boolean = true,
    val muted: Boolean = false,
    val paused: Boolean = false,
    val notice: String? = null
) {
    fun includes(id: String) = captions && (allShared || selected == id) && sessions.any { it.id == id }
    val phone get() = route == "phone" || route == "both"
    val listening get() = online && armed && phone
    // Only the dedicated, receive-only sample fixture can offer the local recording prompt.
    val demoSource get() = sessions.singleOrNull()?.takeIf {
        it.demo && it.id == selected && !allShared && captions && listening && grant == null &&
            form == null && (playing == null || playing == it.id)
    }?.id
    val displayedSession get() = caption?.session ?: playing ?: lastSpeech?.session ?: selected
        ?: sessions.firstOrNull()?.id
    val repeatId get() = lastSpeech?.takeIf { target ->
        target.session == displayedSession && inbox.any {
            it.id == target.itemId && it.session == target.session && it.playable
        }
    }?.itemId
    fun label(id: String) = sessions.firstOrNull { it.id == id }?.title ?: id
}

private val sessionPattern = Regex("s[0-9]{1,8}")
private val badName = Regex("""[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]""")
internal fun validNickname(name: String) = name.length <= 32 && !badName.containsMatchIn(name)
private val mutePattern = Regex("[0-9a-f]{32}")
internal fun JSONObject.sessionId() = text("sessionId")?.takeIf { sessionPattern.matches(it) }
internal fun JSONObject.conversation(): Conversation? {
    val id = sessionId() ?: return null
    return Conversation(id, text("label")?.take(96) ?: id, text("kind")?.take(32) ?: "idle",
        demo = text("harness") == "recording-demo",
        muteId = text("muteId")?.takeIf { mutePattern.matches(it) }, muted = opt("muted") == true,
        nickname = (opt("nickname") as? String)?.takeIf(::validNickname))
}

// A display limit must never look like withdrawal of a playing or selected
// session. Keep those rows even when a snapshot spans more than one screen.
internal fun JSONArray?.conversations(keep: Set<String>): List<Conversation> {
    if (this == null) return emptyList()
    val rows = linkedMapOf<String, Conversation>()
    val start = length() - 128
    for (i in 0 until length()) {
        val row = optJSONObject(i) ?: continue
        if (i < start && row.sessionId() !in keep) continue
        val session = row.conversation() ?: continue
        rows[session.id] = session
    }
    while (rows.size > 128) rows.remove(rows.keys.first { it !in keep })
    // The bridge sends oldest first. Incremental state updates prepend the newest row.
    return rows.values.toList().asReversed()
}

internal fun JSONArray?.objects(limit: Int): List<JSONObject> {
    if (this == null) return emptyList()
    return (0 until minOf(length(), limit)).mapNotNull(::optJSONObject)
}

// Match the desktop speech tags without interpreting arbitrary text as a command.
private val tagPrefix = Regex("""^\[[^\]\n]*\]""")
private val speechMarkup = Regex("""</?[A-Za-z][\w-]*>""")

internal fun JSONObject.speechLine(captions: Boolean): Line {
    val raw = text("text")?.take(2048)
    val prefix = raw?.let { tagPrefix.find(it)?.value }
    val cue = if (has("cue")) text("cue") else text("tag") ?: prefix
    val clean = if (captions) raw?.removePrefix(prefix.orEmpty())?.replace(speechMarkup, "")
        ?.trim()?.takeIf { it.isNotEmpty() } else null
    return Line(optLong("offset", -1), clean, cue?.take(64))
}

internal fun JSONObject.captionText() = optJSONArray("lines").objects(128)
    .mapNotNull { it.speechLine(true).text }
    .joinToString("\n").take(8192).takeIf { it.isNotEmpty() }

internal fun JSONArray?.clips(captions: Boolean) = objects(200).mapNotNull { obj ->
    val id = obj.text("id")?.takeIf { it.length <= 64 } ?: return@mapNotNull null
    val session = obj.sessionId() ?: return@mapNotNull null
    val samples = obj.optLong("totalSamples", 0)
    val playable = obj.optBoolean("playable") && samples in 0..MAX_REPLAY_SAMPLES.toLong()
    Clip(id, session, if (captions) obj.captionText() else null, playable,
        obj.optBoolean("played"), obj.optLong("createdAt", 0), if (playable) samples.toInt() else 0)
}

internal interface AudioPort {
    fun arm(headphones: Boolean): Boolean
    fun start(stream: Stream): Boolean
    fun offer(bytes: ByteArray): Boolean
    fun stop()
    fun disarm()
    fun pause(value: Boolean)
    fun mute(value: Boolean)
}
