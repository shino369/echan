package dev.echan.companion

import android.content.Intent
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Looper
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.AudioDeviceInfoBuilder
import org.robolectric.shadows.ShadowAudioTrack
import androidx.media3.common.Player
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PlaybackTest {
    @Test fun theFirstBufferIsSilentAndNeverForcesAnEnumeratedHeadset() {
        val context = RuntimeEnvironment.getApplication()
        val manager = shadowOf(context.getSystemService(AudioManager::class.java))
        val bluetooth = AudioDeviceInfoBuilder.newBuilder().setType(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP).build()
        val wired = AudioDeviceInfoBuilder.newBuilder().setType(AudioDeviceInfo.TYPE_WIRED_HEADPHONES).build()
        val speaker = AudioDeviceInfoBuilder.newBuilder().setType(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER).build()
        manager.setOutputDevices(listOf(bluetooth, wired))
        ShadowAudioTrack.setRoutedDevice(speaker)
        val packets = mutableListOf<ByteArray>()
        val listener = ShadowAudioTrack.OnAudioDataWrittenListener { track, bytes, _ ->
            assertNull(track.preferredDevice)
            packets.add(bytes)
        }
        var lost = 0
        val output = PcmOutput(context, { lost++ }, { _, _ -> }, { fail() })
        ShadowAudioTrack.addAudioDataListener(listener)
        try {
            assertTrue(output.arm(true))
            assertTrue(output.start(Stream(1, 1, 24000, "s1", null)))
            assertTrue(output.offer(ByteArray(4096) { 7 }))
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(1, lost)
            assertEquals(1, packets.size)
            assertTrue(packets.single().all { it.toInt() == 0 })
        } finally {
            ShadowAudioTrack.removeAudioDataListener(listener)
            output.close()
        }
    }

    @Test fun activeLiveSubscriptionKeepsTheMediaItemBetweenUtterancesAndCanBeStopped() {
        val controller = Robolectric.buildService(PlaybackService::class.java).create()
        val service = controller.get()
        try {
            val receiver = service.receiver
            val player = service.sessions.single().player
            receiver.state.value = Feed(online = true, route = "phone", armed = true, playing = "s1")
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(Player.STATE_READY, player.playbackState)
            receiver.state.value = receiver.state.value.copy(playing = null)
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(Player.STATE_BUFFERING, player.playbackState)
            assertEquals(1, player.mediaItemCount)
            assertTrue(player.playWhenReady)
            assertTrue(player.isCommandAvailable(Player.COMMAND_STOP))
            player.pause()
            shadowOf(Looper.getMainLooper()).idle()
            assertFalse(receiver.state.value.armed)
            assertEquals(Player.STATE_IDLE, player.playbackState)
            assertEquals(0, player.mediaItemCount)

            receiver.state.value = Feed(online = true, route = "phone", armed = true)
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(Player.STATE_BUFFERING, player.playbackState)
            assertTrue(player.isCommandAvailable(Player.COMMAND_STOP))
            player.stop()
            shadowOf(Looper.getMainLooper()).idle()
            assertFalse(receiver.state.value.armed)
            assertEquals(Player.STATE_IDLE, player.playbackState)
            assertEquals(0, player.mediaItemCount)
        } finally {
            controller.destroy()
        }
    }

    @Test fun bindingUsesOnePlayerAndKeepsTheOriginalSessionPrivate() {
        val controller = Robolectric.buildService(PlaybackService::class.java).create()
        val service = controller.get()
        try {
            val intent = Intent(service, PlaybackService::class.java).setAction(BIND_PLAYER)
            val binder = service.onBind(intent) as PlaybackService.Local
            assertSame(service, binder.owner)
            assertSame(binder.owner.receiver, (service.onBind(intent) as PlaybackService.Local).owner.receiver)
            assertFalse(service.receiver.state.value.armed)
            val player = service.sessions.single().player
            assertEquals(Player.STATE_IDLE, player.playbackState)
            assertFalse(player.isPlaying)
            assertTrue(player.mediaMetadata.title?.toString().orEmpty() in listOf("", "E-chan"))
            assertFalse(player.isCommandAvailable(Player.COMMAND_SET_MEDIA_ITEM))
        } finally {
            controller.destroy()
        }
    }
}
