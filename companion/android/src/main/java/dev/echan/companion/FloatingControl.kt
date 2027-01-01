package dev.echan.companion

import android.content.Intent
import android.provider.Settings
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleResumeEffect

internal enum class WindowChoice { NORMAL, RECORDING, OUTING }

@Composable internal fun BoxScope.FloatingControl(
    active: Boolean, show: () -> Unit, close: () -> Unit,
    recordDemo: (() -> Unit)? = null, recording: Boolean = false
) {
    val context = LocalContext.current
    var explain by rememberSaveable { mutableStateOf<WindowChoice?>(null) }
    var demoPrompt by remember { mutableStateOf(false) }
    if (active) {
        Column(Modifier.align(Alignment.CenterStart).fillMaxWidth(.6f)
            .verticalScroll(rememberScrollState()).padding(10.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(if (recording) "録画用の小窓" else "小窓で表示中", color = lavender, fontSize = 18.sp)
            Text("ドラッグで移動、ピンチでサイズ変更", color = dim, fontSize = 12.sp)
            Text("タップで操作と吹き出し設定", color = dim, fontSize = 12.sp)
            if (!recording) {
                Text("長押しで返信画面を開く（許可時）", color = dim, fontSize = 12.sp)
                Text("ダブルタップでもう一度聴く", color = dim, fontSize = 12.sp)
            }
            Button(onClick = close) { Text("ここに戻す") }
        }
        return
    }
    FilledTonalButton(onClick = {
        if (Settings.canDrawOverlays(context)) show() else explain = WindowChoice.NORMAL
    }, modifier = Modifier.align(Alignment.TopEnd).padding(top = 4.dp, end = 10.dp),
        colors = ButtonDefaults.filledTonalButtonColors(containerColor = ink.copy(.86f), contentColor = lavender),
        contentPadding = PaddingValues(horizontal = 13.dp, vertical = 6.dp)) {
        Icon(painterResource(R.drawable.ic_open_companion), null, Modifier.size(16.dp))
        Spacer(Modifier.width(6.dp))
        Text(if (recordDemo == null) "浮かべる" else "通常（録画不可）", fontSize = 13.sp)
    }
    if (recordDemo != null) {
        Button(onClick = {
            if (Settings.canDrawOverlays(context)) demoPrompt = true else explain = WindowChoice.RECORDING
        },
            modifier = Modifier.align(Alignment.BottomCenter).padding(12.dp)) {
            Text("録画用に浮かべる")
        }
        if (demoPrompt) AlertDialog(
            onDismissRequest = { demoPrompt = false },
            title = { Text("サンプルを画面録画に含める") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("この小窓と吹き出しが画面共有や録画に映り、許可された録音アプリがサンプルの声を収録できます。")
                    Text("録画は自動で始まりません。端末の画面録画で「画面全体」と「デバイスの音声」を選んでください。通知やほかのアプリも映ります。")
                    Text("小窓を閉じるか画面を消すと許可が終了します。")
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    demoPrompt = false
                    if (Settings.canDrawOverlays(context)) recordDemo() else explain = WindowChoice.RECORDING
                }) { Text("声と吹き出しを許可") }
            },
            dismissButton = { TextButton(onClick = { demoPrompt = false }) { Text("今はしない") } }
        )
    }
    explain?.let { choice ->
        OverlayPermission(choice, { explain = null }) {
            explain = null
            if (choice == WindowChoice.NORMAL) show() else if (recordDemo != null) demoPrompt = true
        }
    }
}

@Composable internal fun OverlayPermission(choice: WindowChoice, cancel: () -> Unit, show: () -> Unit) {
    val context = LocalContext.current
    var granted by remember { mutableStateOf(Settings.canDrawOverlays(context)) }
    var manual by remember { mutableStateOf(false) }
    LifecycleResumeEffect(context) {
        granted = Settings.canDrawOverlays(context)
        onPauseOrDispose {}
    }
    AlertDialog(onDismissRequest = cancel, title = { Text("他のアプリの上に表示") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (!granted) {
                    if (manual) Text("Android の設定で「他のアプリの上に重ねて表示」を検索してください。")
                    Text("設定で「E-chan Companion」を選び、重ねて表示する権限を許可してから、ここに戻ってください。")
                }
                Text("ドラッグで移動、ピンチでサイズ変更、タップで操作できます。小窓の内側は透明な部分もタップを受け取ります。")
                Text("吹き出しをオンにすると、ほかのアプリの上にも新しい字幕が表示されます。")
            }
        }, confirmButton = {
            TextButton(onClick = {
                if (granted) show()
                else try {
                    context.startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION))
                } catch (_: RuntimeException) {
                    manual = true
                }
            }) { Text(when {
                !granted -> "設定を開く"
                choice == WindowChoice.RECORDING -> "録画設定に進む"
                choice == WindowChoice.OUTING -> "一緒に出かける"
                else -> "小窓を表示"
            }) }
        }, dismissButton = {
            TextButton(onClick = cancel) { Text("今はしない") }
        })
}
