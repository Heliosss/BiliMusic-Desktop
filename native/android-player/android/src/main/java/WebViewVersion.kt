package app.bilimusic.player

import android.content.Context
import android.content.pm.PackageInfo
import android.webkit.WebSettings
import androidx.webkit.WebViewCompat

object WebViewVersion {
    private val CHROME_VERSION = Regex("""(?:^|\s)Chrome/(\d+(?:\.\d+)*)\b""")

    private val CHROMIUM_VERSIONED_PACKAGES =
        setOf(
            "com.google.android.webview",
            "com.android.webview",
            "com.android.chrome",
            "com.chrome.beta",
            "com.chrome.dev",
            "com.chrome.canary",
        )

    fun chromiumVersionFromUserAgent(userAgent: String?): String? = userAgent?.let { CHROME_VERSION.find(it)?.groupValues?.get(1) }

    fun majorVersion(version: String?): Int? = version?.trim()?.substringBefore('.')?.toIntOrNull()

    fun isChromiumVersionedPackage(packageName: String?): Boolean = packageName != null && packageName in CHROMIUM_VERSIONED_PACKAGES

    /**
     * Vendor WebViews such as `com.huawei.webview` (e.g. `12.1.2.326`) use their own app
     * version scheme in `PackageInfo.versionName`, not the underlying Chromium version.
     * Prefer the Chromium version from the default WebView User-Agent whenever needed, and
     * fall back to `PackageInfo.versionName` only for known Chromium-versioned packages.
     */
    fun resolveChromiumVersion(
        packageName: String?,
        packageVersion: String?,
        minimumMajor: Int? = null,
        readUserAgent: () -> String?,
    ): String? {
        val knownPackage = isChromiumVersionedPackage(packageName)
        val trimmedPackageVersion = packageVersion?.trim()?.takeIf { it.isNotEmpty() }
        val packageMajor = if (knownPackage) majorVersion(trimmedPackageVersion) else null
        if (minimumMajor != null && packageMajor != null && packageMajor >= minimumMajor) {
            return trimmedPackageVersion
        }
        val fromUserAgent = chromiumVersionFromUserAgent(runCatching(readUserAgent).getOrNull())
        if (fromUserAgent != null) {
            return fromUserAgent
        }
        return if (knownPackage) trimmedPackageVersion else null
    }

    fun resolveChromiumVersion(
        context: Context,
        packageInfo: PackageInfo? = runCatching { WebViewCompat.getCurrentWebViewPackage(context) }.getOrNull(),
        minimumMajor: Int? = null,
    ): String? =
        resolveChromiumVersion(
            packageName = packageInfo?.packageName,
            packageVersion = packageInfo?.versionName,
            minimumMajor = minimumMajor,
            readUserAgent = { WebSettings.getDefaultUserAgent(context) },
        )
}
