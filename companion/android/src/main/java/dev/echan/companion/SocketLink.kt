package dev.echan.companion

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.trySendBlocking
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicReference

internal enum class LinkEnd { REVOKED, REPLACED, LOST }

/** A link owns one socket. Never reuse a queue or replay sends across connection attempts. */
internal class SocketLink(private val bridge: Bridge, private val session: Session) {
    private val incoming = Channel<Any>(64)
    private val end = AtomicReference<LinkEnd?>()
    private var socket: WebSocket? = null

    private fun close(reason: LinkEnd) {
        if (end.compareAndSet(null, reason)) incoming.close()
    }

    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            val hello = message("hello", "codecs" to JSONArray().put("pcm_s16le"),
                "orderedPlayback" to true)
            if (!webSocket.send(hello.toString())) close(LinkEnd.LOST)
        }

        // OkHttp calls onMessage on its reader thread. Let a full channel slow that
        // thread while the UI opens AudioTrack. Cancellation releases blocked sends.
        override fun onMessage(webSocket: WebSocket, text: String) {
            if (text.length > 512 * 1024 || !incoming.trySendBlocking(text).isSuccess) close(LinkEnd.LOST)
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (bytes.size !in 14..65548 || !incoming.trySendBlocking(bytes).isSuccess) close(LinkEnd.LOST)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            close(when (code) {
                4000 -> LinkEnd.REPLACED
                4001 -> LinkEnd.REVOKED
                else -> LinkEnd.LOST
            })
            webSocket.close(1000, null)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            close(if (response?.code == 401) LinkEnd.REVOKED else LinkEnd.LOST)
        }
    }

    fun send(msg: JSONObject): Boolean {
        val ws = socket ?: return false
        if (end.get() != null) return false
        if (ws.queueSize() < 65536 && ws.send(msg.toString())) return true
        close(LinkEnd.LOST)
        return false
    }

    suspend fun run(control: (JSONObject) -> Unit, audio: (ByteArray) -> Unit): LinkEnd {
        check(socket == null && end.get() == null)
        socket = bridge.connect(session, listener)
        var connected = false
        try {
            while (end.get() == null) {
                val frame = if (connected) incoming.receiveCatching().getOrNull()
                else withTimeoutOrNull(15000) { incoming.receiveCatching().getOrNull() }
                if (frame == null || end.get() != null) break
                when (frame) {
                    is ByteString -> if (connected) audio(frame.toByteArray())
                    is String -> {
                        val msg = runCatching { JSONObject(frame) }.getOrNull() ?: break
                        if (msg.optInt("v") != 1) break
                        when (msg.text("type")) {
                            "revoked" -> return LinkEnd.REVOKED
                            "welcome" -> if (msg.text("codec") != "pcm_s16le") break
                            "snapshot" -> connected = true
                        }
                        control(msg)
                    }
                }
            }
            return end.get() ?: LinkEnd.LOST
        } finally {
            close(LinkEnd.LOST)
            socket?.cancel()
            socket = null
            incoming.cancel()
        }
    }
}
