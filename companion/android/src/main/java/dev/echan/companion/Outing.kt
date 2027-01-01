package dev.echan.companion

import android.provider.Settings
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** One user action authorizes a private output on this connection only.
 * A missing model can still leave the confirmed headset usable. */
internal suspend fun takeAlong(
    receiver: Receiver, load: (suspend () -> Boolean)?, timeoutMs: Long = 6000, show: () -> Boolean
) {
    val initial = receiver.state.value
    if (!initial.online || initial.armed || initial.form != null) return
    receiver.arm(headphones = true, phoneOnly = true)
    if (!receiver.state.value.armed) return
    val ready = try {
        withTimeoutOrNull(timeoutMs) {
            receiver.state.first { !it.armed || !it.online || it.route == "phone" }
        }
    } finally {
        receiver.cancelUnconfirmedRoute()
    }
    if (ready == null) return receiver.notice("PC の応答がありません。再生先を確認してください")
    if (!ready.listening || !ready.privateOnly || load == null) return
    val loaded = load()
    val current = receiver.state.value
    if (!current.listening || !current.privateOnly || current.generation != ready.generation ||
        current.form != null) return
    if (!loaded || !show()) receiver.notice("小窓を表示できません。イヤホンと字幕で続けられます")
}

@Composable internal fun OutingControl(
    service: PlaybackService, feed: Feed, available: Boolean, hasModel: Boolean
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var task by remember { mutableStateOf<Job?>(null) }
    var explain by remember { mutableStateOf(false) }
    val floating by service.floating.active.collectAsState()
    val receiver = service.receiver
    val canFloat = (available || hasModel) && !floating
    val busy = task != null
    val returning = feed.armed || busy
    fun leave() {
        if (task != null || !feed.online) return
        val load: (suspend () -> Boolean)? = if (canFloat) service.connection::modelForOuting else null
        val job = scope.launch {
            takeAlong(receiver, load) {
                Settings.canDrawOverlays(context) && service.floating.show()
            }
        }
        task = job
        job.invokeOnCompletion { if (task === job) task = null }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { task?.cancel() }
    val label = when {
        !feed.online -> "接続を待っています"
        busy -> "準備を中止して PC に戻す"
        returning -> "PC に戻す"
        else -> "一緒に出かける"
    }
    val hint = when {
        busy -> "準備中"
        returning -> "小窓と端末の再生を終了"
        !canFloat -> "イヤホンのみ"
        !hasModel -> "イヤホン・モデル読込"
        else -> "イヤホン・小窓"
    }
    Button(onClick = {
        when {
            returning -> {
                task?.cancel()
                service.floating.close()
                receiver.routeToPc(false)
            }
            canFloat && !Settings.canDrawOverlays(context) -> explain = true
            else -> leave()
        }
    }, enabled = feed.online, modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
        colors = ButtonDefaults.buttonColors(containerColor = if (returning) panel else lavender,
            contentColor = if (returning) lavender else ink)) {
        Text(label, fontWeight = FontWeight.SemiBold)
        if (feed.online && !busy) {
            Spacer(Modifier.width(10.dp))
            Text(hint, color = if (returning) dim else ink.copy(alpha = .74f),
                fontSize = 11.sp, lineHeight = 14.sp)
        }
    }
    if (explain && feed.online && canFloat && !returning) {
        OverlayPermission(WindowChoice.OUTING, { explain = false }) {
            explain = false
            leave()
        }
    }
}
