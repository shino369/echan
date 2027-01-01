package dev.echan.companion

import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Bundle
import android.os.IBinder
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay

/** Binding survives rotation. The activity never owns the stream or the microphone in background. */
internal class Binding(private val app: Application) : AndroidViewModel(app), ServiceConnection {
    var service by mutableStateOf<PlaybackService?>(null)
        private set
    private val bound = app.bindService(Intent(app, PlaybackService::class.java).setAction(BIND_PLAYER),
        this, Context.BIND_AUTO_CREATE)

    override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
        service = (binder as? PlaybackService.Local)?.owner
    }

    override fun onServiceDisconnected(name: ComponentName?) { service = null }
    override fun onCleared() { if (bound) app.unbindService(this) }
}

class MainActivity : ComponentActivity() {
    private val binding by viewModels<Binding>()
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        enableEdgeToEdge()
        setContent {
            CompanionTheme {
                val service = binding.service
                if (service == null) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Star(Modifier.size(80.dp)) }
                } else {
                    val connection = service.connection
                    val link by connection.state.collectAsStateWithLifecycle()
                    if (link.phase in listOf(Phase.LOADING, Phase.SETUP, Phase.CLAIMING, Phase.CONFIRM)) {
                        PairScreen(link, connection::pair) { connection.forget() }
                    } else {
                        Connected(service, link)
                    }
                }
            }
        }
    }
}

private enum class Screen { HOME, SESSIONS, INBOX, SETTINGS, OUTPUT, SPEAKER, FORGET }

@Composable internal fun Connected(service: PlaybackService, link: LinkState) {
    val connection = service.connection
    val receiver = service.receiver
    val feed by receiver.state.collectAsStateWithLifecycle()
    val model by connection.model.collectAsStateWithLifecycle()
    var screen by remember { mutableStateOf(Screen.HOME) }
    val home = { screen = Screen.HOME }
    val form = feed.form
    if (form != null) {
        key(form.grant) {
            ReplyDialog(form, receiver::cancelForm, { receiver.prepare(form.grant.session) },
                receiver::sendReply, receiver::recording)
        }
        return
    }

    val notice = feed.notice
    LaunchedEffect(notice) {
        if (notice != null) {
            delay(6000)
            receiver.notice(null)
        }
    }
    LaunchedEffect(feed.receipt) {
        if (feed.receipt == "pending") {
            delay(14000)
            receiver.checkReceipt()
        } else if (feed.receipt == "accepted") {
            delay(5000)
            receiver.clearReceipt()
        }
    }
    BackHandler(screen != Screen.HOME, home)
    Column(Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxWidth().weight(1f)) {
            when (screen) {
                Screen.HOME -> HomeScreen(feed, link,
                    options = { screen = Screen.SETTINGS }, inbox = { screen = Screen.INBOX },
                    output = { screen = Screen.OUTPUT }, pause = { receiver.pause(!feed.paused) },
                    stop = receiver::stop,
                    replay = { feed.repeatId?.let { receiver.replay(it, true) } },
                    reply = { if (feed.grant == receiver.state.value.grant) receiver.prepare(it) },
                    sessions = { screen = Screen.SESSIONS },
                    outing = { OutingControl(service, feed, link.modelAvailable, model != null) }
                ) {
                    val data = model
                    if (data == null) {
                        AudioStage(link, service, connection::loadModel)
                    } else {
                        val floating by service.floating.active.collectAsStateWithLifecycle()
                        if (!floating) Stage(data, service, Modifier.fillMaxSize()) {
                            connection.hideModel()
                            receiver.notice("描画できませんでした。音声と字幕に切り替えました")
                        }
                        val offer = feed.demoSource?.takeIf { feed.playing == null }?.let {
                            RecordingTarget(it, feed.demoEpoch, data)
                        }
                        fun handleResult(opened: Boolean) {
                            if (!opened) receiver.notice("小窓の表示権限と PC の接続を確認してください")
                        }
                        key(offer) {
                            FloatingControl(floating, { handleResult(service.floating.show()) }, service.floating::close,
                                recordDemo = offer?.let { target ->
                                    { handleResult(service.floating.showRecording(target)) }
                                }, recording = service.floating.recordingDemo)
                        }
                    }
                }
                Screen.SESSIONS -> Sessions(feed, receiver, home)
                Screen.INBOX -> Inbox(feed, receiver, home)
                Screen.SETTINGS -> Options(link, service, feed, model != null, home) { screen = Screen.FORGET }
                Screen.OUTPUT -> OutputChoice(receiver, home) { screen = Screen.SPEAKER }
                Screen.SPEAKER -> Confirm("端末の出力で聴く", "スピーカーから音声が流れる場合があります。周りを確認してください。",
                    "この出力を許可", home) { receiver.arm(false); home() }
                Screen.FORGET -> Confirm("登録を削除", "この端末の接続情報を消します。PC 側の端末一覧からも解除してください。",
                    "削除", home) { connection.forget() }
            }
        }
        if (notice != null) {
            Surface(onClick = { receiver.notice(null) }, color = panel) {
                Text(notice, Modifier.fillMaxWidth().padding(16.dp))
            }
        }
        val receipt = feed.receipt
        if (receipt != null) Receipt(receipt, receiver)
    }
}
