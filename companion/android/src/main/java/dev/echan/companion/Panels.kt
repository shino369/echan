package dev.echan.companion

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.abs

@Composable internal fun AudioStage(link: LinkState, service: PlaybackService, load: () -> Unit) {
    var samples by remember { mutableStateOf<ByteArray?>(null) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(service, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (isActive) {
                samples = service.output.window()?.second
                delay(if (samples == null) 300 else 65)
            }
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (this@BoxWithConstraints.maxHeight > 212.dp) Star(Modifier.size(108.dp))
            Canvas(Modifier.width(130.dp).height(26.dp)) {
                val data = samples
                for (i in 0..16) {
                    val at = i * size.width / 16f
                    val level = if (data == null) 0f else (i * 120 until (i+1)*120)
                        .maxOf { abs(data[2*it+1].toInt()) } / 128f
                    val dy = (2.dp.toPx() + size.height * level).coerceAtMost(center.y)
                    drawLine(if (i in 6..10) mint else lavender, Offset(at, center.y-dy),
                        Offset(at, center.y+dy), 3.dp.toPx(), StrokeCap.Round)
                }
            }
            if (link.modelAvailable && link.phase == Phase.ONLINE) {
                FilledTonalButton(onClick = load, enabled = !link.fetching) {
                    Text(if (link.fetching) "モデルを読込中…" else "Live2D を表示")
                }
            } else if (this@BoxWithConstraints.maxHeight > 130.dp) Text("音声と字幕", color = dim)
        }
    }
}

@Composable private fun PanelHeader(title: String, back: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        TextButton(onClick = back) { Text("‹  戻る") }
        Spacer(Modifier.width(10.dp))
        Text(title, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
    }
}

@Composable private fun Panel(title: String, back: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(Modifier.widthIn(max = 540.dp).fillMaxWidth().verticalScroll(rememberScrollState())
            .padding(18.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            PanelHeader(title, back)
            content()
        }
    }
}

@Composable private fun SessionReply(id: String, feed: Feed, receiver: Receiver) {
    if (feed.grant?.session == id && feed.receipt !in setOf("pending","unknown")) {
        TextButton(onClick = {
            if (feed.grant == receiver.state.value.grant) receiver.prepare(id)
        }) { Text("返信") }
    }
}

