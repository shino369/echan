package dev.echan.companion

import android.provider.Settings
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.runtime.collectAsState
import org.json.JSONArray
import org.json.JSONObject
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.assertTextContains
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import org.junit.After
import org.robolectric.Robolectric
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowSettings
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "ja-rJP-w411dp-h891dp-420dpi")
class ScreenTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller by lazy { Robolectric.buildActivity(ComponentActivity::class.java).setup() }
    @After fun tearDown() { controller.pause().stop().destroy() }

    @Test fun muteSwitchLeavesBothTheSubscriptionAndReplyTargetAlone() {
        val sent = mutableListOf<JSONObject>()
        val receiver = Receiver(ReceiverTest.FakeAudio()) { sent.add(it) }
        val s = JSONObject().put("sessionId", "s1").put("label", "語音 · agy").put("muteId", "a".repeat(32))
        val snapshot = message("snapshot", "route" to "phone", "routeGen" to 1, "captions" to true,
            "selectionMode" to "all-shared", "sessions" to JSONArray().put(s))
        receiver.receive(snapshot)
        controller.get().setContent {
            CompanionTheme { Sessions(receiver.state.collectAsState().value, receiver) {} }
        }
        val toggle = rule.onNodeWithContentDescription("語音 · agy · s1 をミュート")
        toggle.assertIsDisplayed().assertIsOff().performClick()
        rule.runOnIdle {
            assertEquals("session.mute", sent.single().text("type"))
            assertEquals("s1", sent.single().text("sessionId"))
            assertEquals(true, sent.single().getBoolean("muted"))
            receiver.receive(message("session.muted", "sessionId" to "s1", "muteId" to "a".repeat(32),
                "muted" to true))
        }
        rule.onNodeWithText("ミュート中").assertIsDisplayed()
        toggle.assertIsOn().performClick()
        rule.runOnIdle {
            assertEquals(false, sent.last().getBoolean("muted"))
            assertEquals(true, receiver.state.value.allShared)
            s.put("label", "とても長いプロジェクト名".repeat(6))
            s.put("kind", "approval")
            receiver.receive(snapshot.put("captions", false))
        }
        rule.onNodeWithText("字幕はオフです。", substring = true).assertIsDisplayed()
        rule.onNodeWithText("s1 · ", substring = true).assertIsDisplayed()
    }

    @Test fun separatesRecentRepliesFromListeningAndOnlyRenamesTheChosenSession() {
        val sent = mutableListOf<JSONObject>()
        val r = Receiver(ReceiverTest.FakeAudio()) { sent.add(it) }
        val binding = "c".repeat(32)
        val row = JSONObject().put("sessionId", "s7").put("muteId", binding)
            .put("label", "work · codex").put("nickname", "").put("kind", "stop")
        r.receive(message("snapshot", "route" to "phone", "routeGen" to 1,
            "selectionMode" to "all-shared", "sessions" to JSONArray().put(row)))
        val page = androidx.compose.runtime.mutableStateOf(false)
        controller.get().setContent {
            CompanionTheme {
                val feed = r.state.collectAsState().value
                if (page.value) Sessions(feed, r) { page.value = false }
                else Inbox(feed, r) { page.value = true }
            }
        }
        rule.onNodeWithText("まだ返事はありません。").assertIsDisplayed()
        rule.onNodeWithText("共有済みのすべて").assertDoesNotExist()
        rule.onNodeWithText("‹  戻る").performClick()
        rule.onNodeWithText("共有済みのすべて").assertIsDisplayed()
        rule.onNodeWithText("名前を変更").performClick()
        rule.onNodeWithTag("nickname").performTextInput("旅行")
        rule.onNodeWithText("保存").performClick()
        rule.runOnIdle {
            assertEquals("session.name", sent.single().text("type"))
            assertEquals("s7", sent.single().text("sessionId"))
            assertEquals("旅行", sent.single().text("name"))
            r.receive(message("session.named", "sessionId" to "s7", "muteId" to binding, "name" to "旅行"))
        }
        rule.onNodeWithText("旅行").assertIsDisplayed()
    }

    @Test fun homeNamesTheAuthorizedDestinationWhenSomeoneElseSpeaks() {
        val grant = Grant("s1", "a".repeat(32), "Work · codex")
        val feed = Feed(online = true, allShared = true, grant = grant, playing = "s2",
            caption = Caption("s2", "進捗です"), sessions = listOf(
                Conversation("s1", grant.label, "stop", nickname = "旅行"),
                Conversation("s2", "build · agy", "post_tool", nickname = "ビルド")))
        var id: String? = null
        controller.get().setContent {
            CompanionTheme { HomeScreen(feed, LinkState(Phase.ONLINE), {}, {}, {}, {}, {}, {}, { id = it }) {} }
        }
        rule.onNodeWithText("ビルド").assertIsDisplayed()
        rule.onNodeWithText("2 件を聴く").assertIsDisplayed()
        rule.onNodeWithText("旅行に返信").performClick()
        rule.runOnIdle { assertEquals("s1", id) }
    }

    @Test fun homeKeepsTheReplyActionOnTheCaptionOwner() {
        val grant = Grant("s7", "a".repeat(32), "Codex · A")
        val feed = Feed(online = true, route = "phone", selected = "s7", captions = true,
            caption = Caption("s7", "テストが終わったよ。"), grant = grant,
            sessions = listOf(Conversation("s8", "ほかの作業", "pre_tool"),
                Conversation("s7", "Codex · A", "stop")))
        var id: String? = null
        controller.get().setContent {
            CompanionTheme {
                HomeScreen(feed, LinkState(Phase.ONLINE), {}, {}, {}, {}, {}, {}, { id = it }) {}
            }
        }
        rule.onNodeWithText("テストが終わったよ。").assertIsDisplayed()
        rule.onNodeWithText("返信").performClick()
        rule.runOnIdle { assertEquals("s7", id) }
    }

    @Test fun outingRequestsPermissionBeforeAnyAudioAndNeverConfirmsASpeaker() {
        val owner = Robolectric.buildService(PlaybackService::class.java).create()
        val service = owner.get()
        ShadowSettings.setCanDrawOverlays(false)
        try {
            service.receiver.state.value = Feed(online = true, route = "pc", sessions =
                listOf(Conversation("s1", "Work", "stop")), selected = "s1")
            service.connection.model.value = ModelData("{}".toByteArray(), byteArrayOf(1))
            controller.get().setContent { CompanionTheme { Connected(service, LinkState(Phase.ONLINE)) } }
            rule.onNodeWithText("一緒に出かける").assertIsDisplayed().performClick()
            rule.onNodeWithText("設定を開く").assertIsDisplayed()
            rule.onNodeWithText("今はしない").performClick()
            rule.runOnIdle {
                assertEquals(false, service.receiver.state.value.armed)
                assertEquals(false, service.floating.active.value)
            }
            rule.onNodeWithText("一緒に出かける").assertIsDisplayed()
        } finally {
            owner.destroy()
        }
    }

    @Test fun floatingNeedsAPermissionAndANewTapThenReturnsToTheSameSpeech() {
        val owner = Robolectric.buildService(PlaybackService::class.java).create()
        val service = owner.get()
        val activity = controller.get()
        val app = shadowOf(activity.application)
        ShadowSettings.setCanDrawOverlays(false)
        try {
            service.receiver.state.value = Feed(online = true, route = "phone", armed = true,
                playing = "s7", caption = Caption("s7", "続きも聞こえるよ"))
            service.connection.model.value = ModelData("{}".toByteArray(), byteArrayOf(1))
            activity.setContent { CompanionTheme { Connected(service, LinkState(Phase.ONLINE)) } }
            rule.onNodeWithText("浮かべる").assertIsDisplayed().performClick()
            rule.onNodeWithText("設定を開く").assertIsDisplayed()
            rule.onNodeWithText("今はしない").performClick()
            rule.onNodeWithText("続きも聞こえるよ").assertIsDisplayed()
            assertEquals(null, app.nextStartedActivity)
            assertEquals(false, service.floating.active.value)

            rule.onNodeWithText("浮かべる").performClick()
            rule.onNodeWithText("設定を開く").performClick()
            assertEquals(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, app.nextStartedActivity.action)
            rule.runOnIdle { controller.pause().resume() }
            rule.onNodeWithText("設定を開く").assertIsDisplayed()
            assertEquals(false, service.floating.active.value)
            rule.runOnIdle {
                controller.pause()
                ShadowSettings.setCanDrawOverlays(true)
                controller.resume()
            }
            rule.onNodeWithText("小窓を表示").assertIsDisplayed()
            assertEquals(false, service.floating.active.value)
            rule.onNodeWithText("小窓を表示").performClick()
            rule.onNodeWithText("ここに戻す").assertIsDisplayed()
            assertEquals(true, service.floating.active.value)
            rule.onNodeWithText("ここに戻す").performClick()
            rule.onNodeWithText("浮かべる").assertIsDisplayed()
            assertEquals(false, service.floating.active.value)
            rule.onNodeWithText("浮かべる").performClick()
            rule.onNodeWithText("小窓で表示中").assertIsDisplayed()
            rule.onNodeWithText("ピンチでサイズ変更", substring = true).assertIsDisplayed()
            rule.onNodeWithText("吹き出し", substring = true).assertIsDisplayed()
            assertEquals("s7", service.receiver.state.value.playing)
        } finally {
            activity.setContent {}
            owner.destroy()
            ShadowSettings.setCanDrawOverlays(false)
        }
    }

    @Test fun recordingConfirmationDoesNotStartTheSystemRecorderOrApplyToNormalFloating() {
        val app = shadowOf(controller.get().application)
        ShadowSettings.setCanDrawOverlays(true)
        var recordings = 0
        try {
            controller.get().setContent {
                CompanionTheme {
                    androidx.compose.foundation.layout.Box {
                        FloatingControl(false, {}, {}, recordDemo = { recordings++ })
                    }
                }
            }
            rule.onNodeWithText("録画用に浮かべる").performClick()
            rule.onNodeWithText("声と吹き出しを許可").assertIsDisplayed()
            rule.onNodeWithText("今はしない").performClick()
            rule.runOnIdle { assertEquals(0, recordings) }
            rule.onNodeWithText("録画用に浮かべる").performClick()
            rule.onNodeWithText("声と吹き出しを許可").performClick()
            rule.runOnIdle {
                assertEquals(1, recordings)
                assertEquals(null, app.nextStartedActivity)
            }
        } finally {
            ShadowSettings.setCanDrawOverlays(false)
        }
    }

    @Test fun firstOverlayGrantContinuesToRecordingConfirmationNeverNormalFloating() {
        var normal = 0
        var recordings = 0
        ShadowSettings.setCanDrawOverlays(false)
        try {
            controller.get().setContent {
                CompanionTheme {
                    androidx.compose.foundation.layout.Box {
                        FloatingControl(false, { normal++ }, {}, recordDemo = { recordings++ })
                    }
                }
            }
            rule.onNodeWithText("通常（録画不可）").assertIsDisplayed()
            rule.onNodeWithText("録画用に浮かべる").performClick()
            rule.onNodeWithText("設定を開く").performClick()
            rule.runOnIdle {
                controller.pause()
                ShadowSettings.setCanDrawOverlays(true)
                controller.resume()
            }
            rule.onNodeWithText("録画設定に進む").performClick()
            rule.onNodeWithText("声と吹き出しを許可").assertIsDisplayed()
            rule.runOnIdle { assertEquals(0, recordings) }
            rule.onNodeWithText("声と吹き出しを許可").performClick()
            rule.runOnIdle {
                assertEquals(1, recordings)
                assertEquals(0, normal)
            }
        } finally {
            ShadowSettings.setCanDrawOverlays(false)
        }
    }

    @Test fun draftIsRestoredWhenComposeRecreatesTheEditor() {
        val form = Form(Grant("s7", "a".repeat(32), "Codex · A"), "start")
        val generation = mutableIntStateOf(0)
        controller.get().setContent {
            CompanionTheme {
                key(generation.intValue) { ReplyDialog(form, {}, {}, {}, {}) }
            }
        }
        rule.onNodeWithTag("draft").performTextInput("回転しても残す")
        rule.runOnIdle { generation.intValue++ }
        rule.onNodeWithTag("draft").assertTextContains("回転しても残す")
    }

    @Test fun desktopQueueExplainsLateDeliveryBeforeExplicitConfirmation() {
        val grant = Grant("s7", "a".repeat(32), "Codex Desktop · A", queued = true)
        val sent = mutableListOf<String>()
        controller.get().setContent {
            CompanionTheme {
                ReplyDialog(Form(grant, "queue"), {}, {}, { sent.add(it) }, {})
            }
        }
        rule.onNodeWithText("Codex Desktop · A · s7").assertIsDisplayed()
        rule.onNodeWithText("後から届く", substring = true).assertIsDisplayed()
        rule.onNodeWithText("15秒", substring = true).assertIsDisplayed()
        val send = rule.onNodeWithText("順番待ちで送信")
        send.assertIsNotEnabled()
        rule.onNodeWithTag("draft").performTextInput("続けて")
        send.assertIsEnabled()
        rule.runOnIdle { assertEquals(0, sent.size) }
        send.performClick()
        rule.runOnIdle { assertEquals(listOf("続けて"), sent) }
    }

    @Test fun pinnedReplyRequiresExplicitSendAndExplainsSteering() {
        val grant = Grant("s7", "a".repeat(32), "Codex · A")
        val sent = mutableListOf<String>()
        controller.get().setContent {
            CompanionTheme {
                ReplyDialog(Form(grant, "steer"), {}, {}, { sent.add(it) }, {})
            }
        }
        rule.onNodeWithText("Codex · A · s7").assertIsDisplayed()
        val send = rule.onNodeWithText("実行中の指示に追加")
        send.assertIsNotEnabled()
        rule.onNodeWithTag("draft").performTextInput("続けて")
        send.assertIsEnabled()
        assertEquals(0, sent.size)
        send.performClick()
        rule.runOnIdle { assertEquals(listOf("続けて"), sent) }
    }

    @Test fun nativePairingSendsTheCodeOnlyAfterATap() {
        var submitted: Pairing? = null
        controller.get().setContent {
            CompanionTheme { PairScreen(LinkState(), { submitted = it }, {}) }
        }
        rule.onNodeWithText("PC と接続").assertIsDisplayed()
        val code = "ab".repeat(16)
        rule.onNodeWithText("接続先 URL").performTextInput("https://test.sample.ts.net:8444/#pair=$code")
        assertEquals(null, submitted)
        rule.onNodeWithText("確認番号を取得").performClick()
        rule.runOnIdle { assertEquals(code, submitted?.code) }
    }
}
