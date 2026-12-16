package app.bilimusic.player

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Typeface
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager.LayoutParams
import android.widget.LinearLayout
import android.widget.TextView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class FloatingLyricsRendererTest {
    private val context get() = RuntimeEnvironment.getApplication()

    @Test
    fun centeredFlowMeasuresOncePerLayoutAndInvalidatesOnTimelineChanges() {
        val layout = CenteredLyricLayout()
        var measurements = 0

        fun rows(
            width: Float,
            size: Float,
        ) = layout.rows(width, size) {
            measurements++
            FloatingLyricsFlow.pack(listOf(size, size), width, 10f)
        }

        repeat(30) { assertEquals(1, rows(100f, 40f).size) }
        assertEquals(1, measurements)
        assertEquals(2, rows(80f, 40f).size)
        assertEquals(1, rows(80f, 30f).size)
        layout.invalidate()
        rows(80f, 30f)
        assertEquals(4, measurements)
    }

    private fun label(
        text: String,
        right: Boolean = false,
        size: Float = 28f,
    ) = ScrollingLyricView(context).apply {
        textSize = size
        gravity = if (right) Gravity.END else Gravity.START
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        setTextColor(Color.WHITE)
        showLyric(text, "row")
    }

    private fun arrange(
        view: View,
        width: Int = 360,
    ) {
        view.measure(
            View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(2000, View.MeasureSpec.AT_MOST),
        )
        view.layout(0, 0, view.measuredWidth, view.measuredHeight)
    }

    private fun pixels(view: View): Bitmap =
        Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888).also {
            view.draw(Canvas(it))
        }

    private fun visiblePixels(
        bitmap: Bitmap,
        top: Int,
        bottom: Int,
    ): Int {
        var total = 0
        for (y in top until bottom)for (x in 0 until bitmap.width)if (Color.alpha(bitmap.getPixel(x, y)) > 0) total++
        return total
    }

    @Test fun bothRowsDrawWhenTheRightAlignedSentenceOverflows() {
        for (size in listOf(28f, 48f)) {
            val top = label("First visible lyric line", size = size)
            val bottom = label("The second long lyric line must remain visible before and while it becomes active", true, size)
            val rows =
                LinearLayout(context).apply {
                    orientation = LinearLayout.VERTICAL
                    addView(top, LinearLayout.LayoutParams(-1, -2))
                    addView(bottom, LinearLayout.LayoutParams(-1, -2))
                }
            arrange(rows)
            val bitmap = pixels(rows)
            assertTrue(visiblePixels(bitmap, top.top, top.bottom) > 30)
            assertTrue("The lower row must paint pixels even with END alignment", visiblePixels(bitmap, bottom.top, bottom.bottom) > 30)
            assertEquals(0, bottom.scrollX)
            assertTrue(bottom.bottom <= rows.height)
            bottom.showLyric("The second long lyric line must remain visible before and while it becomes active", "row", true, .8f)
            val advanced = pixels(rows)
            assertTrue(visiblePixels(advanced, bottom.top, bottom.bottom) > 30)
        }
    }

    @Test fun bothRowsHaveHeightBeforeLyricsArriveAndControlsDoNotShiftThem() {
        val first = label("")
        val second = label("", true)
        val tools = FloatingLyricsToolbar(context) {}.apply { visibility = View.INVISIBLE }
        val rows =
            LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                addView(first, LinearLayout.LayoutParams(-1, -2))
                addView(second, LinearLayout.LayoutParams(-1, -2))
                addView(tools, LinearLayout.LayoutParams(-1, -2))
            }
        arrange(rows)
        assertTrue(first.height > 0 && second.height > 0)
        first.showLyric("The first line", "a")
        second.showLyric("The second line", "b")
        arrange(rows)
        val y = second.top
        val height = rows.height
        tools.visibility = View.VISIBLE
        arrange(rows)
        assertEquals(y, second.top)
        assertEquals(height, rows.height)
    }

    @Test fun unlockButtonHasTransparentIdleBackgroundAndUsableTapTarget() {
        var clicks = 0
        val button = FloatingLyricsUnlockButton(context, { _, _ -> }) { clicks++ }
        val density = context.resources.displayMetrics.density
        val size = (44 * density).toInt()
        button.measure(
            View.MeasureSpec.makeMeasureSpec(size, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(size, View.MeasureSpec.EXACTLY),
        )
        button.layout(0, 0, size, size)
        val bitmap = pixels(button)
        assertEquals(0, Color.alpha(bitmap.getPixel(0, 0)))
        assertTrue(visiblePixels(bitmap, 0, size) > 0)

        fun backgroundPixels() =
            Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888).also {
                button.background.draw(Canvas(it))
            }
        assertEquals(0, visiblePixels(backgroundPixels(), 0, size))
        button.isPressed = true
        assertTrue(Color.alpha(backgroundPixels().getPixel(size / 2, size / 2)) in 1..110)
        button.isPressed = false
        assertEquals((44 * density).toInt(), button.width)
        assertEquals("解锁悬浮歌词", button.contentDescription.toString())
        button.performClick()
        assertEquals(1, clicks)
        val path = File("build/reports/lyric-previews/android-lyrics-unlock.png")
        path.parentFile.mkdirs()
        path.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    @Test fun unlockButtonHidesOnIdleAndOutsideTouchesOnlyRevealIt() {
        val controller = Robolectric.buildActivity(Activity::class.java).setup()
        val activity = controller.get()
        val changes = mutableListOf<Boolean>()
        var unlocks = 0
        val button = FloatingLyricsUnlockButton(activity, { _, revealed -> changes += revealed }) { unlocks++ }
        activity.setContentView(button)
        val clock = shadowOf(Looper.getMainLooper())

        fun touch(action: Int) {
            val now = SystemClock.uptimeMillis()
            val event = MotionEvent.obtain(now, now, action, 0f, 0f, 0)
            button.dispatchTouchEvent(event)
            event.recycle()
        }

        clock.idleFor(Duration.ofMillis(3_999))
        assertTrue(changes.isEmpty())
        clock.idleFor(Duration.ofMillis(1))
        assertEquals(listOf(false), changes)
        assertEquals(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS, button.importantForAccessibility)
        touch(MotionEvent.ACTION_OUTSIDE)
        clock.idleFor(Duration.ofSeconds(3))
        touch(MotionEvent.ACTION_OUTSIDE)
        clock.idleFor(Duration.ofSeconds(3))
        assertEquals(listOf(false, true), changes)
        assertEquals(0, unlocks)

        touch(MotionEvent.ACTION_DOWN)
        clock.idleFor(Duration.ofSeconds(5))
        assertEquals(listOf(false, true), changes)
        touch(MotionEvent.ACTION_CANCEL)
        controller.pause().stop().destroy()
        clock.idleFor(Duration.ofSeconds(5))
        assertEquals(listOf(false, true), changes)
    }

    @Test fun hiddenUnlockWindowObservesTouchesWithoutTakingThem() {
        val shown = FloatingLyricsWindowPolicy.unlockFlags(true)
        val hidden = FloatingLyricsWindowPolicy.unlockFlags(false)
        assertTrue(shown and LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH != 0)
        assertTrue(shown and LayoutParams.FLAG_NOT_TOUCH_MODAL != 0)
        assertEquals(0, shown and LayoutParams.FLAG_NOT_TOUCHABLE)
        assertEquals(shown or LayoutParams.FLAG_NOT_TOUCHABLE, hidden)
    }

    @Test fun renderActualRowsAndToolbarInBothBackgrounds() {
        val density = context.resources.displayMetrics.density
        for ((name, background)in listOf("light" to 0xFFF4F7FA.toInt(), "dark" to 0xFF14212B.toInt())) {
            val first =
                label("The wind rises").apply {
                    setTextColor(0xFFB4F3E9.toInt())
                    setShadowLayer(2f, 0f, 1f, 0x66000000)
                }
            val second = label("又起风了", true).apply { setTextColor(0xFF91A6B5.toInt()) }
            var language = FloatingLyricsLanguage.ORIGINAL
            val actions = mutableListOf<FloatingLyricsToolbar.Action>()
            val toolbar = FloatingLyricsToolbar(context) { actions += it }.apply { showLanguage(true) }
            val rows =
                LinearLayout(context).apply {
                    orientation = LinearLayout.VERTICAL
                    setPadding((12 * density).toInt(), (8 * density).toInt(), (4 * density).toInt(), (8 * density).toInt())
                    setBackgroundColor(background)
                    addView(first, LinearLayout.LayoutParams(-1, -2))
                    addView(second, LinearLayout.LayoutParams(-1, -2))
                    addView(
                        toolbar,
                        LinearLayout.LayoutParams(-2, -2).apply {
                            gravity = Gravity.END
                            topMargin = (4 * density).toInt()
                        },
                    )
                }
            arrange(rows, ((if (name == "light") 288 else 520) * density).toInt())
            val languageButton = toolbar.getChildAt(0) as LinearLayout
            val languageLabel = languageButton.getChildAt(1) as TextView
            for (label in listOf("原文", "译文", "双语")) {
                toolbar.displayLanguage(language)
                assertEquals(label, languageLabel.text.toString())
                assertTrue(languageButton.performClick())
                assertEquals(FloatingLyricsToolbar.Action.LANGUAGE, actions.last())
                language = language.next()
            }
            assertEquals(FloatingLyricsLanguage.ORIGINAL, language)
            toolbar.displayLanguage(FloatingLyricsLanguage.BILINGUAL)
            val hitTargets = (0 until toolbar.childCount).map(toolbar::getChildAt).filter { it.isClickable }
            assertEquals(5, hitTargets.size)
            assertTrue(hitTargets.all { it.width >= (44 * density).toInt() && it.right <= toolbar.width - toolbar.paddingRight })
            assertEquals(rows.width - rows.paddingRight, toolbar.right)
            toolbar.displayFontSize(18f)
            assertFalse(hitTargets[1].isEnabled)
            toolbar.displayFontSize(48f)
            assertFalse(hitTargets[2].isEnabled)
            toolbar.displayFontSize(28f)
            hitTargets[3].performClick()
            assertEquals(FloatingLyricsToolbar.Action.LOCK, actions.last())
            toolbar.showLanguage(false)
            assertEquals(View.GONE, languageButton.visibility)
            assertEquals(View.GONE, toolbar.getChildAt(1).visibility)
            toolbar.showLanguage(true)
            assertEquals(View.VISIBLE, languageButton.visibility)
            assertEquals("双语", languageLabel.text.toString())
            arrange(rows, rows.width)
            val path = File("build/reports/lyric-previews/android-lyrics-$name.png")
            path.parentFile.mkdirs()
            path.outputStream().use { pixels(rows).compress(Bitmap.CompressFormat.PNG, 100, it) }
        }
    }

    @Test fun savedLanguageSurvivesConfigurationFromAnOlderWebViewState() {
        fun configure(data: String) = FloatingLyricsOverlay.command(context, data).optString("language")
        assertEquals("translation", configure("""{"action":"configure","initialLanguage":"translation"}"""))
        assertEquals("bilingual", configure("""{"action":"configure","language":"bilingual"}"""))
        assertEquals("bilingual", configure("""{"action":"configure","initialLanguage":"original"}"""))
        assertEquals("bilingual", configure("""{"action":"status"}"""))
    }

    @Test fun centeredFlowPacksWholeShortSentencesAndKeepsLongRowsScrolling() {
        val rows = FloatingLyricsFlow.pack(listOf(80f, 40f, 60f, 300f, 50f), 200f, 10f)
        assertEquals(listOf(listOf(0, 1, 2), listOf(3), listOf(4)), rows.map { it.indices })
        assertEquals(listOf(false, true, false), rows.map { it.scrolling })
        assertEquals(listOf(200f, 300f, 50f), rows.map { it.width })
        assertEquals(listOf(listOf(0, 1), listOf(2)), FloatingLyricsFlow.pack(listOf(80f, 40f, 90f), 200f, 10f).map { it.indices })
        assertEquals(listOf(listOf(0), listOf(1)), FloatingLyricsFlow.pack(listOf(260f, 30f), 200f, 10f).map { it.indices })
        assertEquals(listOf(true, false), FloatingLyricsFlow.pack(listOf(260f, 30f), 200f, 10f).map { it.scrolling })
        assertTrue(FloatingLyricsFlow.pack(emptyList(), 200f, 10f).isEmpty())
    }

    @Test fun centeredFlowGroupsRemainStableAndAlternatePhysicalRows() {
        val rows = FloatingLyricsFlow.pack(listOf(80f, 40f, 60f, 300f, 50f), 200f, 10f)
        val first = FloatingLyricsFlow.slots(rows, 0)
        assertEquals(listOf(0, 1, 2), first.first?.indices)
        assertEquals(listOf(3), first.second?.indices)
        assertEquals(true, first.second?.scrolling)
        val inside = FloatingLyricsFlow.slots(rows, 1)
        assertEquals("moving inside a packed row keeps both physical rows", listOf(0, 1, 2), inside.first?.indices)
        assertEquals(listOf(3), inside.second?.indices)
        val moved = FloatingLyricsFlow.slots(rows, 3)
        assertEquals("the next group fills the released upper row", listOf(4), moved.first?.indices)
        assertEquals("the long group becomes active in the lower row", listOf(3), moved.second?.indices)
        val last = FloatingLyricsFlow.slots(rows, 4)
        assertEquals(listOf(4), last.first?.indices)
        assertEquals("the previous group stays as context at the end", listOf(3), last.second?.indices)
    }

    @Test fun centeredFlowKeepsFinishedSentencesLitUntilTheirRowLeaves() {
        assertEquals(CenteredLyricState.ACTIVE, FloatingLyricsFlow.state(0, 0, 0))
        assertEquals(CenteredLyricState.UPCOMING, FloatingLyricsFlow.state(1, 0, 0))
        assertEquals(
            "the finished first sentence stays lit",
            CenteredLyricState.SUNG,
            FloatingLyricsFlow.state(0, 1, 1),
        )
        assertEquals(CenteredLyricState.ACTIVE, FloatingLyricsFlow.state(1, 1, 1))
        assertEquals(CenteredLyricState.UPCOMING, FloatingLyricsFlow.state(2, 1, 1))
        assertEquals(CenteredLyricState.SUNG, FloatingLyricsFlow.state(0, 2, 2))
        assertEquals(CenteredLyricState.SUNG, FloatingLyricsFlow.state(1, 2, 2))
        assertEquals(CenteredLyricState.ACTIVE, FloatingLyricsFlow.state(2, 2, 2))
        assertEquals(
            "nothing is lit before playback reaches the first line",
            CenteredLyricState.UPCOMING,
            FloatingLyricsFlow.state(0, -1, -1),
        )
        assertEquals(
            "a finished subtitle stays lit during a silent gap",
            CenteredLyricState.SUNG,
            FloatingLyricsFlow.state(1, -1, 1),
        )
        assertEquals(CenteredLyricState.UPCOMING, FloatingLyricsFlow.state(2, -1, 1))
    }

    @Test fun flowCenteredRowsShareTheSameMidlineForShortAndLongerSentences() {
        for (text in listOf("短句", "再长一点的短句")) {
            for (size in listOf(28f, 48f)) {
                val view = label(text, size = size).apply { flowCentered = true }
                arrange(view, 720)
                val bitmap = pixels(view)
                var left = bitmap.width
                var right = -1
                for (y in 0 until bitmap.height) {
                    for (x in 0 until bitmap.width) {
                        if (Color.alpha(bitmap.getPixel(x, y)) == 0) continue
                        if (x < left) left = x
                        if (x > right) right = x
                    }
                }
                val leftMargin = left
                val rightMargin = bitmap.width - 1 - right
                assertTrue("$text at $size painted no pixels", right > left)
                assertTrue(
                    "not centered: '$text' size=$size left=$leftMargin right=$rightMargin",
                    kotlin.math.abs(leftMargin - rightMargin) <= 2,
                )
            }
        }
    }

    @Test fun flowCenteredWideRowsStayCenteredInsideAnAsymmetricPaddedOverlay() {
        val leftPadding = 120
        val rightPadding = 8
        val overlayWidth = 720
        val childWidth = overlayWidth - leftPadding - rightPadding
        val shift = (leftPadding - rightPadding) / 2
        val probe = label("", size = 28f)
        val text =
            (1..400)
                .asSequence()
                .map { "i".repeat(it) }
                .firstOrNull {
                    val width = probe.paint.measureText(it)
                    width > childWidth - 2 * shift + 8 && width < childWidth - 8
                } ?: error("no test phrase fits the near-full row window")
        val lyric = label(text, size = 28f)
        val parent =
            LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(leftPadding, 0, rightPadding, 0)
                addView(lyric, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            }
        arrange(parent, overlayWidth)
        lyric.flowCentered = true
        arrange(parent, overlayWidth)
        assertEquals(-shift.toFloat(), lyric.translationX, 0f)
        val bitmap = pixels(parent)
        var left = bitmap.width
        var right = -1
        for (y in 0 until bitmap.height) {
            for (x in 0 until bitmap.width) {
                if (Color.alpha(bitmap.getPixel(x, y)) == 0) continue
                if (x < left) left = x
                if (x > right) right = x
            }
        }
        assertTrue("the wide styled sentence painted no pixels", right > left)
        val leftMargin = left
        val rightMargin = bitmap.width - 1 - right
        // Ink bounds include each glyph's side bearings; the old clipped offset shifted this row right by over 10 px.
        assertTrue(
            "near-full centered row must use the full overlay midline: left=$leftMargin right=$rightMargin",
            kotlin.math.abs(leftMargin - rightMargin) <= 6,
        )
        lyric.flowCentered = false
        assertEquals(0f, lyric.translationX, 0f)
    }

    @Test fun centeredRowsBorrowWidthBeforeScrolling() {
        assertEquals(112f, centeredLyricOffset(0, 400f, 80f), 0f)
        assertEquals(208f, centeredLyricOffset(1, 400f, 80f), 0f)
        assertEquals(0f, centeredLyricOffset(0, 400f, 260f), 0f)
        assertEquals(140f, centeredLyricOffset(1, 400f, 260f), 0f)
        assertEquals(0f, centeredLyricOffset(1, 400f, 450f), 0f)
    }
}