@Composable internal fun Sessions(feed: Feed, receiver: Receiver, home: () -> Unit) {
    var editing by remember { mutableStateOf<Conversation?>(null) }
    val row = editing
    if (row != null && feed.online && feed.sessions.any { it.id == row.id && it.muteId == row.muteId }) {
        val dismiss = { editing = null }
        androidx.activity.compose.BackHandler(onBack = dismiss)
        var name by remember(row) { mutableStateOf(row.nickname.orEmpty()) }
        Panel("セッション名", dismiss) {
            Text(row.label + " · " + row.id, color = lavender)
            OutlinedTextField(name, { if (validNickname(it)) name = it }, singleLine = true,
                modifier = Modifier.fillMaxWidth().testTag("nickname"),
                label = { Text("表示名") }, placeholder = { Text("例　旅行の計画") })
            Text("この端末用の表示名を PC に保存します。空欄で元に戻せます。返信先は変わりません。",
                color = dim, fontSize = 13.sp, lineHeight = 19.sp)
            Button(enabled = name.trim() != row.nickname, modifier = Modifier.fillMaxWidth(), onClick = {
                receiver.nameSession(row, name)
                dismiss()
            }) { Text("保存") }
        }
        return
    }
    if (row != null) LaunchedEffect(row) { editing = null }
    val supportsMute = feed.sessions.any { it.muteId != null }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(18.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item { PanelHeader("セッション", home) }
        item {
            Text("聴く対象は全端末で共通です。", color = dim, fontSize = 13.sp, lineHeight = 19.sp)
            if (supportsMute) {
                val hint = if (feed.captions) "字幕と受信箱で返事を確認できます。" else "字幕はオフです。"
                Text("ミュートはこの端末の自動再生だけを止めます。" + hint,
                    color = dim, fontSize = 13.sp, lineHeight = 19.sp)
            }
        }
        if (feed.sessions.isEmpty()) item { Text("PC の Shared sessions で会話を共有してください。", color = dim) }
        else item {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                RadioButton(selected = feed.allShared, onClick = { receiver.subscribe(null) },
                    modifier = Modifier.semantics { contentDescription = "共有済みのすべて" })
                Text("共有済みのすべて", Modifier.weight(1f), fontSize = 14.sp)
                if (supportsMute) Text("ミュート", color = dim, fontSize = 13.sp, modifier = Modifier.padding(end = 12.dp))
            }
        }
        items(feed.sessions, key = { it.id }) { session ->
            val title = session.title + " · " + session.id
            val selected = !feed.allShared && session.id == feed.selected
            Surface(color = if (selected) lavender.copy(alpha = .15f) else panel,
                shape = RoundedCornerShape(20.dp)) {
                Column(Modifier.fillMaxWidth().padding(top = 12.dp, bottom = 4.dp, end = 12.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        RadioButton(selected = selected, onClick = { receiver.subscribe(session.id) },
                            modifier = Modifier.semantics { contentDescription = title + " だけ聴く" })
                        Column(Modifier.weight(1f).padding(end = 6.dp)) {
                            Text(session.title, fontWeight = FontWeight.Medium, maxLines = 2,
                                overflow = TextOverflow.Ellipsis)
                            if (!session.nickname.isNullOrBlank()) Text(session.label, color = dim,
                                fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(session.id + " · " + stateLabel(session.kind),
                                color = dim, fontSize = 13.sp, lineHeight = 19.sp)
                        }
                        if (session.muteId != null) Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Switch(
                                checked = session.muted,
                                onCheckedChange = { receiver.muteSession(session, it) },
                                enabled = feed.online,
                                modifier = Modifier.semantics { contentDescription = title + " をミュート" }
                            )
                            if (session.muted) Text("ミュート中", color = lavender, fontSize = 11.sp,
                                lineHeight = 15.sp)
                        }
                    }
                    Row(Modifier.fillMaxWidth().padding(start = 36.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (session.nickname != null && session.muteId != null) TextButton(
                            onClick = { editing = session }) { Text("名前を変更") }
                        Spacer(Modifier.weight(1f))
                        SessionReply(session.id, feed, receiver)
                    }
                }
            }
        }
    }
}

@Composable internal fun Inbox(feed: Feed, receiver: Receiver, home: () -> Unit) {
    val time = remember { SimpleDateFormat("HH:mm", Locale.getDefault()) }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(18.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item { PanelHeader("受信箱", home) }
        item { Text("最近の返事", color = lavender) }
        if (feed.inbox.isEmpty()) item { Text("まだ返事はありません。", color = dim) }
        items(feed.inbox, key = { it.id }) { clip ->
            Surface(color = panel, shape = RoundedCornerShape(18.dp)) {
                Column(Modifier.fillMaxWidth().padding(16.dp)) {
                    Text(feed.label(clip.session) + "  ·  " + time.format(Date(clip.time)),
                        color = lavender, fontSize = 13.sp)
                    Text(clip.title ?: "字幕なし")
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(when {
                            !clip.playable -> "再生不可"
                            clip.played -> "再生済み"
                            else -> "未再生"
                        }, color = dim, fontSize = 13.sp, modifier = Modifier.weight(1f))
                        if (clip.playable) TextButton(onClick = { receiver.replay(clip.id, true); home() }) {
                            Text("再生")
                        }
                        SessionReply(clip.session, feed, receiver)
                    }
                }
            }
        }
        item { Text("履歴は PC 側にあります。期限切れや PC の再起動後は再生できません。",
            color = dim, fontSize = 13.sp) }
    }
}

