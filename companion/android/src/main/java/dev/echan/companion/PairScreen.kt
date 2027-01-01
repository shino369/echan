package dev.echan.companion

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal enum class Phase { LOADING, SETUP, CLAIMING, CONFIRM, CONNECTING, ONLINE, RETRY, REPLACED }

internal data class LinkState(
    val phase: Phase = Phase.SETUP,
    val host: String = "",
    val confirm: String? = null,
    val message: String? = null,
    val modelAvailable: Boolean = false,
    val fetching: Boolean = false
)

internal val ink = Color(0xff11101d)
internal val lavender = Color(0xffcbb8ff)
internal val dim = Color(0xffbeb9d1)
internal val panel = Color(0xff252239)
internal val mint = Color(0xff8de4ce)

@Composable internal fun CompanionTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = darkColorScheme(
        primary = lavender, onPrimary = Color(0xff2b154f),
        secondary = mint, background = ink, surface = ink, surfaceContainerHigh = panel,
        surfaceVariant = panel, onSurface = Color(0xfff8f6ff),
        onSurfaceVariant = dim, outline = Color(0xff706982)
    )) {
        Surface(modifier = Modifier.fillMaxSize(), color = ink) {
            Box(Modifier.fillMaxSize().background(Brush.verticalGradient(listOf(Color(0xff211d36), ink)))
                .safeDrawingPadding().imePadding()) { content() }
        }
    }
}

@Composable internal fun Star(modifier: Modifier) {
    Canvas(modifier) {
        val radius = size.minDimension * .34f
        val x = center.x
        val y = center.y
        val shape = Path().apply {
            moveTo(x, y - radius)
            quadraticTo(x + radius * .13f, y - radius * .13f, x + radius, y)
            quadraticTo(x + radius * .13f, y + radius * .13f, x, y + radius)
            quadraticTo(x - radius * .13f, y + radius * .13f, x - radius, y)
            quadraticTo(x - radius * .13f, y - radius * .13f, x, y - radius)
        }
        rotate(-27f) {
            drawOval(lavender.copy(.55f), Offset(0f, y * .53f), size.copy(height = y * .94f),
                style = Stroke(radius * .055f))
            drawCircle(mint, radius * .13f, Offset(x * 1.89f, y * .78f))
        }
        drawPath(shape, Brush.verticalGradient(listOf(Color.White, lavender)))
    }
}

@Composable internal fun Brand() {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Star(Modifier.size(34.dp))
        Spacer(Modifier.width(7.dp))
        Text("E-chan", fontSize = 22.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-.6).sp)
    }
}

@Composable internal fun PairScreen(link: LinkState, onPair: (Pairing) -> Unit, cancel: () -> Unit) {
    var address by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
        contentAlignment = Alignment.Center) {
        Column(Modifier.widthIn(max = 440.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Brand()
            Spacer(Modifier.height(12.dp))
            Text(if (link.confirm != null) "確認番号の照合" else "PC と接続",
                fontSize = 30.sp, lineHeight = 39.sp, fontWeight = FontWeight.SemiBold)
            if (link.phase == Phase.SETUP) {
                Text("PC と同じ Tailscale に接続し、Companion のペアリング用 URL を入力してください。",
                    color = dim, lineHeight = 24.sp)
                OutlinedTextField(address, {
                    address = it.take(512)
                    error = null
                }, label = { Text("接続先 URL") }, placeholder = { Text("https://…ts.net:8444/") },
                    singleLine = true, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(16.dp),
                    visualTransformation = if (address.contains('#')) PasswordVisualTransformation()
                        else VisualTransformation.None,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false))
                if ('#' !in address) {
                    OutlinedTextField(code, { code = it.take(64); error = null },
                        label = { Text("ペアリングコード") }, modifier = Modifier.fillMaxWidth(),
                        singleLine = true, shape = RoundedCornerShape(16.dp),
                        visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false))
                }
                (error ?: link.message)?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                Button(onClick = {
                    val pair = runCatching { Pairing.parse(address, if ('#' in address) "" else code) }.getOrNull()
                    if (pair == null) {
                        error = "接続先と32桁のコードを確認してください"
                    } else {
                        address = ""
                        code = ""
                        error = null
                        onPair(pair)
                    }
                }, modifier = Modifier.fillMaxWidth().heightIn(min = 54.dp)) {
                    Text("確認番号を取得", fontSize = 16.sp)
                }
                Text("音声は初期設定でオフです。返信は PC で許可できます。",
                    color = dim, fontSize = 13.sp, lineHeight = 20.sp)
            } else if (link.phase == Phase.LOADING) {
                LinearProgressIndicator(Modifier.fillMaxWidth())
            } else {
                Text(link.host, color = dim)
                link.confirm?.let {
                    Surface(color = panel, shape = RoundedCornerShape(22.dp)) {
                        Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                            Text(it, fontSize = 36.sp, fontWeight = FontWeight.Bold, color = lavender, letterSpacing = 3.sp)
                        }
                    }
                    Text("PC に同じ番号が表示されていることを確かめてから、PC で許可してください。")
                } ?: Text("PC に接続中…")
                LinearProgressIndicator(Modifier.fillMaxWidth())
                TextButton(onClick = cancel) { Text("キャンセル") }
            }
        }
    }
}
