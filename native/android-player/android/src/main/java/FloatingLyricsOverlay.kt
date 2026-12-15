package app.bilimusic.player

import android.content.Context
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.hardware.input.InputManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.ReplacementSpan
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import org.json.JSONArray
import org.json.JSONObject

// The service owns the renderer and reads the same audio engine clock. No
// WebView timer or second audio session is needed when the app is backgrounded.
object FloatingLyricsOverlay {
    private const val PREFS = "bilimusic-lyrics-style"
    private const val CENTERED_FLOW_GAP = "  "
    private const val POSITION_X = "positionX"
    private const val POSITION_Y = "positionY"
    private const val LANGUAGE = "language"
    private const val SUBTITLES = "preferBilibiliSubtitles"
    private const val SUBTITLE_LANGUAGE = "bilibiliSubtitleLanguage"
    private val languageTag = Regex("[a-zA-Z0-9_-]{1,48}")
    var enabled = false
        private set
    private var owner: PlaybackService? = null
    private var view: LinearLayout? = null
    private var text: ScrollingLyricView? = null
    private var nextText: ScrollingLyricView? = null
    var styleRevision = 0L
        private set
    var fontSize = 28f
        private set
    var locked = false
        private set
    private var showUnlockButton = true
    private var centerAlignment = false
    internal var language = FloatingLyricsLanguage.ORIGINAL
        private set
    private var activeColor = 0xFFB4F3E9.toInt()
    private var inactiveColor = 0xFF91A6B5.toInt()
    private var layout: WindowManager.LayoutParams? = null
    private var unlock: FloatingLyricsUnlockButton? = null
    private var unlockLayout: WindowManager.LayoutParams? = null
    private var controls: FloatingLyricsToolbar? = null
    private val controlVisibility = FloatingLyricsControls()
    private var data = JSONObject()
    private var translations = JSONArray()
    private var flowRevision = 0L
    private var flowCacheKey: String? = null
    private var flowCacheRows: List<CenteredLyricRow> = emptyList()
    private val handler = Handler(Looper.getMainLooper())
    private val tick =
        object : Runnable {
            override fun run() {
                if (enabled) {
                    render()
                    syncControls()
                    syncUnlock()
                    handler.postDelayed(this, 33)
                }
            }
        }

    fun attach(service: PlaybackService) {
        owner = service
        centerAlignment = service.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("centerAlignment", false)
        language = savedLanguage(service) ?: FloatingLyricsLanguage.ORIGINAL
        SystemTitleLyrics.attach(service)
        if (enabled) show()
    }

    fun detach() {
        hide()
        owner = null
        enabled = false
        setTimeline(JSONObject())
    }

