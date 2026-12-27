package dev.echan.companion

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer

internal enum class Language(val tag: String, val label: String) {
    JAPANESE("ja-JP", "日本語"), ENGLISH("en-US", "English")
}

/** The only output is editable text. No cloud fallback and no send capability. */
internal class Dictation(
    private val context: Context,
    private val busy: (Boolean) -> Unit,
    private val insert: (String) -> Unit,
    private val error: (String) -> Unit
) {
    private val main = Handler(Looper.getMainLooper())
    private var current: SpeechRecognizer? = null
    private val timeout = Runnable { cancel(); error("音声入力がタイムアウトしました") }

    fun start(language: Language = Language.JAPANESE) {
        if (current != null) return
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            return error("音声入力にはマイクの許可が必要です")
        }
        if (!SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) return error(UNAVAILABLE)
        val recognizer = runCatching { SpeechRecognizer.createOnDeviceSpeechRecognizer(context) }
            .getOrElse { return error(UNAVAILABLE) }
        current = recognizer
        busy(true)
        val listener = object : RecognitionListener {
            override fun onResults(results: Bundle?) {
                if (current !== recognizer) return
                val result = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    ?.firstOrNull()?.trim()
                cancel()
                if (result.isNullOrEmpty()) error("聞き取れませんでした") else insert(result)
            }
            override fun onError(code: Int) {
                if (current !== recognizer) return
                cancel()
                error(when (code) {
                    SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
                    SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> language.label + " の音声認識が未設定です。文字で入力してください"
                    else -> "音声入力を終了しました。もう一度試すか、文字で入力してください"
                })
            }
            override fun onReadyForSpeech(params: Bundle?) = Unit
            override fun onBeginningOfSpeech() = Unit
            override fun onRmsChanged(rmsdB: Float) = Unit
            override fun onBufferReceived(buffer: ByteArray?) = Unit
            override fun onEndOfSpeech() = Unit
            override fun onPartialResults(partialResults: Bundle?) = Unit
            override fun onEvent(eventType: Int, params: Bundle?) = Unit
        }
        try {
            recognizer.setRecognitionListener(listener)
            main.postDelayed(timeout, 45000)
            recognizer.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, language.tag)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
            })
        } catch (_: RuntimeException) {
            cancel()
            error(UNAVAILABLE)
        }
    }

    fun finish() {
        val r = current ?: return
        main.removeCallbacks(timeout)
        main.postDelayed(timeout, 8000)
        runCatching { r.stopListening() }.onFailure { cancel(); error(UNAVAILABLE) }
    }

    fun cancel() {
        val r = current ?: return
        current = null
        main.removeCallbacks(timeout)
        runCatching { r.cancel() }
        runCatching { r.destroy() }
        busy(false)
    }

    companion object {
        const val UNAVAILABLE = "端末内の音声認識を利用できません。文字で入力してください"
    }
}
