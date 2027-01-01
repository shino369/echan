package dev.echan.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRouting
import android.media.AudioTrack
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.content.ContextCompat

private val privateTypes = setOf(
    AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET,
    AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
    AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_HEARING_AID
)

/**
 * AudioTrack is the sole PCM sink. Start with silence and inspect the actual
 * output before queuing speech. The hardware buffer is much shorter than the
 * network buffer to limit exposure if the OS switches routes mid-utterance.
 */
internal class PcmOutput(
    private val context: Context,
    private val lost: () -> Unit,
    private val heard: (Stream, Long) -> Unit,
    private val completed: (Stream) -> Unit,
    private val canRecordSample: (Stream) -> Boolean = { false }
) : AudioPort {
    private val manager = context.getSystemService(AudioManager::class.java)
    private val handler = Handler(Looper.getMainLooper())
    private val gate = OutputGate()
    internal fun attributesFor(stream: Stream): AudioAttributes {
        val policy = if (stream.item == null && canRecordSample(stream)) AudioAttributes.ALLOW_CAPTURE_BY_ALL
            else AudioAttributes.ALLOW_CAPTURE_BY_NONE
        return AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .setAllowedCapturePolicy(policy).build()
    }
    private var focus: AudioFocusRequest? = null
    private var track: AudioTrack? = null
    private var stream: Stream? = null
    private var queue: PcmQueue? = null
    private var preferred: AudioDeviceInfo? = null
    private var confirmed = false
    private var paused = false
    private var muted = false
    private var lead = 0
    private var lastProgress = 0L

    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (gate.armed && intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) lost()
        }
    }

    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) {
            if (gate.armed && removed.any { it.id == preferred?.id }) lost()
        }
    }

    private val routeChanged = AudioRouting.OnRoutingChangedListener { source ->
        if (source === track && confirmed && !safe(source.routedDevice)) lost()
    }

    init {
        manager.registerAudioDeviceCallback(devices, handler)
        ContextCompat.registerReceiver(context, noisy, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
            ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    override fun arm(headphones: Boolean): Boolean {
        disarm()
        if (headphones && manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
                .none { it.type in privateTypes }) return false
        gate.arm(headphones)
        return true
    }

    private fun safe(device: AudioDeviceInfo?) =
        gate.safe(device?.id, device != null && device.type in privateTypes)

    override fun start(stream: Stream): Boolean {
        stop()
        if (!gate.armed) return false
        return runCatching {
            val rate = stream.rate
            val attributes = attributesFor(stream)
            val format = AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setSampleRate(rate).build()
            val min = AudioTrack.getMinBufferSize(rate, format.channelMask, format.encoding)
            check(min > 0)
            val sink = AudioTrack.Builder().setAudioAttributes(attributes).setAudioFormat(format)
                .setBufferSizeInBytes(maxOf(min, rate / 5)).setTransferMode(AudioTrack.MODE_STREAM).build()
            track = sink
            check(sink.state == AudioTrack.STATE_INITIALIZED)
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attributes)
                .setOnAudioFocusChangeListener({ change ->
                    if (track === sink && change < 0) lost()
                }, handler).build()
            check(manager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
            focus = request
            // Keep the OS-selected route. Pin its ID only after the silent probe.
            sink.addOnRoutingChangedListener(routeChanged, handler)
            this.stream = stream
            queue = stream.newQueue()
            sink.setVolume(0f)
            val silence = ByteArray(sink.bufferSizeInFrames * 2)
            val n = sink.write(silence, 0, silence.size, AudioTrack.WRITE_NON_BLOCKING)
            check(n > 0 && n % 2 == 0)
            lead = n / 2
            sink.setStartThresholdInFrames(minOf(lead, rate / 50))
            lastProgress = SystemClock.elapsedRealtime()
            sink.play()
            handler.post(tick)
        }.onFailure { disarm() }.isSuccess
    }

    override fun offer(bytes: ByteArray) = queue?.offer(bytes) == true

    private val tick = object : Runnable {
        override fun run() {
            val source = stream ?: return
            val sink = track ?: return
            val pcm = queue ?: return
            if (paused) return
            val now = SystemClock.elapsedRealtime()
            val output = sink.routedDevice
            if (!confirmed) {
                if (output == null) {
                    if (now - lastProgress > 2000) lost() else handler.postDelayed(this, 12)
                    return
                }
                if ((preferred != null && output.id != preferred?.id) ||
                    !gate.start(output.id, output.type in privateTypes)) return lost()
                preferred = output
                confirmed = true
                sink.setVolume(if (muted) 0f else 1f)
            }
            if (!safe(output)) return lost()
            val head = ((sink.playbackHeadPosition.toLong() and 0xffffffffL) - lead).coerceAtLeast(0)
            if (head > pcm.head) lastProgress = now
            if (!pcm.updateHead(head) || now - lastProgress > 30000) return lost()
            heard(source, head)
            if (source.ended && pcm.drained) return completed(source)
            if (pcm.writeTo { b, start, n -> sink.write(b, start, n, AudioTrack.WRITE_NON_BLOCKING) } < 0) {
                return lost()
            }
            handler.postDelayed(this, 12)
        }
    }

    override fun pause(value: Boolean) {
        val sink = track ?: return
        if (paused == value) return
        paused = value
        handler.removeCallbacks(tick)
        if (value) {
            sink.pause()
        } else {
            // Recheck routing with gain at zero before resuming buffered data.
            confirmed = false
            sink.setVolume(0f)
            lastProgress = SystemClock.elapsedRealtime()
            sink.play()
            handler.post(tick)
        }
    }

    override fun mute(value: Boolean) {
        muted = value
        if (confirmed) track?.setVolume(if (muted) 0f else 1f)
    }

    // The track retains the policy it was created with even after UI consent changes.
    fun isRecordableSample(session: String): Boolean = stream?.session == session &&
        track?.audioAttributes?.allowedCapturePolicy == AudioAttributes.ALLOW_CAPTURE_BY_ALL

    fun window(): Pair<Int, ByteArray>? {
        val rate = stream?.rate ?: return null
        val pcm = queue ?: return null
        return if (paused || !confirmed || pcm.drained) null else rate to pcm.window()
    }

    override fun stop() {
        handler.removeCallbacks(tick)
        val sink = track
        track = null
        stream = null
        queue = null
        confirmed = false
        paused = false
        if (sink != null) {
            sink.removeOnRoutingChangedListener(routeChanged)
            sink.setVolume(0f)
            runCatching { sink.pause(); sink.flush() }
            sink.release()
        }
        focus?.let { manager.abandonAudioFocusRequest(it) }
        focus = null
    }

    override fun disarm() {
        gate.disarm()
        preferred = null
        stop()
    }

    fun close() {
        disarm()
        manager.unregisterAudioDeviceCallback(devices)
        context.unregisterReceiver(noisy)
    }
}