    internal fun wantsSubtitles(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(SUBTITLES, false)

    internal fun subtitleLanguage(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(SUBTITLE_LANGUAGE, "").orEmpty()

    internal fun hasTimeline(
        id: String,
        session: String,
    ) = data.optString("id") == id &&
        data.optString("session") == session && (data.optJSONArray("lines")?.length() ?: 0) > 0

    internal fun setTimeline(timeline: JSONObject) {
        data = timeline
        flowRevision++
        flowCacheKey = null
        translations = JSONArray()
        val lines = timeline.optJSONArray("lines")
        for (index in 0 until (lines?.length() ?: 0)) {
            val line = lines?.optJSONObject(index) ?: continue
            val translation = line.opt("translation") as? String ?: continue
            if (translation.isBlank()) continue
            val translated = JSONObject().put("timeMs", line.optDouble("timeMs")).put("text", translation.trim())
            if (line.has("endTimeMs")) translated.put("endTimeMs", line.optDouble("endTimeMs"))
            translations.put(index, translated)
        }
        controls?.showLanguage(translations.length() > 0)
        SystemTitleLyrics.update(timeline)
        render()
    }

    fun command(
        context: Context,
        raw: String,
    ): JSONObject {
        require(raw.length <= 48 * 1024 * 1024)
        val args = JSONObject(raw)
        when (args.optString("action")) {
            "configure" -> {
                flowRevision++
                flowCacheKey = null
                fontSize = args.optDouble("fontSize", fontSize.toDouble()).toFloat().coerceIn(18f, 48f)
                locked = args.optBoolean("locked", locked)
                showUnlockButton =
                    args.optBoolean("showUnlockButton", showUnlockButton)

                fun color(
                    key: String,
                    fallback: Int,
                ) = args.optString(key).takeIf { it.matches(Regex("#[0-9a-fA-F]{6}")) }?.let { Color.parseColor(it) } ?: fallback
                activeColor = color("activeColor", activeColor)
                inactiveColor = color("inactiveColor", inactiveColor)
                if (args.has("alignment")) {
                    val centered = args.optString("alignment") == "center"
                    if (centered != centerAlignment) {
                        centerAlignment = centered
                        context
                            .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                            .edit()
                            .putBoolean("centerAlignment", centered)
                            .apply()
                    }
                }
                val nextLanguage =
                    FloatingLyricsLanguage.parse(args.optString("language"))
                        ?: savedLanguage(context)
                        ?: FloatingLyricsLanguage.parse(args.optString("initialLanguage"))
                if (nextLanguage != null) setLanguage(context, nextLanguage)
                text?.textSize = fontSize
                nextText?.textSize = fontSize
                text?.setTextColor(activeColor)
                nextText?.setTextColor(inactiveColor)
                controls?.displayFontSize(fontSize)
                text?.centerSlot = 0.takeIf { centerAlignment }
                nextText?.centerSlot = 1.takeIf { centerAlignment }
                applyLock(context)
                owner?.notifyLyricsChanged()
            }

            "update" -> {
                owner?.acceptForegroundLyrics(args)
            }

            "subtitle-preference" -> {
                val enabled = args.optBoolean("enabled")
                val previousLanguage = subtitleLanguage(context)
                val language =
                    args.optString("language", previousLanguage).takeIf { it.isEmpty() || languageTag.matches(it) }
                        ?: previousLanguage
                if (enabled != wantsSubtitles(context) || language != previousLanguage) {
                    context
                        .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                        .edit()
                        .putBoolean(SUBTITLES, enabled)
                        .putString(SUBTITLE_LANGUAGE, language)
                        .apply()
                    if (data.optBoolean("subtitles")) setTimeline(JSONObject())
                    owner?.refreshPlaybackLyrics()
                    owner?.notifyLyricsChanged()
                }
            }

            "system-title" -> {
                SystemTitleLyrics.configure(context, args.optBoolean("enabled"))
                owner?.notifyLyricsChanged()
            }

            "enable" -> {
                if (args.optBoolean("enabled") && !Settings.canDrawOverlays(context)) {
                    if (args.optBoolean(
                            "requestPermission",
                        )
                    ) {
                        context.startActivity(
                            Intent(
                                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                                Uri.parse("package:${context.packageName}"),
                            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                        )
                    }
                    return status(context).put("reason", "请允许悬浮窗权限，然后重新开启")
                }
                enabled = args.optBoolean("enabled")
                if (enabled) show() else hide()
                owner?.notifyLyricsChanged()
            }
        }
        return status(context)
    }

    private fun status(context: Context) =
        JSONObject()
            .put("supported", true)
            .put("enabled", enabled)
            .put("permissionRequired", !Settings.canDrawOverlays(context))
            .put("language", savedLanguage(context)?.value)

    private fun savedLanguage(context: Context) =
        FloatingLyricsLanguage.parse(
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(LANGUAGE, null),
        )

    private fun setLanguage(
        context: Context,
        next: FloatingLyricsLanguage,
    ) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        if (prefs.getString(LANGUAGE, null) != next.value) prefs.edit().putString(LANGUAGE, next.value).apply()
        if (language == next) return
        language = next
        controls?.displayLanguage(next)
        render()
    }

    private fun hide() {
        handler.removeCallbacks(tick)
        val context = owner
        controlVisibility.hide()
        hideUnlock()
        if (view != null && context != null) {
            runCatching {
                (
                    context.getSystemService(
                        Context.WINDOW_SERVICE,
                    ) as WindowManager
                ).removeView(view)
            }
        }
        view = null
        text = null
        nextText = null
        controls = null
        layout = null
    }

    private fun show() {
        val context = owner ?: return
        if (view != null || !Settings.canDrawOverlays(context)) return
        val density = context.resources.displayMetrics.density
        val window = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        val row =
            LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding((12 * density).toInt(), (8 * density).toInt(), (4 * density).toInt(), (8 * density).toInt())
                setBackgroundColor(Color.TRANSPARENT)
            }

        fun lyricLabel(size: Float) =
            ScrollingLyricView(context).apply {
                textSize = size
                gravity = Gravity.START
                setTextColor(activeColor)
                typeface =
                    Typeface.create("sans-serif-medium", Typeface.NORMAL)
                setShadowLayer(2 * density, 0f, 1f, 0x66000000)
            }
        val label = lyricLabel(fontSize)
        text = label
        row.addView(label, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        val next =
            lyricLabel(fontSize).apply {
                gravity = Gravity.END
                setTextColor(inactiveColor)
            }
        nextText = next
        row.addView(next, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        label.centerSlot = 0.takeIf { centerAlignment }
        next.centerSlot = 1.takeIf { centerAlignment }
        val tools =
            FloatingLyricsToolbar(context) { action ->
                controlVisibility.reveal(android.os.SystemClock.uptimeMillis())
                when (action) {
                    FloatingLyricsToolbar.Action.LANGUAGE -> {
                        setLanguage(context, language.next())
                        saveStyle(context)
                    }

                    FloatingLyricsToolbar.Action.SMALLER -> {
                        fontSize = (fontSize - 2).coerceAtLeast(18f)
                        label.textSize = fontSize
                        next.textSize =
                            fontSize
                        saveStyle(context)
                    }

                    FloatingLyricsToolbar.Action.LARGER -> {
                        fontSize = (fontSize + 2).coerceAtMost(48f)
                        label.textSize = fontSize
                        next.textSize = fontSize
                        saveStyle(context)
                    }

                    FloatingLyricsToolbar.Action.LOCK -> {
                        locked = true
                        controlVisibility.hide()
                        applyLock(context)
                        saveStyle(context)
                    }

                    FloatingLyricsToolbar.Action.CLOSE -> {
                        enabled = false
                        hide()
                        owner?.notifyLyricsChanged()
                    }
                }
            }.apply {
                visibility = View.INVISIBLE
                displayLanguage(language)
                showLanguage(translations.length() > 0)
                displayFontSize(fontSize)
            }
        controls = tools
        row.addView(
            tools,
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                gravity = Gravity.END
                topMargin = (4 * density).toInt()
            },
        )
        val metrics = context.resources.displayMetrics
        val width = (metrics.widthPixels * .9).toInt()
        row.measure(
            View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(metrics.heightPixels, View.MeasureSpec.AT_MOST),
        )
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val saved =
            FloatingLyricsWindowPolicy.savedPosition(
                prefs.getFloat(POSITION_X, Float.NaN),
                prefs.getFloat(POSITION_Y, Float.NaN),
            )

        fun maxX() = (metrics.widthPixels - row.measuredWidth).coerceAtLeast(0)

        fun maxY() = (metrics.heightPixels - row.measuredHeight).coerceAtLeast(0)
        val (startX, startY) =
            saved?.pixels(maxX(), maxY())
                ?: (
                    (metrics.widthPixels * .05).toInt().coerceAtMost(maxX()) to
                        (metrics.heightPixels * .65).toInt().coerceAtMost(maxY())
                )
        val params =
            WindowManager
                .LayoutParams(
                    width,
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                    android.graphics.PixelFormat.TRANSLUCENT,
                ).apply {
                    gravity =
                        Gravity.TOP or Gravity.START
                    ;x = startX
                    y = startY
                }
        if (locked) params.flags = params.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        params.alpha = windowAlpha(context)
        layout = params
        var moved = false
        var initialX = 0
        var initialY = 0
        var downX = 0f
        var downY = 0f
        val touch =
            View.OnTouchListener { _, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        moved = false
                        initialX = params.x
                        initialY = params.y
                        downX = event.rawX
                        downY = event.rawY
                    }

                    MotionEvent.ACTION_MOVE -> {
                        val dx = event.rawX - downX
                        val dy = event.rawY - downY
                        if (kotlin.math.abs(dx) + kotlin.math.abs(dy) > 8 * density) moved = true
                        if (moved) {
                            params.x = (initialX + dx).toInt().coerceIn(0, maxX())
                            params.y = (initialY + dy).toInt().coerceIn(0, maxY())
                            runCatching { window.updateViewLayout(row, params) }
                        }
                    }

                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                        if (moved) {
                            val position = FloatingLyricsWindowPolicy.capturePosition(params.x, params.y, maxX(), maxY())
                            prefs
                                .edit()
                                .putFloat(POSITION_X, position.horizontal)
                                .putFloat(POSITION_Y, position.vertical)
                                .apply()
                        } else if (event.actionMasked == MotionEvent.ACTION_UP && !locked) {
                            controlVisibility.reveal(android.os.SystemClock.uptimeMillis())
                        }
                    }
                }
                true
            }
        label.setOnTouchListener(touch)
        next.setOnTouchListener(touch)
        var firstLayout = true
        row.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            val restored = if (firstLayout) saved?.pixels(maxX(), maxY()) else null
            firstLayout = false
            val (x, y) = restored ?: (params.x.coerceIn(0, maxX()) to params.y.coerceIn(0, maxY()))
            if (params.x != x || params.y != y) {
                params.x = x
                params.y = y
                runCatching { window.updateViewLayout(row, params) }
            }
            syncUnlock()
        }
        runCatching {
            window.addView(row, params)
            view = row
            controlVisibility.hide()
            syncUnlock()
            render()
            handler.removeCallbacks(tick)
            handler.post(tick)
        }.onFailure {
            enabled =
                false
            ;hide()
        }
    }

    private fun syncControls() {
        controls?.visibility =
            if (controlVisibility.visible(
                    android.os.SystemClock.uptimeMillis(),
                    locked,
                )
            ) {
                View.VISIBLE
            } else {
                View.INVISIBLE
            }
    }

    private fun unlockLyrics() {
        val context = owner ?: return
        if (!enabled || !locked) return
        locked = false
        controlVisibility.reveal(android.os.SystemClock.uptimeMillis())
        applyLock(context)
        saveStyle(context)
    }

    private fun saveStyle(context: Context) {
        styleRevision = maxOf(styleRevision + 1, android.os.SystemClock.elapsedRealtime())
        context
            .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putFloat("fontSize", fontSize)
            .putBoolean("locked", locked)
            .apply()
        controls?.displayFontSize(fontSize)
        owner?.notifyLyricsChanged()
    }

    private fun windowAlpha(context: Context): Float {
        val maximum =
            if (Build.VERSION.SDK_INT >=
                31
            ) {
                context.getSystemService(InputManager::class.java)?.maximumObscuringOpacityForTouch ?: .8f
            } else {
                1f
            }
        return FloatingLyricsWindowPolicy.alpha(locked, Build.VERSION.SDK_INT, maximum)
    }

    private fun applyLock(context: Context) {
        val params = layout ?: return
        params.flags =
            if (locked) {
                params.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
            } else {
                params.flags and
                    WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
            }
        params.alpha = windowAlpha(context)
        view?.let { runCatching { (context.getSystemService(Context.WINDOW_SERVICE) as WindowManager).updateViewLayout(it, params) } }
        if (locked) controlVisibility.hide()
        syncControls()
        syncUnlock()
    }

    private fun hideUnlock() {
        unlock?.let { button ->
            owner?.let { context ->
                runCatching { (context.getSystemService(Context.WINDOW_SERVICE) as WindowManager).removeView(button) }
            }
        }
        unlock = null
        unlockLayout = null
    }

    private fun syncUnlock() {
        val context = owner ?: return
        val row = view
        if (row == null || !FloatingLyricsWindowPolicy.showUnlock(enabled, locked, showUnlockButton, true)) {
            hideUnlock()
            return
        }
        val params = layout ?: return
        val window = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        val density = context.resources.displayMetrics.density
        val size = (44 * density).toInt()
        val gap = (2 * density).toInt()
        val metrics = context.resources.displayMetrics
        val (x, y) =
            FloatingLyricsWindowPolicy.unlockPosition(
                params.x,
                params.y,
                row.width.takeIf {
                    it > 0
                } ?: params.width,
                row.height,
                metrics.widthPixels,
                metrics.heightPixels,
                size,
                gap,
            )
        val existing = unlock
        if (existing !=
            null
        ) {
            unlockLayout?.let {
                if (it.x != x || it.y != y) {
                    it.x = x
                    it.y = y
                    runCatching { window.updateViewLayout(existing, it) }
                }
            }
            return
        }
        val button = FloatingLyricsUnlockButton(context, ::updateUnlockVisibility) { unlockLyrics() }
        val buttonParams =
            WindowManager
                .LayoutParams(
                    size,
                    size,
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                    FloatingLyricsWindowPolicy.unlockFlags(true),
                    android.graphics.PixelFormat.TRANSLUCENT,
                ).apply {
                    gravity =
                        Gravity.TOP or Gravity.START
                    ;this.x = x
                    this.y = y
                }
        runCatching {
            window.addView(button, buttonParams)
            unlock = button
            unlockLayout = buttonParams
        }.onFailure {
            // Do not leave a locked overlay without a usable unlock target.
            locked = false
            applyLock(context)
            saveStyle(context)
        }
    }

    private fun updateUnlockVisibility(
        button: FloatingLyricsUnlockButton,
        revealed: Boolean,
    ) {
        if (unlock !== button) return
        val context = owner ?: return
        val params = unlockLayout ?: return
        params.flags = FloatingLyricsWindowPolicy.unlockFlags(revealed)
        // Keep the window attached for ACTION_OUTSIDE, but fully transparent and
        // non-touchable so its former bounds also pass touches through.
        params.alpha = if (revealed) 1f else 0f
        runCatching { (context.getSystemService(Context.WINDOW_SERVICE) as WindowManager).updateViewLayout(button, params) }
    }

    private fun render() {
        val service = owner ?: return
        val output = text ?: return
        val position = service.lyricPosition()
        if (data.optString("id") != position.first) {
            output.showLyric(service.lyricTitle(), position.first)
            nextText?.showLyric(" ", position.first)
            return
        }
        val time = position.second * 1000 - data.optDouble("biasMs", 0.0)
        val lines = data.optJSONArray("lines")
        val activeIndex = nativeLyricIndex(lines, time)
        val subtitles = data.optBoolean("subtitles")
        val current = activeIndex.coerceAtLeast(0)
        val displayLanguage = if (translations.length() > 0) language else FloatingLyricsLanguage.ORIGINAL
        val next = nextText
        if (centerAlignment && displayLanguage == FloatingLyricsLanguage.ORIGINAL && lines != null && lines.length() > 0 && next != null) {
            renderCenteredFlow(position.first, lines, time, activeIndex, subtitles, output, next)
            return
        }
        output.flowCentered = false
        next?.flowCentered = false
        val other = if (current + 1 < (lines?.length() ?: 0)) current + 1 else current - 1
        for (slot in 0..1) {
            val target = if (slot == 0) output else next ?: continue
            target.centerSlot = if (centerAlignment) slot else null
            val bilingual = displayLanguage == FloatingLyricsLanguage.BILINGUAL
            val index = if (bilingual || current % 2 == slot) current else other
            val original = lines?.optJSONObject(index)
            val inside =
                index == activeIndex && original != null && (
                    !subtitles ||
                        !original.has(
                            "endTimeMs",
                        ) || time < original.optDouble("endTimeMs")
                )
            val translated = translations.optJSONObject(index)
            val line =
                when {
                    bilingual && subtitles && !inside -> null
                    bilingual && slot == 1 -> translated
                    displayLanguage == FloatingLyricsLanguage.TRANSLATION -> translated ?: original
                    else -> original
                }
            val active = inside && line != null && (!bilingual || slot == 0)
            target.setTextColor(if (active) activeColor else inactiveColor)
            val key = "${position.first}:${displayLanguage.value}:$slot:$index:${line?.optDouble("timeMs")}"
            if (line == null) {
                target.showLyric(if (slot == 0 && (lines?.length() ?: 0) == 0) service.lyricTitle() else " ", key)
                continue
            }
            val words = line.optJSONArray("words")
            val scroll = lyricScrollPosition(line, time, lines?.optJSONObject(index + 1)?.optDouble("timeMs"), target)
            if (!active || words == null ||
                words.length() == 0
            ) {
                target.showLyric(lyricDisplayText(line.optString("text")), key, active, scroll)
                continue
            }
            val body = flowWords(words, time)
            target.showLyric(body, key, active, scroll)
        }
    }

    private fun flowWords(
        words: JSONArray,
        time: Double,
    ): SpannableStringBuilder {
        val body = SpannableStringBuilder()
        for (i in 0 until words.length()) {
            val word = words.optJSONObject(i) ?: continue
            val start = body.length
            body.append(lyricDisplayText(word.optString("text")))
            val duration = word.optDouble("endTimeMs") - word.optDouble("startTimeMs")
            val progress = if (duration > 0) ((time - word.optDouble("startTimeMs")) / duration).coerceIn(0.0, 1.0).toFloat() else 0f
            if (body.length > start) {
                body.setSpan(
                    WordProgress(progress, activeColor, inactiveColor),
                    start,
                    body.length,
                    Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
                )
            }
        }
        return body
    }

    private fun renderCenteredFlow(
        trackId: String,
        lines: JSONArray,
        time: Double,
        activeIndex: Int,
        subtitles: Boolean,
        output: ScrollingLyricView,
        next: ScrollingLyricView,
    ) {
        output.flowCentered = true
        next.flowCentered = true
        output.centerSlot = null
        next.centerSlot = null
        output.setTextColor(inactiveColor)
        next.setTextColor(inactiveColor)
        val available = output.lyricWidth().toFloat()
        val gapWidth = output.paint.measureText(CENTERED_FLOW_GAP)
        val widths = ArrayList<Float>(lines.length())
        for (i in 0 until lines.length()) {
            val line = lines.optJSONObject(i)
            widths += output.paint.measureText(if (line == null) "" else lyricDisplayText(line.optString("text")))
        }
        val cacheKey = "$flowRevision|${available.toInt()}|${fontSize.toBits()}"
        val rows =
            if (flowCacheKey == cacheKey) {
                flowCacheRows
            } else {
                FloatingLyricsFlow.pack(widths, available, gapWidth).also {
                    flowCacheKey = cacheKey
                    flowCacheRows = it
                }
            }
        val activeOriginal = if (activeIndex >= 0) lines.optJSONObject(activeIndex) else null
        val activeLine =
            if (activeOriginal != null &&
                (!subtitles || !activeOriginal.has("endTimeMs") || time < activeOriginal.optDouble("endTimeMs"))
            ) {
                activeIndex
            } else {
                -1
            }
        val pair = FloatingLyricsFlow.slots(rows, activeIndex.coerceAtLeast(0))
        for (slot in 0..1) {
            val target = if (slot == 0) output else next
            val row = if (slot == 0) pair.first else pair.second
            if (row == null || row.indices.isEmpty()) {
                target.showLyric(" ", "$trackId:flow:$slot:none")
                continue
            }
            val body = SpannableStringBuilder()
            for ((at, lineIndex) in row.indices.withIndex()) {
                if (at > 0) body.append(CENTERED_FLOW_GAP)
                val original = lines.optJSONObject(lineIndex) ?: continue
                val start = body.length
                val state = FloatingLyricsFlow.state(lineIndex, activeLine, activeIndex)
                val active = state == CenteredLyricState.ACTIVE
                val words = original.optJSONArray("words")
                if (active && words != null && words.length() > 0) {
                    body.append(flowWords(words, time))
                } else {
                    body.append(lyricDisplayText(original.optString("text")))
                    if ((active || state == CenteredLyricState.SUNG) && body.length > start) {
                        body.setSpan(ForegroundColorSpan(activeColor), start, body.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    }
                }
            }
            val lineIndex = row.indices[0]
            val single = row.scrolling && row.indices.size == 1
            val original = if (single) lines.optJSONObject(lineIndex) else null
            val nextTime = lines.optJSONObject(lineIndex + 1)?.optDouble("timeMs")
            val scroll =
                if (original == null) {
                    0f
                } else {
                    lyricScrollPosition(original, time, nextTime, target)
                }
            val key = "$trackId:flow:$slot:${row.indices.joinToString(",")}:$activeLine"
            target.showLyric(body, key, single && lineIndex == activeLine, scroll)
        }
    }

    private fun lyricScrollPosition(
        line: org.json.JSONObject,
        time: Double,
        next: Double?,
        target: ScrollingLyricView,
    ): Float {
        val value = lyricDisplayText(line.optString("text"))
        val width = target.paint.measureText(value).toDouble()
        val available = target.lyricWidth().toDouble()
        if (width <= available || available <= 0) return 0f
        val words = line.optJSONArray("words")
        val first = words?.optJSONObject(0)
        val last = words?.let { it.optJSONObject(it.length() - 1) }
        val start = line.optDouble("timeMs")
        val naturalEnd =
            if (line.has("endTimeMs")) {
                line.optDouble("endTimeMs")
            } else {
                next ?: last?.optDouble("endTimeMs")
                    ?: (start + maxOf(3000, value.codePointCount(0, value.length) * 250))
            }
        val end = if (next == null) naturalEnd else minOf(naturalEnd, next)
        val firstDuration = if (first == null) 0.0 else first.optDouble("endTimeMs") - first.optDouble("startTimeMs")
        val lastDuration = if (last == null) 0.0 else last.optDouble("endTimeMs") - last.optDouble("startTimeMs")
        val window = LyricScrollTiming.window(start, end, available, width, firstDuration, lastDuration) ?: return 0f
        return window.position(
            time,
            lyricScrollProgress(line, time, end).toDouble(),
            lyricScrollProgress(line, window.startAt, end).toDouble(),
            lyricScrollProgress(line, window.endAt, end).toDouble(),
        )
    }

    private fun lyricScrollProgress(
        line: org.json.JSONObject,
        time: Double,
        next: Double?,
    ): Float {
        val words = line.optJSONArray("words")
        if (words != null && words.length() > 0) {
            var total = 0
            for (i in 0 until words.length()) {
                total +=
                    words
                        .optJSONObject(i)
                        ?.optString("text")
                        ?.let { lyricDisplayText(it) }
                        ?.let { it.codePointCount(0, it.length) } ?: 0
            }
            if (total == 0) return 0f
            var completed = 0.0
            for (i in 0 until words.length()) {
                val word = words.optJSONObject(i) ?: continue
                val value = lyricDisplayText(word.optString("text"))
                val size = value.codePointCount(0, value.length)
                val start = word.optDouble("startTimeMs")
                val end = word.optDouble("endTimeMs")
                if (time < start) return (completed / total).toFloat()
                if (time < end) {
                    return (
                        (
                            completed + size *
                                (
                                    (time - start) /
                                        (end - start).coerceAtLeast(
                                            1.0,
                                        )
                                ).coerceIn(0.0, 1.0)
                        ) / total
                    ).toFloat()
                }
                completed += size
            }
            return 1f
        }
        val start = line.optDouble("timeMs")
        val value = lyricDisplayText(line.optString("text"))
        val end =
            if (line.has("endTimeMs")) {
                line.optDouble("endTimeMs")
            } else {
                next
                    ?: (start + maxOf(3000, value.codePointCount(0, value.length) * 250))
            }
        return ((time - start) / (end - start).coerceAtLeast(1.0)).coerceIn(0.0, 1.0).toFloat()
    }

    private class WordProgress(
        val progress: Float,
        val active: Int,
        val inactive: Int,
    ) : ReplacementSpan() {
        override fun getSize(
            paint: Paint,
            text: CharSequence,
            start: Int,
            end: Int,
            fm: Paint.FontMetricsInt?,
        ): Int {
            if (fm !=
                null
            ) {
                paint.getFontMetricsInt(fm)
            }
            return kotlin.math.ceil(paint.measureText(text, start, end).toDouble()).toInt()
        }

        override fun draw(
            canvas: Canvas,
            text: CharSequence,
            start: Int,
            end: Int,
            x: Float,
            top: Int,
            y: Int,
            bottom: Int,
            paint: Paint,
        ) {
            val color = paint.color
            paint.color = inactive
            canvas.drawText(text, start, end, x, y.toFloat(), paint)
            val saved = canvas.save()
            canvas.clipRect(x, top.toFloat(), x + paint.measureText(text, start, end) * progress, bottom.toFloat())
            paint.color =
                active
            canvas.drawText(text, start, end, x, y.toFloat(), paint)
            canvas.restoreToCount(saved)
            paint.color = color
        }
    }
}
