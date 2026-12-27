package dev.echan.companion

import okhttp3.Cookie
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.concurrent.TimeUnit

internal class Claim(val id: String, val confirm: String)
internal class Session(val origin: String, val token: String)
internal class Revoked : IOException("Device authorization expired")

/** Keep bearer credentials confined to the paired host. No redirects or disk HTTP cache. */
internal class Bridge(private val base: HttpUrl, transport: OkHttpClient = OkHttpClient()) {
    init {
        require(base.isHttps && base.encodedPath == "/" && base.query == null &&
            base.fragment == null && base.username.isEmpty() && base.password.isEmpty())
    }
    val origin = base.toString().removeSuffix("/")
    private val http = transport.newBuilder()
        .cache(null)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .pingInterval(10, TimeUnit.SECONDS)
        .build()

    private fun request(path: String, session: Session? = null): Request.Builder {
        val builder = Request.Builder().url(origin + path).header("Origin", origin)
        if (session != null) {
            require(session.origin == origin)
            builder.header("Authorization", "Bearer " + session.token)
        }
        return builder
    }

    private fun post(path: String, data: JSONObject): Response {
        val body = data.toString().toRequestBody("application/json".toMediaType())
        return http.newCall(request(path).post(body).build()).execute()
    }

    fun claim(code: String): Claim {
        val body = JSONObject().put("code", code).put("deviceName", "E-chan Android")
        post("/api/pair/claim", body).use { res ->
            check(res.code == 200)
            val data = JSONObject(res.bytesUpTo(16384).decodeToString())
            return Claim(data.getString("claimId"), data.getString("confirmCode"))
        }
    }

    fun exchange(claim: Claim): Session? {
        post("/api/pair/exchange", JSONObject().put("claimId", claim.id)).use { res ->
            if (res.code == 202) return null
            check(res.code == 200)
            val cookie = Cookie.parseAll(base, res.headers).single {
                it.name == "echan_companion" && it.secure && it.httpOnly && it.hostOnly &&
                    it.path == "/" && it.matches(base)
            }
            check(cookie.value.matches(Regex("[a-f0-9]{64}")))
            return Session(origin, cookie.value)
        }
    }

    fun socketRequest(session: Session) = request("/ws", session).build()

    fun connect(session: Session, listener: WebSocketListener) =
        http.newWebSocket(socketRequest(session), listener)

    fun model(session: Session, name: String): ByteArray {
        val limit = when (name) {
            "rig.json" -> 2 * 1024 * 1024
            "rig.p2lrt" -> 64 * 1024 * 1024
            else -> throw IllegalArgumentException("Not model data")
        }
        http.newCall(request("/model/$name", session).build()).execute().use { res ->
            if (res.code == 401 || res.code == 403) throw Revoked()
            check(res.code == 200)
            return res.bytesUpTo(limit)
        }
    }

    private fun Response.bytesUpTo(limit: Int): ByteArray {
        val data = checkNotNull(body)
        val length = data.contentLength()
        require(length <= limit)
        val stream = data.byteStream()
        if (length >= 0) {
            val bytes = ByteArray(length.toInt())
            java.io.DataInputStream(stream).readFully(bytes)
            return bytes
        }
        val result = ByteArrayOutputStream()
        val block = ByteArray(16384)
        while (true) {
            val n = stream.read(block)
            if (n < 0) return result.toByteArray()
            require(result.size() + n <= limit)
            result.write(block, 0, n)
        }
    }

    fun cancel() = http.dispatcher.cancelAll()
}
