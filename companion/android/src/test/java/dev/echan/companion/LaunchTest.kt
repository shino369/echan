package dev.echan.companion

import android.content.ComponentName
import android.content.pm.ServiceInfo
import android.view.WindowManager
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class LaunchTest {
    @Suppress("DEPRECATION")
    @Test fun launcherOpensPrivateUiAndOnlyTheMediaServiceMayRunInForeground() {
        val context = RuntimeEnvironment.getApplication()
        val manager = context.packageManager
        val main = manager.getLaunchIntentForPackage(context.packageName)
        assertEquals(MainActivity::class.java.name, main?.component?.className)
        val rules = context.resources.getXml(R.xml.data_extraction_rules)
        val sections = mutableListOf<String>()
        rules.use {
            var inside = ""
            while (it.eventType != org.xmlpull.v1.XmlPullParser.END_DOCUMENT) {
                if (it.eventType == org.xmlpull.v1.XmlPullParser.START_TAG) {
                    if (it.name in listOf("cloud-backup", "device-transfer")) inside = it.name
                    if (it.name == "exclude" && it.getAttributeValue(null, "domain") == "sharedpref" &&
                        it.getAttributeValue(null, "path") == ".") sections += inside
                }
                it.next()
            }
        }
        assertEquals(listOf("cloud-backup", "device-transfer"), sections)
        val service = manager.getServiceInfo(ComponentName(context, PlaybackService::class.java), 0)
        assertFalse(service.exported)
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK, service.foregroundServiceType)
        val controller = Robolectric.buildActivity(MainActivity::class.java).setup()
        try {
            assertTrue((controller.get().window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE) != 0)
        } finally {
            controller.pause().stop().destroy()
        }
    }
}
