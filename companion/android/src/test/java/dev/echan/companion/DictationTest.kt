package dev.echan.companion

import android.Manifest
import android.os.Bundle
import android.os.Looper
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSpeechRecognizer

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DictationTest {
    private val context = RuntimeEnvironment.getApplication()
    private val busy = mutableListOf<Boolean>()
    private val results = mutableListOf<String>()
    private val errors = mutableListOf<String>()
    private val mic = Dictation(context, { busy.add(it) }, { results.add(it) }, { errors.add(it) })
    private val answer = Bundle().apply {
        putStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION, arrayListOf("続けて", "次"))
    }

    @Test fun onlyFinalLocalResultsBecomeEditableTextAndCancelAlwaysReleases() {
        shadowOf(context).grantPermissions(Manifest.permission.RECORD_AUDIO)
        ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(true)
        mic.start()
        shadowOf(Looper.getMainLooper()).idle()
        val recognizer = shadowOf(ShadowSpeechRecognizer.getLatestSpeechRecognizer())
        assertTrue(recognizer.lastRecognizerIntent.getBooleanExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, false))
        assertEquals("ja-JP", recognizer.lastRecognizerIntent.getStringExtra(RecognizerIntent.EXTRA_LANGUAGE))
        recognizer.triggerOnPartialResults(answer)
        assertTrue(results.isEmpty())
        mic.finish()
        recognizer.triggerOnResults(answer)
        assertEquals(listOf("続けて"), results)
        assertTrue(recognizer.isDestroyed)
        assertEquals(listOf(true, false), busy)
        mic.start()
        shadowOf(Looper.getMainLooper()).idle()
        val next = shadowOf(ShadowSpeechRecognizer.getLatestSpeechRecognizer())
        mic.cancel()
        assertTrue(next.isDestroyed)
        assertEquals(listOf(true, false, true, false), busy)
        assertEquals(1, results.size)
    }

    @Test fun englishIsAnExplicitOnDeviceChoice() {
        shadowOf(context).grantPermissions(Manifest.permission.RECORD_AUDIO)
        ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(true)
        mic.start(Language.ENGLISH)
        shadowOf(Looper.getMainLooper()).idle()
        val recognizer = shadowOf(ShadowSpeechRecognizer.getLatestSpeechRecognizer())
        assertEquals("en-US", recognizer.lastRecognizerIntent.getStringExtra(RecognizerIntent.EXTRA_LANGUAGE))
        assertTrue(recognizer.lastRecognizerIntent.getBooleanExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, false))
        recognizer.triggerOnError(SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE)
        assertTrue(results.isEmpty())
        assertTrue(recognizer.isDestroyed)
        assertEquals(listOf(true, false), busy)
        assertTrue(errors.single().contains("English"))
    }

    @Test fun noMicrophonePermissionOrLocalRecognizerNeverStartsListening() {
        ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(true)
        shadowOf(context).denyPermissions(Manifest.permission.RECORD_AUDIO)
        mic.start()
        ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(false)
        shadowOf(context).grantPermissions(Manifest.permission.RECORD_AUDIO)
        mic.start()
        assertEquals(2, errors.size)
        assertTrue(busy.isEmpty())
        assertTrue(results.isEmpty())
    }
}
