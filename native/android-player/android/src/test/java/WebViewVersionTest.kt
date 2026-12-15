package app.bilimusic.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class WebViewVersionTest {
    @Test fun huaweiWebViewUsesChromiumVersionFromUserAgent() {
        val ua =
            "Mozilla/5.0 (Linux; Android 12; HarmonyOS) AppleWebKit/537.36 " +
                "(KHTML, like Gecko) Version/4.0 Chrome/99.0.4844.88 Mobile Safari/537.36"
        val resolved =
            WebViewVersion.resolveChromiumVersion(
                packageName = "com.huawei.webview",
                packageVersion = "12.1.2.326",
                minimumMajor = 66,
                readUserAgent = { ua },
            )
        assertEquals("99.0.4844.88", resolved)
        assertEquals(99, WebViewVersion.majorVersion(resolved))
    }

    @Test fun vendorWebViewStillWarnsWhenUnderlyingChromiumIsTooOld() {
        val ua =
            "Mozilla/5.0 (Linux; Android 8.1.0; Car) AppleWebKit/537.36 " +
                "(KHTML, like Gecko) Version/4.0 Chrome/61.0.3163.98 Safari/537.36"
        val resolved =
            WebViewVersion.resolveChromiumVersion(
                packageName = "com.huawei.webview",
                packageVersion = "12.1.2.326",
                minimumMajor = 66,
                readUserAgent = { ua },
            )
        assertEquals("61.0.3163.98", resolved)
        assertEquals(61, WebViewVersion.majorVersion(resolved))
    }

    @Test fun vendorWebViewDoesNotFallbackToNonChromiumPackageVersion() {
        val unavailable =
            WebViewVersion.resolveChromiumVersion(
                packageName = "com.huawei.webview",
                packageVersion = "12.1.2.326",
                minimumMajor = 66,
                readUserAgent = { throw IllegalStateException("WebView unavailable") },
            )
        assertNull(unavailable)

        val missingToken =
            WebViewVersion.resolveChromiumVersion(
                packageName = "com.huawei.webview",
                packageVersion = "12.1.2.326",
                minimumMajor = 66,
                readUserAgent = { "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36" },
            )
        assertNull(missingToken)
    }

    @Test fun standardChromiumPackageFastPathsAboveMinimumWithoutLoadingWebView() {
        var readUserAgentCalled = false
        val resolved =
            WebViewVersion.resolveChromiumVersion(
                packageName = "com.google.android.webview",
                packageVersion = "124.0.6367.179",
                minimumMajor = 66,
                readUserAgent = {
                    readUserAgentCalled = true
                    null
                },
            )
        assertEquals("124.0.6367.179", resolved)
        assertFalse(readUserAgentCalled)
    }

    @Test fun standardPackageFallsBackWhenOldOrUsesUaWhenRenumbered() {
        val oldAosp =
            WebViewVersion.resolveChromiumVersion(
                packageName = "com.android.webview",
                packageVersion = "61.0.3163.98",
                minimumMajor = 66,
                readUserAgent = { null },
            )
        assertEquals("61.0.3163.98", oldAosp)

        val renumberedAosp =
            WebViewVersion.resolveChromiumVersion(
                packageName = "com.android.webview",
                packageVersion = "11.0.0",
                minimumMajor = 66,
                readUserAgent = { "Mozilla/5.0 Chrome/83.0.4103.106 Mobile Safari/537.36" },
            )
        assertEquals("83.0.4103.106", renumberedAosp)
    }
}
