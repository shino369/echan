package dev.echan.companion

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Only the host and its device credential persist. Captions, drafts and model data stay in RAM. */
internal class SessionStore(context: Context) {
    private val prefs = context.getSharedPreferences("paired_host", Context.MODE_PRIVATE)
    private val alias = "dev.echan.companion.host"
    private val keys by lazy { KeyStore.getInstance("AndroidKeyStore").apply { load(null) } }

    fun load(): Session? {
        val encrypted = prefs.getString("device", null) ?: return null
        return runCatching {
            val bytes = Base64.decode(encrypted, Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, keys.getKey(alias, null) as SecretKey,
                GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
            val plain = cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString()
            Session(plain.substringBefore('\n'), plain.substringAfter('\n'))
        }.getOrNull()
    }

    fun save(session: Session) {
        val key = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        key.init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build())
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key.generateKey())
        val data = cipher.iv + cipher.doFinal((session.origin + "\n" + session.token).toByteArray())
        check(prefs.edit().putString("device", Base64.encodeToString(data, Base64.NO_WRAP)).commit())
    }

    fun clear() {
        check(prefs.edit().clear().commit())
        keys.deleteEntry(alias)
    }
}
