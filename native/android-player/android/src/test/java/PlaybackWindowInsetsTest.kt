package app.bilimusic.player

import androidx.core.graphics.Insets
import org.junit.Assert.assertEquals
import org.junit.Test

class PlaybackWindowInsetsTest {
    private val bars = Insets.of(12, 36, 8, 24)

    @Test fun applicationIdSuffixKeepsMobileInsetsOnlyForTheMobileEdition() {
        assertEquals(true, usesMobileInsets("app.bilimusic.mobile"))
        assertEquals(true, usesMobileInsets("app.bilimusic.mobile.debug"))
        assertEquals(false, usesMobileInsets("app.bilimusic.mobiletv"))
        assertEquals(false, usesMobileInsets("app.bilimusic.large.debug"))
    }

    @Test fun tabletExtendsBehindBothSystemBarsWithoutChangingTheViewport() {
        val expected = Insets.of(12, 0, 8, 0)
        assertEquals(expected, playbackWindowMargins(bars, immersive = false, keepSystemInsets = true, mobileEdition = true))
        assertEquals(expected, playbackWindowMargins(bars, immersive = true, keepSystemInsets = true, mobileEdition = true))
    }

    @Test fun phoneBrowseExtendsBehindBothSystemBarsAndItsLyricsReachEveryEdge() {
        assertEquals(Insets.of(12, 0, 8, 0), playbackWindowMargins(bars, immersive = false, keepSystemInsets = false, mobileEdition = true))
        assertEquals(Insets.NONE, playbackWindowMargins(bars, immersive = true, keepSystemInsets = false, mobileEdition = true))
    }

    @Test fun carAndTvKeepTheirNativeBrowseInsets() {
        assertEquals(bars, playbackWindowMargins(bars, immersive = false, keepSystemInsets = false, mobileEdition = false))
    }
}
