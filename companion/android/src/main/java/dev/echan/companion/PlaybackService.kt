package dev.echan.companion

import android.app.PendingIntent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import android.content.Intent
import android.os.Binder
import android.os.IBinder
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import com.google.common.util.concurrent.Futures
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

internal const val BIND_PLAYER = "dev.echan.companion.LOCAL"

/** Media3 owns the media notification and foreground transition, including pause and stop. */
@OptIn(UnstableApi::class)
class PlaybackService : MediaSessionService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var session: MediaSession
    private lateinit var player: SessionPlayer
    internal lateinit var connection: Connection
        private set
    internal val receiver get() = connection.receiver
    internal val floating = FloatingAvatar(this, scope)
    internal var gestures by mutableStateOf(true)
        private set

    internal fun enableGestures(enabled: Boolean) {
        gestures = enabled
        getSharedPreferences("floating_display", MODE_PRIVATE).edit { putBoolean("gestures", enabled) }
    }
    internal lateinit var output: PcmOutput
        private set

    inner class Local : Binder() { val owner get() = this@PlaybackService }

    override fun onCreate() {
        super.onCreate()
        gestures = getSharedPreferences("floating_display", MODE_PRIVATE).getBoolean("gestures", true)
        output = PcmOutput(this, { receiver.interrupted() },
            { s, head -> receiver.heard(s, head) }, { receiver.completed(it) }, floating::canRecordSample)
        connection = Connection(scope, SessionStore(this), output)
        player = SessionPlayer(receiver)
        val builder = MediaSession.Builder(this, player)
        packageManager.getLaunchIntentForPackage(packageName)?.let {
            builder.setSessionActivity(PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE))
        }
        session = builder.build()
        addSession(session)
        scope.launch {
            receiver.state.map { Triple(it.listening, it.playing != null, it.paused) }.distinctUntilChanged()
                .collect { player.refresh() }
        }
        connection.restore()
    }

    override fun onBind(intent: Intent?): IBinder? =
        if (intent?.action == BIND_PLAYER) Local() else super.onBind(intent)

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? =
        session.takeIf { controllerInfo.isTrusted || controllerInfo.uid == applicationInfo.uid }

    override fun onTaskRemoved(rootIntent: Intent?) {
        floating.close()
        connection.close()
        stopSelf()
    }

    override fun onDestroy() {
        floating.close()
        connection.close()
        scope.cancel()
        session.release()
        player.release()
        output.close()
        super.onDestroy()
    }
}

/** Generic metadata only. Session labels, captions and reply controls stay off the lock screen. */
@OptIn(UnstableApi::class)
private class SessionPlayer(private val receiver: Receiver) : SimpleBasePlayer(Looper.getMainLooper()) {
    private val item = MediaItemData.Builder("companion")
        .setMediaItem(MediaItem.Builder().setMediaId("voice").build())
        .setMediaMetadata(MediaMetadata.Builder().setTitle("E-chan").build())
        .build()

    fun refresh() = invalidateState()

    override fun getState(): State {
        val feed = receiver.state.value
        // A user-started, live voice subscription stays available between
        // utterances. Audio focus is only requested for actual speech.
        val active = feed.listening || feed.playing != null
        val commands = Player.Commands.Builder()
            .addAll(Player.COMMAND_GET_CURRENT_MEDIA_ITEM, Player.COMMAND_GET_TIMELINE,
                Player.COMMAND_RELEASE)
        if (active) commands.addAll(Player.COMMAND_PLAY_PAUSE, Player.COMMAND_STOP)
        return State.Builder().setAvailableCommands(commands.build())
            .setPlaylist(if (active) listOf(item) else emptyList())
            .setPlayWhenReady(active && !feed.paused, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
            .setPlaybackState(when {
                feed.playing != null -> Player.STATE_READY
                feed.listening -> Player.STATE_BUFFERING
                else -> Player.STATE_IDLE
            }).build()
    }

    override fun handleSetPlayWhenReady(playWhenReady: Boolean) =
        Futures.immediateVoidFuture().also {
            if (!playWhenReady && receiver.state.value.playing == null) endSubscription()
            else receiver.pause(!playWhenReady)
        }

    private fun endSubscription() {
        if (receiver.state.value.listening) receiver.routeToPc(hold = true)
        else receiver.stop()
    }

    override fun handleStop() = Futures.immediateVoidFuture().also { endSubscription() }

    override fun handleRelease() = Futures.immediateVoidFuture()
}
