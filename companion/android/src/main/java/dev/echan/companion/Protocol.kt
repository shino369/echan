package dev.echan.companion

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONObject
import java.net.URI
import java.nio.ByteBuffer
import java.util.UUID

internal fun message(type: String, vararg pairs: Pair<String, Any?>): JSONObject =
    JSONObject().put("v", 1).put("type", type).also { obj ->
        for ((name, value) in pairs) obj.put(name, value ?: JSONObject.NULL)
    }

internal fun JSONObject.text(name: String) = (opt(name) as? String)?.takeIf { it.isNotBlank() }

// Pair codes belong only in a fragment or a separate input. Never retain the input URL.
internal class Pairing private constructor(val origin: String, val code: String) {
    companion object {
        fun parse(raw: String, manualCode: String): Pairing {
            val uri = runCatching { URI(raw.trim()) }.getOrNull()
            require(uri != null && uri.scheme == "https" && uri.rawUserInfo == null &&
                uri.rawQuery == null && uri.rawPath in setOf("", "/") &&
                uri.host?.endsWith(".ts.net") == true && (uri.port == -1 || uri.port in 1..65535))
            val fragment = uri.rawFragment
            require(fragment == null || fragment.startsWith("pair="))
            val embedded = fragment?.removePrefix("pair=")
            val code = manualCode.trim().ifEmpty { embedded.orEmpty() }
            require(code.matches(Regex("[a-f0-9]{32}")) && (embedded == null || embedded == code))
            val origin = "https://${uri.rawAuthority}".toHttpUrl().toString().removeSuffix("/")
            return Pairing(origin, code)
        }
    }
}

internal data class Line(val offset: Long, val text: String?, val cue: String?, val serial: Long = 0)

// The default host inbox admits at most 32 MiB of mono s16le PCM.
internal const val MAX_REPLAY_SAMPLES = 16 * 1024 * 1024

// All sequence numbers and offsets use PCM samples or the bridge's unsigned 32-bit fields.
internal class Stream(
    val route: Long,
    val id: Long,
    val rate: Int,
    val session: String,
    val item: String?,
    private val replaySamples: Int = 0
) {
    init {
        require(replaySamples in 0..MAX_REPLAY_SAMPLES)
        require(rate in 8_000..96_000 && session.isNotBlank() && id in 1..0xffffffffL && route >= 0)
    }

    // Replays can arrive at twice real time. Buffer the admitted clip, including
    // when paused. Live streams with no declared length keep the 30 second cap.
    fun newQueue() = PcmQueue((if (replaySamples > 0) replaySamples else rate * 30) + 2048)

    private var seq = 0L
    private var latestOffset = -1L
    private val lines = sortedMapOf<Long, Line>()
    var samples = 0L
        private set
    var ended = false
        private set
    var receiptItem: String? = null
        private set

    fun matches(obj: JSONObject) = obj.optLong("routeGen", -1) == route && obj.optLong("streamId", -1) == id

    fun append(frame: ByteArray): ByteArray? {
        if (ended || frame.size !in 14..65548 || frame.size % 2 != 0) return null
        val header = ByteBuffer.wrap(frame)
        fun field() = header.int.toLong() and 0xffffffffL
        if (field() != route || field() != id || field() != seq) return null
        seq++
        samples += (frame.size - 12) / 2
        return frame.copyOfRange(12, frame.size)
    }

    fun line(line: Line) {
        if (line.offset > latestOffset && lines.size < 256) lines[line.offset] = line
    }

    // Withdraw queued text without changing sample positions or expression cues.
    fun redactCaptions() {
        for (entry in lines.entries) entry.setValue(entry.value.copy(text = null))
    }

    fun due(sample: Long): Line? {
        var result: Line? = null
        while (lines.isNotEmpty() && lines.firstKey() <= sample) {
            latestOffset = lines.firstKey()
            result = lines.remove(latestOffset)
        }
        return result
    }

    fun finish(total: Long, itemId: String? = null): Boolean {
        if (total != samples || ended || (replaySamples > 0 && total != replaySamples.toLong())) return false
        if (item != null && itemId != null && itemId != item) return false
        receiptItem = item ?: itemId
        ended = true
        return true
    }
}

internal data class Grant(val session: String, val id: String, val label: String, val queued: Boolean = false) {
    companion object {
        fun read(obj: JSONObject?): Grant? {
            val session = obj?.text("sessionId") ?: return null
            val id = obj.text("grantId") ?: return null
            if (!session.matches(Regex("s[0-9]{1,8}")) || !id.matches(Regex("[a-f0-9]{32}"))) return null
            return Grant(session, id, obj.text("label")?.take(96) ?: "Codex", obj.opt("queued") == true)
        }
    }
}

// A draft pins the session, not the most recent notification. The bridge owns
// the one-use ticket. Only a receipt inquiry may be repeated after an ambiguous send.
internal class Reply(val grant: Grant) {
    private var ticket: String? = null
    private var prepareId: String? = null
    private var submitted: String? = null
    var mode: String? = null
        private set

    fun prepare(): JSONObject {
        check(submitted == null)
        mode = null
        ticket = null
        prepareId = UUID.randomUUID().toString().replace("-", "")
        return message("reply.prepare", "sessionId" to grant.session, "grantId" to grant.id,
            "acceptsQueue" to true, "prepareId" to prepareId)
    }

    fun awaiting(obj: JSONObject): Boolean = ticket == null && submitted == null &&
        obj.text("grantId") == grant.id && when {
            obj.has("prepareId") -> prepareId != null && prepareId == obj.text("prepareId")
            else -> !grant.queued // Compatibility with direct-only bridges.
        }

    fun ready(obj: JSONObject): Boolean {
        if (!awaiting(obj) ||
            obj.text("sessionId") != grant.session || obj.text("type") != "reply.ready") return false
        val request = obj.text("requestId") ?: return false
        val intent = obj.text("mode") ?: return false
        if (!request.matches(Regex("[a-f0-9]{32}")) || intent !in setOf("start","steer","queue")) return false
        if (grant.queued != (intent == "queue")) return false
        ticket = request
        mode = intent
        return true
    }

    fun send(text: String): JSONObject? {
        val id = ticket ?: return null
        if (!validText(text)) return null
        ticket = null
        submitted = id
        return message("reply.send", "sessionId" to grant.session, "grantId" to grant.id,
            "requestId" to id, "mode" to mode, "text" to text)
    }

    fun status() = submitted?.let { message("reply.status", "requestId" to it) }

    fun outcome(obj: JSONObject): String? {
        if (submitted == null || submitted != obj.text("requestId")) return null
        return obj.text("outcome")?.takeIf { it in setOf("accepted", "rejected", "unknown", "pending") }
    }

    companion object {
        fun validText(s: String) = s.isNotBlank() && s.length <= 2000 &&
            s.none { it.isISOControl() && it !in "\t\r\n" } &&
            s.toByteArray().toString(Charsets.UTF_8) == s
    }
}
