package dev.echan.companion

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONObject

internal class ModelData(val rig: ByteArray, val binary: ByteArray)

/** One paired host and one reconnect loop per service. All callbacks run on Main. */
internal class Connection(
    private val scope: CoroutineScope,
    private val store: SessionStore,
    audio: AudioPort
) {
    private var bridge: Bridge? = null
    private var link: SocketLink? = null
    private var job: Job? = null
    private var fetch: Job? = null
    private var paired: Session? = null
    val receiver = Receiver(audio, android.os.SystemClock::elapsedRealtime) { link?.send(it) == true }
    val state = MutableStateFlow(LinkState(Phase.LOADING))
    val model = MutableStateFlow<ModelData?>(null)

    fun restore() {
        job = scope.launch {
            val session = withContext(Dispatchers.IO) { storage.withLock { store.load() } }
            if (session == null) state.value = LinkState() else listen(session)
        }
    }

    fun pair(input: Pairing) {
        if (state.value.phase != Phase.SETUP) return
        val host = Bridge(input.origin.toHttpUrl())
        bridge = host
        state.value = LinkState(Phase.CLAIMING, input.origin)
        job = scope.launch {
            try {
                val claim = withContext(Dispatchers.IO) { host.claim(input.code) }
                state.value = LinkState(Phase.CONFIRM, input.origin, claim.confirm)
                val session = withTimeoutOrNull(100_000) {
                    var result: Session? = null
                    while (result == null) {
                        delay(1400)
                        result = withContext(Dispatchers.IO) { host.exchange(claim) }
                    }
                    result
                } ?: error("Expired")
                withContext(Dispatchers.IO) { storage.withLock { store.save(session) } }
                listen(session)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                host.cancel()
                state.value = LinkState(message = "接続できませんでした。Tailscale と PC の状態を確認し、新しいコードで試してください。")
            }
        }
    }

    fun reconnect() {
        val session = paired ?: return
        job?.cancel()
        resetSocket()
        job = scope.launch { listen(session) }
    }

    private suspend fun listen(session: Session) {
        paired = session
        val host = bridge ?: Bridge(session.origin.toHttpUrl()).also { bridge = it }
        var delayMs = 1000L
        while (currentCoroutineContext().isActive) {
            state.value = LinkState(Phase.CONNECTING, session.origin)
            val socket = SocketLink(host, session)
            link = socket
            val result = try {
                socket.run({ msg ->
                    if (msg.text("type") == "welcome") {
                        state.value = state.value.copy(modelAvailable = msg.optBoolean("modelAvailable"))
                    }
                    receiver.receive(msg)
                    if (msg.text("type") == "snapshot" && receiver.state.value.online) {
                        state.value = state.value.copy(phase = Phase.ONLINE)
                        delayMs = 1000L
                    }
                }, receiver::bytes)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) { LinkEnd.LOST }
            if (link !== socket) return
            resetSocket()
            when (result) {
                LinkEnd.REVOKED -> {
                    forget("PC でこの端末の登録が解除されました")
                    return
                }
                LinkEnd.REPLACED -> {
                    state.value = LinkState(Phase.REPLACED, session.origin)
                    return
                }
                LinkEnd.LOST -> {
                    state.value = LinkState(Phase.RETRY, session.origin)
                    delay(delayMs)
                    delayMs = (delayMs * 2).coerceAtMost(30000L)
                }
            }
        }
    }

    fun loadModel() {
        val session = paired ?: return
        val host = bridge ?: return
        val socket = link ?: return
        val status = state.value
        if (!status.modelAvailable || status.fetching || status.phase != Phase.ONLINE) return
        state.value = status.copy(fetching = true)
        fetch = scope.launch {
            try {
                val data = withContext(Dispatchers.IO) {
                    val rig = host.model(session, "rig.json")
                    JSONObject(rig.decodeToString())
                    ensureActive()
                    ModelData(rig, host.model(session, "rig.p2lrt"))
                }
                if (link === socket) model.value = data
            } catch (e: CancellationException) {
                throw e
            } catch (_: Revoked) {
                if (link === socket) forget("PC で登録状態を確認してください")
            } catch (_: Exception) {
                if (link === socket) receiver.notice("モデルを読み込めません。音声と字幕で続けられます")
            } finally {
                if (link === socket) state.value = state.value.copy(fetching = false)
            }
        }
    }

    suspend fun modelForOuting(): Boolean {
        if (model.value != null) return true
        val socket = link ?: return false
        loadModel()
        fetch?.join()
        return socket === link && model.value != null
    }

    fun hideModel() { model.value = null }

    private fun resetSocket() {
        link = null
        receiver.disconnect()
        fetch?.cancel()
        bridge?.cancel()
        hideModel()
    }

    fun forget(message: String? = null) {
        close()
        state.value = LinkState(Phase.LOADING)
        scope.launch {
            val ok = withContext(Dispatchers.IO + NonCancellable) {
                storage.withLock { runCatching { store.clear() }.isSuccess }
            }
            state.value = LinkState(message = if (ok) message else "登録の削除に失敗しました。PC から端末を解除してください")
        }
    }

    fun close() {
        job?.cancel()
        resetSocket()
        receiver.disconnect(forget = true)
        paired = null
        bridge = null
    }

    private companion object { val storage = Mutex() }
}