@Composable internal fun OutputChoice(receiver: Receiver, home: () -> Unit, speaker: () -> Unit) {
    Panel("再生先", home) {
        Text("端末の音声は、接続先を選んだ後に始まります。出力先が変わると再生を停止します。", color = dim)
        Button(onClick = { receiver.arm(true); home() }, modifier = Modifier.fillMaxWidth()) {
            Text("イヤホンで聴く")
        }
        Text("Bluetooth は接続機器を確認してください。スピーカーもイヤホンと同じ種類で認識される場合があります。",
            color = dim, fontSize = 13.sp)
        OutlinedButton(onClick = speaker, modifier = Modifier.fillMaxWidth()) { Text("スピーカーを許可して聴く") }
        HorizontalDivider()
        OutlinedButton(onClick = { receiver.routeToPc(true); home() },
            modifier = Modifier.fillMaxWidth()) { Text("再生を保留") }
        OutlinedButton(onClick = { receiver.routeToPc(false); home() },
            modifier = Modifier.fillMaxWidth()) { Text("PC に戻す") }
    }
}

@Composable internal fun Options(link: LinkState, service: PlaybackService, feed: Feed,
    hasModel: Boolean, home: () -> Unit, forget: () -> Unit) {
    val connection = service.connection
    val receiver = service.receiver
    Panel("設定", home) {
        Text("接続先", color = lavender)
        Text(link.host)
        if (!feed.online) {
            Button(onClick = { connection.reconnect(); home() }) { Text("この端末で再接続") }
        }
        HorizontalDivider()
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("ミュート", Modifier.weight(1f))
            Switch(feed.muted, receiver::mute)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("字幕", Modifier.weight(1f))
            Switch(feed.captions, receiver::captions, enabled = feed.online)
        }
        Text("字幕の設定は PC の共有設定にも反映されます。", color = dim, fontSize = 13.sp)
        HorizontalDivider()
        Text("アバター", color = lavender)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("自発的なしぐさ", Modifier.weight(1f))
            Switch(service.gestures, service::enableGestures)
        }
        Text("作業や待ち時間に合わせて表情が変わります。小窓の移動はエーちゃんをタップして「お散歩」をオンにしたときだけです。",
            color = dim, fontSize = 13.sp, lineHeight = 19.sp)
        if (!hasModel && !link.modelAvailable) Text("PC 側に対応モデルがありません。", color = dim)
        else {
            Text("表示時に PC からモデルを読み込みます。音声のみにすると描画を止めます。",
                color = dim, fontSize = 13.sp)
            OutlinedButton(onClick = {
                if (hasModel) connection.hideModel() else connection.loadModel()
                home()
            }, enabled = !link.fetching) { Text(if (hasModel) "音声のみにする" else "Live2D を表示") }
        }
        HorizontalDivider()
        Text("返信権限", color = lavender)
        Text(feed.grant?.let { it.label + " · " + it.session } ?: "受信のみ")
        Text("音声入力は端末内で認識します。送信を押した文だけが PC の作業セッションに届きます。",
            color = dim, fontSize = 13.sp)
        TextButton(onClick = forget) { Text("この端末から登録を削除", color = MaterialTheme.colorScheme.error) }
    }
}

@Composable internal fun Confirm(title: String, description: String, action: String,
    home: () -> Unit, confirm: () -> Unit) {
    Panel(title, home) {
        Text(description)
        Button(onClick = confirm, modifier = Modifier.fillMaxWidth()) { Text(action) }
        TextButton(onClick = home) { Text("キャンセル") }
    }
}

@Composable internal fun Receipt(receipt: String, receiver: Receiver) {
    Surface(color = panel) {
        Column(Modifier.fillMaxWidth().padding(14.dp)) {
            Text(when (receipt) {
                "accepted" -> "Codex がメッセージを受け付けました"
                "rejected" -> "届きませんでした。宛先と PC 側の状態を確認してください"
                "pending" -> "送信結果を確認中…"
                else -> "送信結果が不明です。再送する前に PC で確認してください"
            })
            Row {
                if (receipt == "pending" || receipt == "unknown") {
                    TextButton(onClick = receiver::checkReceipt) { Text("結果を確認") }
                }
                if (receipt != "pending") TextButton(onClick = receiver::clearReceipt) { Text("閉じる") }
            }
        }
    }
}
