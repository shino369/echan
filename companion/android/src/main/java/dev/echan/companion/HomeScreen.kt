package dev.echan.companion

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal fun stateLabel(kind: String?) = when (kind) {
    "stop" -> "返答あり"
    "approval" -> "許可の確認が発生"
    "pre_tool", "post_tool" -> "作業中"
    "post_tool_error" -> "直近のツールでエラー"
    "progress" -> "進捗"
    else -> "待機中"
}

@Composable private fun Backdrop() {
    Canvas(Modifier.fillMaxSize()) {
        val radius = size.minDimension * .41f
        drawCircle(lavender.copy(.12f), radius, center, style = Stroke(1.3f))
        drawCircle(lavender.copy(.07f), radius * 1.26f, center, style = Stroke(1.3f))
        for (i in 0 until 42) {
            val point = Offset(size.width * ((i * 73 + 7) % 103) / 103f, size.height * ((i * 31 + 9) % 89) / 89f)
            drawCircle(Color.White.copy(.13f + (i % 4) * .055f), (if (i%5 == 0) 1.25f else .7f) * density, point)
        }
    }
}

@Composable private fun Portrait(
    modifier: Modifier, feed: Feed, link: LinkState,
    stage: @Composable BoxScope.() -> Unit
) {
    val shape = RoundedCornerShape(30.dp)
    Box(modifier.clip(shape)
        .background(Brush.verticalGradient(listOf(Color(0xff312b50), Color(0xff423962), panel)))
        .border(1.dp, lavender.copy(.16f), shape), contentAlignment = Alignment.Center) {
        Backdrop()
        stage()
        Row(Modifier.align(Alignment.TopStart).padding(12.dp).background(ink.copy(.8f), CircleShape)
            .padding(horizontal = 12.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Box(Modifier.size(7.dp).background(if (feed.online) mint else lavender, CircleShape))
            Text(when (link.phase) {
                Phase.ONLINE -> "接続中"
                Phase.RETRY -> "再接続中"
                Phase.REPLACED -> "別の接続を使用中"
                else -> "接続準備中"
            }, fontSize = 12.sp, lineHeight = 16.sp)
        }
    }
}

@Composable internal fun HomeScreen(
    feed: Feed, link: LinkState, options: () -> Unit, inbox: () -> Unit, output: () -> Unit,
    pause: () -> Unit, stop: () -> Unit, replay: () -> Unit, reply: (String) -> Unit,
    outing: @Composable () -> Unit = {},
    stage: @Composable BoxScope.() -> Unit
) {
    val unread = feed.inbox.count { it.playable && !it.played }
    val who = feed.displayedSession
    val current = feed.sessions.firstOrNull { it.id == who }
    val live = feed.playing != null
    val route = when {
        !feed.online -> "未接続"
        feed.muted -> "ミュート"
        feed.armed && feed.phone -> if (feed.privateOnly) "イヤホン" else "この端末"
        feed.route == "pc" -> "PC"
        feed.route == "hold" -> "保留中"
        else -> "端末の音声はオフ"
    }

    @Composable fun Controls() {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(current?.label ?: if (feed.online) "E-chan" else "未接続",
                    fontWeight = FontWeight.SemiBold, color = lavender, maxLines = 1,
                    overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                Text(when {
                    !feed.online -> "状態不明"
                    feed.paused -> "一時停止"
                    live -> "読み上げ中"
                    current?.muted == true -> "自動再生をミュート中"
                    else -> stateLabel(current?.kind)
                }, color = dim, fontSize = 12.sp)
            }
            Row(Modifier.fillMaxWidth().heightIn(min = 66.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                val text = feed.caption?.text ?: when {
                    link.phase == Phase.REPLACED -> "設定からこの端末で再接続できます。"
                    !feed.online -> "PC と Tailscale の接続を確認しています。"
                    feed.sessions.isEmpty() -> "PC で共有したセッションの返事を待っています。"
                    !feed.captions -> "字幕はオフです。"
                    else -> "次の返事を待っています。"
                }
                key(text) {
                    Text(text, fontSize = 18.sp, lineHeight = 27.sp, modifier = Modifier.weight(1f)
                        .heightIn(max = 120.dp).verticalScroll(rememberScrollState()))
                }
                if (who != null && feed.grant?.session == who) {
                    Button(onClick = { reply(who) }, enabled = feed.receipt !in setOf("pending","unknown"),
                        contentPadding = PaddingValues(horizontal = 18.dp)) { Text("返信") }
                }
            }
            if (feed.grant == null && feed.online) {
                Text("受信のみ  ·  返信は PC 側で許可できます", color = dim, fontSize = 12.sp)
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (live) {
                    FilledTonalButton(onClick = pause, modifier = Modifier.weight(1f)) {
                        Text(if (feed.paused) "再開" else "一時停止")
                    }
                    FilledTonalButton(onClick = stop, modifier = Modifier.weight(1f)) { Text("停止") }
                }
                FilledTonalButton(onClick = replay,
                    enabled = feed.repeatId != null && feed.online,
                    modifier = Modifier.weight(1f), contentPadding = PaddingValues(6.dp)) { Text("もう一度") }
            }
            outing()
            Surface(onClick = output, enabled = feed.online, shape = RoundedCornerShape(20.dp),
                color = if (feed.armed) panel else lavender, contentColor = if (feed.armed) lavender else ink) {
                Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 18.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Text(route, modifier = Modifier.weight(1f), fontSize = 14.sp, maxLines = 1,
                        overflow = TextOverflow.Ellipsis)
                    Text(if (feed.armed) "再生先を変更  ›" else "この端末で聴く  ›", fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }

    Column(Modifier.fillMaxSize().padding(horizontal = 18.dp).padding(bottom = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 54.dp), verticalAlignment = Alignment.CenterVertically) {
            Brand()
            Spacer(Modifier.weight(1f))
            TextButton(onClick = inbox) { Text(if (unread > 0) "受信箱  $unread" else "受信箱") }
            TextButton(onClick = options) { Text("設定") }
        }
        BoxWithConstraints(Modifier.fillMaxWidth().weight(1f)) {
            if (maxWidth > maxHeight && maxWidth >= 480.dp) {
                Row(horizontalArrangement = Arrangement.spacedBy(18.dp)) {
                    Portrait(Modifier.fillMaxHeight().weight(1f), feed, link, stage)
                    Box(Modifier.weight(1.2f).fillMaxHeight(), contentAlignment = Alignment.Center) { Controls() }
                }
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    Portrait(Modifier.fillMaxWidth().weight(1f), feed, link, stage)
                    Box(Modifier.heightIn(max = this@BoxWithConstraints.maxHeight * .66f)) { Controls() }
                }
            }
        }
    }
}
