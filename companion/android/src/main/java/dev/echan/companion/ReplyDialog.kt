package dev.echan.companion

import android.Manifest
import android.os.SystemClock
import android.content.pm.PackageManager
import android.speech.SpeechRecognizer
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.activity.compose.BackHandler
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.delay

@Composable internal fun ReplyDialog(
    form: Form, dismiss: () -> Unit, refresh: () -> Unit, send: (String) -> Unit, recording: (Boolean) -> Unit
) {
    val context = LocalContext.current
    val draft by form.draft.collectAsState()
    var language by remember { mutableStateOf(Language.JAPANESE) }
    var listening by remember { mutableStateOf(false) }
    var warning by remember { mutableStateOf<String?>(null) }
    var expired by remember(form) { mutableStateOf(SystemClock.elapsedRealtime() >= form.until) }
    val available = remember { SpeechRecognizer.isOnDeviceRecognitionAvailable(context) }
    var allowed by remember { mutableStateOf(context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
        PackageManager.PERMISSION_GRANTED) }
    val request = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        allowed = it
        warning = if (it) null else "マイクはオフです。文字で返信できます"
    }
    val mic = remember(form.grant) {
        Dictation(context, { listening = it; recording(it) }, { result ->
            if (draft.length + result.length <= 2000) form.draft.value = draft + result
            else warning = "音声入力を追加すると2,000文字を超えます。下書きを短くしてください"
        }, { warning = it })
    }
    DisposableEffect(mic) { onDispose { mic.cancel() } }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { mic.cancel() }
    LaunchedEffect(form) {
        delay((form.until - SystemClock.elapsedRealtime()).coerceAtLeast(0))
        expired = true
    }
    BackHandler(onBack = dismiss)
    Box(Modifier.fillMaxSize().padding(18.dp), contentAlignment = Alignment.Center) {
        Surface(modifier = Modifier.widthIn(max = 480.dp), shape = RoundedCornerShape(26.dp), color = panel) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("返信先", color = lavender, fontSize = 13.sp)
                Text(form.grant.label + " · " + form.grant.session, fontWeight = FontWeight.SemiBold,
                    fontSize = 18.sp)
                Text(when {
                    form.unavailable -> "今は返信できません。PC 側の状態を確認してください"
                    expired -> "送信前に宛先をもう一度確認してください"
                    form.mode == "queue" -> "Codex Desktop に送ります。15秒で届かなければ取り消しを試みますが、後から届く場合があります。"
                    form.mode == "steer" -> "現在の作業に指示を追加します"
                    form.mode == "start" -> "このセッションの続きとして送ります"
                    else -> "宛先を確認中…"
                }, color = dim, fontSize = 14.sp)
                OutlinedTextField(draft, { form.draft.value = it; warning = null }, minLines = 2, maxLines = 5,
                    readOnly = listening, placeholder = { Text("メッセージ") },
                    isError = draft.isNotBlank() && !Reply.validText(draft),
                    supportingText = { Text("${draft.length} / 2,000") },
                    modifier = Modifier.fillMaxWidth().testTag("draft"), shape = RoundedCornerShape(16.dp))
                if (!available) {
                    Text(Dictation.UNAVAILABLE, color = dim, fontSize = 13.sp)
                } else if (!allowed) {
                    OutlinedButton(onClick = { request.launch(Manifest.permission.RECORD_AUDIO) },
                        modifier = Modifier.fillMaxWidth()) { Text("音声入力を許可") }
                } else {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Language.entries.forEach { option ->
                            FilterChip(selected = language == option, enabled = !listening,
                                onClick = { language = option; warning = null }, label = { Text(option.label) })
                        }
                    }
                    Box(Modifier.fillMaxWidth().heightIn(min = 52.dp)
                        .background(if (listening) mint else ink, RoundedCornerShape(22.dp))
                        .pointerInput(mic, language) {
                            detectTapGestures(onPress = {
                                warning = null
                                mic.start(language)
                                if (tryAwaitRelease()) mic.finish() else mic.cancel()
                            })
                        }, contentAlignment = Alignment.Center) {
                        Text(if (listening) "音声入力中…" else "押して話す  ·  端末内",
                            color = if (listening) ink else mint)
                    }
                }
                warning?.let { Text(it, color = MaterialTheme.colorScheme.error, fontSize = 13.sp) }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically) {
                    TextButton(onClick = dismiss) { Text("取消") }
                    if (form.unavailable || expired) {
                        Button(onClick = refresh, enabled = !listening) { Text("宛先を再確認") }
                    } else {
                        Button(onClick = { send(draft) },
                            enabled = form.mode != null && !listening && Reply.validText(draft)) {
                            Text(when (form.mode) {
                                "queue" -> "順番待ちで送信"
                                "steer" -> "実行中の指示に追加"
                                else -> "送信"
                            })
                        }
                    }
                }
            }
        }
    }
}
