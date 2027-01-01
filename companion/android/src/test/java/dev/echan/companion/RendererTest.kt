package dev.echan.companion

import android.net.Uri
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class RendererTest {
    @Test fun localResourcesAllowOnlyBundledCodeAndTwoDataFiles() {
        val context = RuntimeEnvironment.getApplication()
        val content = StageContent(context, ModelData("{}".toByteArray(), byteArrayOf(1,2,3)))
        fun load(path: String) = content.read(Uri.parse(path))
        val root = "https://appassets.androidplatform.net"
        for (name in listOf("player/p2l.js", "player/p2l_runtime.wasm", "index.html", "motions.json",
            "src/renderer/avatar.js", "src/shared/lipsync.js", "src/shared/emma-vowels.js",
            "stage.js", "stage.css")) {
            val response = load("$root/assets/$name")
            assertEquals(name, 200, response.statusCode)
            assertTrue(response.data.use { it.read() >= 0 })
        }
        assertArrayEquals(byteArrayOf(1,2,3), load("$root/model/rig.p2lrt").data.readBytes())
        assertEquals("{}", load("$root/model/rig.json").data.reader().readText())
        for (url in listOf("$root/model/p2l.js", "$root/assets/../model/rig.json",
            "$root/assets/index.html?code=1", "$root/assets/%2findex.html", "$root/assets/unlisted.js",
            "https://example.com/assets/stage.js", "file:///android_asset/stage.js",
            "https://appassets.androidplatform.net:8181/model/rig.json", "http://appassets.androidplatform.net/model/rig.json")) {
            assertEquals(url, 404, load(url).statusCode)
        }
    }
}
