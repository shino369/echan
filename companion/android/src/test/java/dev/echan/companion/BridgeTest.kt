package dev.echan.companion

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.*
import org.junit.Assert.*

class BridgeTest {
    private val server = MockWebServer()
    private lateinit var bridge: Bridge
    private val code = "cd".repeat(16)
    private val credential = "ab".repeat(32)

    @Before fun setup() {
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("localhost")
            .addSubjectAlternativeName("127.0.0.1").addSubjectAlternativeName("::1").build()
        val tls = HandshakeCertificates.Builder().heldCertificate(cert).build()
        server.useHttps(tls.sslSocketFactory(), false)
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        val client = OkHttpClient.Builder()
            .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build()
        server.start()
        bridge = Bridge(server.url("/"), client)
    }

    @After fun stop() { server.shutdown() }

    @Test fun explicitPairingAndAuthenticatedWebSocket() {
        server.enqueue(MockResponse().setBody("""{"ok":true,"claimId":"abc","confirmCode":"123-456"}"""))
        val claim = bridge.claim(code)
        val sent = server.takeRequest()
        assertEquals("/api/pair/claim",sent.path)
        assertEquals(bridge.origin,sent.getHeader("Origin"))
        assertNull(sent.getHeader("Authorization"))
        assertEquals(code,JSONObject(sent.body.readUtf8()).getString("code"))
        assertEquals("123-456",claim.confirm)
        server.enqueue(MockResponse().setResponseCode(202))
        assertNull(bridge.exchange(claim))
        server.enqueue(MockResponse().setHeader("Set-Cookie",
            "echan_companion=$credential; Path=/; HttpOnly; SameSite=Strict; Secure"))
        val session = bridge.exchange(claim)!!
        assertFalse(session.toString().contains(credential))
        val socket = bridge.socketRequest(session)
        assertEquals("/ws",socket.url.encodedPath)
        assertTrue(socket.url.isHttps)
        assertNull(socket.url.query)
        assertEquals("Bearer $credential",socket.header("Authorization"))
        assertEquals(bridge.origin,socket.header("Origin"))
    }

    @Test fun refusesRedirectsAndInsecureCookies() {
        val claim=Claim("abc","123-456")
        server.enqueue(MockResponse().setResponseCode(307).setHeader("Location",server.url("/other")))
        assertThrows(Exception::class.java){bridge.exchange(claim)}
        assertEquals(1,server.requestCount)
        server.enqueue(MockResponse().setHeader("Set-Cookie","echan_companion=$credential; Path=/"))
        assertThrows(Exception::class.java){bridge.exchange(claim)}
        assertThrows(Exception::class.java){Bridge("http://host.test/".toHttpUrl())}
        assertThrows(Exception::class.java){bridge.socketRequest(Session("https://other.ts.net",credential))}
    }

    @Test fun websocketSendsHelloAndHonorsRemoteRevocation() = runBlocking {
        val sent = mutableListOf<String>()
        server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                val msg = JSONObject(text)
                sent.add(msg.getString("type"))
                if (msg.optJSONArray("codecs")?.optString(0) == "pcm_s16le") {
                    webSocket.send(message("welcome", "codec" to "pcm_s16le").toString())
                    webSocket.send(message("snapshot", "route" to "pc", "routeGen" to 4).toString())
                    webSocket.send(ByteArray(16).toByteString())
                } else webSocket.send(message("revoked").toString())
            }
        }))
        val link = SocketLink(bridge, Session(bridge.origin, credential))
        val seen = mutableListOf<String>()
        val result = withTimeout(7000) {
            link.run({ msg -> seen.add(msg.getString("type")) }, {
                assertEquals(16, it.size)
                link.send(message("inbox.list"))
            })
        }
        assertEquals(LinkEnd.REVOKED, result)
        assertEquals(listOf("welcome", "snapshot"), seen)
        assertEquals(listOf("hello", "inbox.list"), sent)
        assertFalse(link.send(message("inbox.list")))
        val request = server.takeRequest()
        assertEquals("Bearer $credential", request.getHeader("Authorization"))
        assertEquals(bridge.origin, request.getHeader("Origin"))
    }

    @Test fun socketRejectsOversizedAudioAndDoesNotFightAReplacement() = runBlocking {
        val session = Session(bridge.origin, credential)
        for (expected in listOf(LinkEnd.LOST, LinkEnd.REPLACED, LinkEnd.REVOKED)) {
            if (expected == LinkEnd.REVOKED) server.enqueue(MockResponse().setResponseCode(401))
            else server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (expected == LinkEnd.LOST) webSocket.send(ByteArray(65549).toByteString())
                    else webSocket.close(4000, "replaced")
                }
            }))
            val result = withTimeout(7000) {
                SocketLink(bridge, session).run({ fail() }, { fail() })
            }
            assertEquals(expected, result)
        }
    }

    @Test fun replayMetadataBurstSurvivesASlowAudioStart() = runBlocking {
        server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                webSocket.send(message("snapshot", "route" to "pc", "routeGen" to 4).toString())
                webSocket.send(message("speech.begin", "streamId" to 6).toString())
                repeat(96) {
                    webSocket.send(message("speech.line", "offset" to it, "text" to "line").toString())
                }
                webSocket.send(ByteArray(16).toByteString())
                webSocket.send(message("revoked").toString())
            }
        }))
        val offsets = mutableListOf<Int>()
        var audio = 0
        val client = SocketLink(bridge, Session(bridge.origin, credential))
        val result = withTimeout(7000) {
            client.run({ msg ->
                when (msg.text("type")) {
                    // Simulate the main thread being busy opening the physical AudioTrack.
                    "speech.begin" -> Thread.sleep(250)
                    "speech.line" -> offsets.add(msg.getInt("offset"))
                    else -> Unit
                }
            }, { audio++ })
        }
        assertEquals((0 until 96).toList(), offsets)
        assertEquals(1, audio)
        assertEquals(LinkEnd.REVOKED, result)
    }

    @Test fun modelRetrievalIsBoundedAndDataOnly() {
        val s=Session(bridge.origin,credential)
        for (path in listOf("p2l.js","p2l_runtime.wasm","../config.json","https://other.test")) {
            assertThrows(IllegalArgumentException::class.java){bridge.model(s,path)}
        }
        server.enqueue(MockResponse().setBody("{}"))
        assertEquals("{}",bridge.model(s,"rig.json").decodeToString())
        assertEquals("/model/rig.json",server.takeRequest().path)
        server.enqueue(MockResponse().setBody("x".repeat(1024*1024*3)))
        assertThrows(Exception::class.java){bridge.model(s,"rig.json")}
        server.enqueue(MockResponse().setResponseCode(401))
        assertThrows(Revoked::class.java){bridge.model(s,"rig.p2lrt")}
    }
}
