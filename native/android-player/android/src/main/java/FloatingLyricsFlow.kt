package app.bilimusic.player

internal enum class CenteredLyricState {
    SUNG,
    ACTIVE,
    UPCOMING,
}

internal data class CenteredLyricRow(
    val indices: List<Int>,
    val width: Float,
    val scrolling: Boolean,
)

/** The overlay ticks every 33 ms. Only measure on timeline, style or geometry changes. */
internal class CenteredLyricLayout {
    private var width = 0f
    private var fontSize = 0f
    private var cached: List<CenteredLyricRow>? = null

    fun invalidate() {
        cached = null
    }

    fun rows(
        available: Float,
        textSize: Float,
        measure: () -> List<CenteredLyricRow>,
    ): List<CenteredLyricRow> {
        val previous = cached
        if (previous != null && available == width && textSize == fontSize) return previous
        val rows = measure()
        width = available
        fontSize = textSize
        cached = rows
        return rows
    }
}

/**
 * Centered original lyrics flow like a short paragraph: whole consecutive sentences share
 * a row while they fit the measured width. A long sentence alone keeps marquee scrolling.
 * Edges, translation and bilingual modes do not use this grouping.
 */
internal object FloatingLyricsFlow {
    private const val EPSILON = 0.01f

    fun pack(
        widths: List<Float>,
        availableWidth: Float,
        gapWidth: Float,
    ): List<CenteredLyricRow> {
        if (availableWidth <= 0f || widths.isEmpty()) {
            return widths.mapIndexed { index, width -> CenteredLyricRow(listOf(index), width, false) }
        }
        val rows = mutableListOf<CenteredLyricRow>()
        val current = mutableListOf<Int>()
        var used = 0f

        fun flush() {
            if (current.isEmpty()) return
            rows += CenteredLyricRow(current.toList(), used, false)
            current.clear()
            used = 0f
        }
        widths.forEachIndexed { index, measured ->
            val width = if (measured.isFinite()) measured.coerceAtLeast(0f) else Float.POSITIVE_INFINITY
            if (width > availableWidth + EPSILON) {
                flush()
                rows += CenteredLyricRow(listOf(index), width, true)
                return@forEachIndexed
            }
            val gap = if (current.isEmpty()) 0f else gapWidth
            if (current.isNotEmpty() && used + gap + width > availableWidth + EPSILON) flush()
            val nextGap = if (current.isEmpty()) 0f else gapWidth
            used += nextGap + width
            current += index
        }
        flush()
        return rows
    }

    /** Finished sentences stay lit while still sharing a row with the active sentence. */
    fun state(
        lineIndex: Int,
        activeLine: Int,
        currentLine: Int,
    ): CenteredLyricState {
        if (lineIndex == activeLine) return CenteredLyricState.ACTIVE
        if (activeLine >= 0) return if (lineIndex < activeLine) CenteredLyricState.SUNG else CenteredLyricState.UPCOMING
        return if (currentLine >= 0 && lineIndex <= currentLine) CenteredLyricState.SUNG else CenteredLyricState.UPCOMING
    }

    /** Rows alternate physical positions like the existing two-row lyrics, keeping a group while it changes from upcoming to active. */
    fun slots(
        rows: List<CenteredLyricRow>,
        currentLine: Int,
    ): Pair<CenteredLyricRow?, CenteredLyricRow?> {
        if (rows.isEmpty()) return null to null
        val current = rows.indexOfFirst { currentLine in it.indices }.let { if (it < 0) 0 else it }
        val other = if (current + 1 < rows.size) current + 1 else current - 1

        fun rowFor(slot: Int): CenteredLyricRow? = rows.getOrNull(if (current % 2 == slot) current else other)
        return rowFor(0) to rowFor(1)
    }
}
