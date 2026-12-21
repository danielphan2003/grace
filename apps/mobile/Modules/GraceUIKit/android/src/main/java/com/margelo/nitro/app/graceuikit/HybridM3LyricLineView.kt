package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Shader
import android.graphics.Typeface
import android.os.Build
import android.os.SystemClock
import android.util.TypedValue
import android.view.Choreographer
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import androidx.core.graphics.ColorUtils
import androidx.core.view.ViewCompat
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.LayoutNode
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import org.json.JSONArray

/**
 * Native 60fps Canvas karaoke lyric line view with multi-line word/syllable wrapping,
 * Choreographer playhead interpolation, soft-edge LinearGradient sweep, spring lift,
 * and tap hit-testing that yields vertical drags to parent scroll containers.
 */
class HybridM3LyricLineView
private constructor(
  override val nativeState: ViewState,
  private val canvasView: LyricLineCanvasView,
) : HybridM3LyricLineViewSpec(), NativeView, ViewOperations by nativeState, ThemeRefreshable {

  private var onWordTapListener: Callback<(startMs: Double) -> Unit>? = null
  private var contentDirty = true
  private var layoutDirty = true
  private var visualDirty = true
  private var positionDirty = false
  private var builtThemeGen: Int = -1

  override var text: String = ""
    set(value) {
      if (field == value) return
      field = value
      contentDirty = true
      layoutDirty = true
    }

  override var wordsJson: String = ""
    set(value) {
      if (field == value) return
      field = value
      contentDirty = true
      layoutDirty = true
    }

  override var active: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
    }

  override var playing: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
    }

  override var positionMs: Double = 0.0
    set(value) {
      val clean = if (value.isFinite() && value >= 0.0) value else 0.0
      if (field == clean) return
      field = clean
      positionDirty = true
    }

  override var syllableSync: Boolean = true
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
      layoutDirty = true
    }

  override var reducedMotion: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
    }

  override var fontSizeSp: Double = 24.0
    set(value) {
      val clean = if (value.isFinite() && value > 0.0) value else 24.0
      if (field == clean) return
      field = clean
      layoutDirty = true
      visualDirty = true
    }

  override var alignment: String = "start"
    set(value) {
      if (field == value) return
      field = value
      layoutDirty = true
      visualDirty = true
    }

  override var backgroundVoice: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      layoutDirty = true
      visualDirty = true
    }

  override var activeColor: String = "#FFFFFF"
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
    }

  override var inactiveColor: String = "#FFFFFF8F"
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
    }

  override var accentColor: String = "#FFFFFF"
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
    }

  init {
    nativeState.bind(this)
    canvasView.onWordTap = { startMs -> onWordTapListener?.callAndForget(startMs) }
    GraceUIKitHelpers.registerThemeListener(this)
  }

  override fun setOnWordTap(listener: Callback<(startMs: Double) -> Unit>?) {
    onWordTapListener = listener
    canvasView.hasTapListener = listener != null
  }

  override fun refreshTheme() {
    val gen = GraceUIKitHelpers.themeGeneration
    if (builtThemeGen != gen) {
      builtThemeGen = gen
      layoutDirty = true
      visualDirty = true
      applyNow(fromThemeRefresh = true)
    }
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    applyNow(fromThemeRefresh = false)
  }

  private fun applyNow(fromThemeRefresh: Boolean) {
    builtThemeGen = GraceUIKitHelpers.themeGeneration
    val hadLayoutChange = contentDirty || layoutDirty
    if (contentDirty || layoutDirty || visualDirty) {
      canvasView.configure(
        text = text,
        wordsJson = wordsJson,
        contentChanged = contentDirty,
        active = active,
        playing = playing,
        anchorPosMs = positionMs,
        syllableSync = syllableSync,
        reducedMotion = reducedMotion,
        fontSizeSp = fontSizeSp.toFloat(),
        alignment = alignment,
        backgroundVoice = backgroundVoice,
        activeColor = parseCssColor(activeColor, Color.WHITE),
        inactiveColor = parseCssColor(inactiveColor, GraceUIKitHelpers.withAlpha(Color.WHITE, 0.56f)),
        accentColor = parseCssColor(accentColor, Color.WHITE),
        layoutNeedsRemeasure = hadLayoutChange,
      )
      contentDirty = false
      layoutDirty = false
      visualDirty = false
      positionDirty = false
      if (hadLayoutChange) {
        if (fromThemeRefresh) {
          nativeState.invalidateLayout()
        } else {
          nativeState.layoutNode.markDirty()
        }
        canvasView.requestLayout()
      }
      return
    }

    if (positionDirty) {
      positionDirty = false
      canvasView.updateAnchorPosition(positionMs)
    }
  }

  companion object : HybridM3LyricLineViewSpec.Companion {
    private fun toMeasureSpec(value: Float, mode: Int, density: Float): Int {
      val pixels =
        if (mode == LayoutNode.MEASURE_UNDEFINED || !value.isFinite()) 0
        else ceil((value * density).toDouble()).toInt().coerceAtLeast(0)
      val androidMode = when (mode) {
        LayoutNode.MEASURE_UNDEFINED -> View.MeasureSpec.UNSPECIFIED
        LayoutNode.MEASURE_EXACTLY -> View.MeasureSpec.EXACTLY
        else -> View.MeasureSpec.AT_MOST
      }
      return View.MeasureSpec.makeMeasureSpec(pixels, androidMode)
    }

    override fun constructor(): HybridM3LyricLineView {
      val view = LyricLineCanvasView(GraceUIKitHelpers.themedContext())
      val measure = LayoutNode.Measure { width, widthMode, height, heightMode ->
        val density = view.resources.displayMetrics.density
        view.measure(
          toMeasureSpec(width, widthMode, density),
          toMeasureSpec(height, heightMode, density),
        )
        var measuredWidth = view.measuredWidth / density
        if (widthMode == LayoutNode.MEASURE_AT_MOST && measuredWidth > width) {
          measuredWidth = width
        }
        var measuredHeight = view.measuredHeight / density
        if (heightMode == LayoutNode.MEASURE_AT_MOST && measuredHeight > height) {
          measuredHeight = height
        }
        LayoutNode.measuredSize(measuredWidth, measuredHeight)
      }
      return HybridM3LyricLineView(ViewState(view, measure), view)
    }

    private fun parseCssColor(raw: String, fallback: Int): Int {
      val trimmed = raw.trim()
      if (trimmed.isEmpty()) return fallback
      if (trimmed.equals("transparent", ignoreCase = true)) return Color.TRANSPARENT
      if (trimmed.startsWith("#")) {
        val hex = trimmed.substring(1)
        return runCatching {
          when (hex.length) {
            3 -> {
              val r = "${hex[0]}${hex[0]}"
              val g = "${hex[1]}${hex[1]}"
              val b = "${hex[2]}${hex[2]}"
              Color.parseColor("#$r$g$b")
            }
            4 -> {
              val r = "${hex[0]}${hex[0]}"
              val g = "${hex[1]}${hex[1]}"
              val b = "${hex[2]}${hex[2]}"
              val a = "${hex[3]}${hex[3]}"
              Color.parseColor("#$a$r$g$b")
            }
            6 -> Color.parseColor("#$hex")
            8 -> {
              // CSS #RRGGBBAA -> Android #AARRGGBB
              val rrggbb = hex.substring(0, 6)
              val aa = hex.substring(6, 8)
              Color.parseColor("#$aa$rrggbb")
            }
            else -> Color.parseColor(trimmed)
          }
        }.getOrDefault(fallback)
      }
      if (trimmed.startsWith("rgb", ignoreCase = true)) {
        val open = trimmed.indexOf('(')
        val close = trimmed.lastIndexOf(')')
        if (open >= 0 && close > open) {
          val body = trimmed.substring(open + 1, close).replace("/", ",")
          val parts = body.split(",").mapNotNull { it.trim().takeIf(String::isNotEmpty) }
          if (parts.size >= 3) {
            val r = parts[0].toFloatOrNull()?.roundToInt()?.coerceIn(0, 255)
            val g = parts[1].toFloatOrNull()?.roundToInt()?.coerceIn(0, 255)
            val b = parts[2].toFloatOrNull()?.roundToInt()?.coerceIn(0, 255)
            if (r != null && g != null && b != null) {
              val a = if (parts.size >= 4) {
                val rawA = parts[3]
                val frac = if (rawA.endsWith("%")) {
                  (rawA.dropLast(1).toFloatOrNull() ?: 100f) / 100f
                } else {
                  rawA.toFloatOrNull() ?: 1f
                }
                (frac.coerceIn(0f, 1f) * 255f).roundToInt().coerceIn(0, 255)
              } else {
                255
              }
              return Color.argb(a, r, g, b)
            }
          }
        }
      }
      return runCatching { Color.parseColor(trimmed) }.getOrDefault(fallback)
    }
  }
}

private data class LyricPart(
  val text: String,
  val startMs: Double,
  val endMs: Double,
  val width: Float,
  val segmentIndex: Int,
)

private data class LyricWordItem(
  val index: Int,
  val text: String,
  val startMs: Double,
  val endMs: Double,
  val spaceBefore: Boolean,
  val parts: List<LyricPart>,
  val textWidth: Float,
  val segmentIndex: Int,
)

private data class PlacedWord(
  val word: LyricWordItem,
  val rawX: Float,
  val x: Float,
  val width: Float,
  val partOffsets: FloatArray,
)

private data class VisualLine(
  val words: List<PlacedWord>,
  val plainText: String,
  val totalWidth: Float,
  val lineStartX: Float,
  val topY: Float,
  val baselineY: Float,
  val bottomY: Float,
)

private class LyricLineCanvasView(context: Context) : View(context) {
  var onWordTap: ((Double) -> Unit)? = null
  var hasTapListener: Boolean = false

  private val density = context.resources.displayMetrics.density
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
  private fun dp(v: Float): Float = v * density

  private val sidePad = dp(3f)
  private val topPad = dp(6f)
  private val bottomPad = dp(4f)
  private val maxLiftPx = dp(2.5f)
  private val featherPx = dp(14f)

  // State props
  private var lineText: String = ""
  private var isActive: Boolean = false
  private var isPlaying: Boolean = false
  private var syllableSync: Boolean = true
  private var reducedMotion: Boolean = false
  private var fontSizeSp: Float = 24f
  private var alignment: String = "start"
  private var backgroundVoice: Boolean = false
  private var activeColor: Int = Color.WHITE
  private var inactiveColor: Int = GraceUIKitHelpers.withAlpha(Color.WHITE, 0.56f)
  private var accentColor: Int = Color.WHITE

  // Timing anchor for smooth 60fps Choreographer playhead interpolation
  private var anchorPositionMs: Double = 0.0
  private var anchorUptimeMs: Long = SystemClock.uptimeMillis()

  // Parsed words and layout geometry
  private var words: List<LyricWordItem> = emptyList()
  private var plainTokens: List<String> = emptyList()
  private var hasWordTiming: Boolean = false
  private var segmentSprings: ArrayList<SpringScalar> = ArrayList()
  private var visualLines: List<VisualLine> = emptyList()
  private var layoutValid: Boolean = false
  private var maxVisualLineWidth: Float = 0f
  private var totalContentHeight: Float = 0f
  private var cachedWrapWidth: Float = -1f
  private var cachedAlignedWidth: Float = -1f
  private var lastPropPositionMs: Double = -1.0
  private var lineHeightPx: Float = 0f
  private var spaceWidthPx: Float = 0f

  // Active-line emphasis spring (0 = inactive, 1 = active)
  private val activeEmphasisSpring = SpringScalar(0f, stiffness = 420f, dampingRatio = 0.88f, threshold = 0.002f)

  // Reusable Paints and Shader (zero per-frame allocations in onDraw)
  private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val sweepPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val glowPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val shaderMatrix = Matrix()
  private var sweepShader: LinearGradient? = null
  private var cachedSweepColor: Int = 0
  private var lastTypefaceWeight: Int = -1
  private var lastTextSizePx: Float = -1f

  // Touch state (tap-only; never calls requestDisallowInterceptTouchEvent)
  private var tapCandidate = false
  private var downX = 0f
  private var downY = 0f

  // Choreographer frame loop
  private var attached = false
  private var windowVisible = true
  private var frameScheduled = false
  private var lastFrameNanos = 0L
  private val choreographer = Choreographer.getInstance()
  private val frameCallback = Choreographer.FrameCallback { nanos ->
    frameScheduled = false
    onFrame(nanos)
  }

  private val isEffectivelyVisible: Boolean
    get() = attached && windowVisible && visibility == VISIBLE && isShown

  init {
    isFocusable = true
    isClickable = true
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
    updateTypography()
  }

  fun configure(
    text: String,
    wordsJson: String,
    contentChanged: Boolean,
    active: Boolean,
    playing: Boolean,
    anchorPosMs: Double,
    syllableSync: Boolean,
    reducedMotion: Boolean,
    fontSizeSp: Float,
    alignment: String,
    backgroundVoice: Boolean,
    activeColor: Int,
    inactiveColor: Int,
    accentColor: Int,
    layoutNeedsRemeasure: Boolean,
  ) {
    val prevActive = this.isActive
    val prevPlaying = this.isPlaying
    val prevReduced = this.reducedMotion
    val prevSyllable = this.syllableSync

    this.lineText = text
    this.isActive = active
    this.isPlaying = playing
    this.syllableSync = syllableSync
    this.reducedMotion = reducedMotion
    this.fontSizeSp = fontSizeSp
    this.alignment = alignment
    this.backgroundVoice = backgroundVoice
    this.activeColor = activeColor
    this.inactiveColor = inactiveColor
    this.accentColor = accentColor

    updateTypography()

    if (contentChanged) {
      parseWordsAndTokens(text, wordsJson)
      rebuildSegmentSprings()
      layoutValid = false
      cachedWrapWidth = -1f
      cachedAlignedWidth = -1f
      val targetEmphasis = if (active) 1f else 0f
      activeEmphasisSpring.snapTo(targetEmphasis)
      anchorPositionMs = anchorPosMs.coerceAtLeast(0.0)
      lastPropPositionMs = anchorPosMs
      anchorUptimeMs = SystemClock.uptimeMillis()
    } else {
      if (prevSyllable != syllableSync) {
        ensureWordWidths()
        rebuildSegmentSprings()
      }
      if (prevSyllable != syllableSync || layoutNeedsRemeasure) {
        layoutValid = false
        cachedWrapWidth = -1f
        cachedAlignedWidth = -1f
      }
      val now = SystemClock.uptimeMillis()
      if (prevActive != active || prevPlaying != playing || prevReduced != reducedMotion) {
        if (active && !prevActive) {
          anchorPositionMs = anchorPosMs.coerceAtLeast(0.0)
          anchorUptimeMs = now
        } else if (!playing && prevPlaying) {
          anchorPositionMs = currentInterpolatedPositionMs(now)
          anchorUptimeMs = now
        } else if (playing && !prevPlaying) {
          anchorPositionMs = anchorPosMs.coerceAtLeast(0.0)
          anchorUptimeMs = now
        }
        lastPropPositionMs = anchorPosMs
      } else if (anchorPosMs != lastPropPositionMs) {
        updateAnchorPosition(anchorPosMs)
      }
    }

    val targetEmphasis = if (active) 1f else 0f
    if (reducedMotion || !animatorsEnabled() || contentChanged) {
      activeEmphasisSpring.snapTo(targetEmphasis)
    } else {
      activeEmphasisSpring.setTarget(targetEmphasis)
    }

    if (reducedMotion || !active || !animatorsEnabled()) {
      for (i in 0 until segmentSprings.size) {
        segmentSprings[i].snapTo(0f)
      }
    }

    contentDescription = text.ifEmpty {
      words.joinToString("") { w ->
        if (w.index > 0 && w.spaceBefore) " ${w.text}" else w.text
      }
    }
    ViewCompat.setStateDescription(this, if (active) "Currently singing" else null)

    invalidate()
    syncFrameLoop()
  }

  fun updateAnchorPosition(newPositionMs: Double) {
    val clean = newPositionMs.coerceAtLeast(0.0)
    lastPropPositionMs = newPositionMs
    val now = SystemClock.uptimeMillis()
    if (isActive && isPlaying && !reducedMotion && animatorsEnabled()) {
      val rendered = currentInterpolatedPositionMs(now)
      val delta = clean - rendered
      if (delta >= -150.0 && delta <= 450.0) {
        anchorPositionMs = (rendered + delta * 0.35).coerceAtLeast(0.0)
      } else {
        anchorPositionMs = clean
      }
    } else {
      anchorPositionMs = clean
    }
    anchorUptimeMs = now
    invalidate()
    syncFrameLoop()
  }

  private fun animatorsEnabled(): Boolean =
    runCatching { ValueAnimator.areAnimatorsEnabled() }.getOrDefault(true)

  private fun currentInterpolatedPositionMs(nowUptimeMs: Long): Double {
    if (!isActive || !isPlaying || reducedMotion || !animatorsEnabled()) {
      return anchorPositionMs.coerceAtLeast(0.0)
    }
    val elapsed = (nowUptimeMs - anchorUptimeMs).coerceAtLeast(0L).toDouble()
    return (anchorPositionMs + elapsed).coerceAtLeast(0.0)
  }

  private fun updateTypography() {
    val weight = if (backgroundVoice) 500 else 700
    val sizePx = TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_SP,
      fontSizeSp.coerceAtLeast(10f),
      resources.displayMetrics,
    )
    if (lastTypefaceWeight != weight) {
      lastTypefaceWeight = weight
      val tf = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        Typeface.create(Typeface.DEFAULT, weight, false)
      } else if (weight >= 600) {
        Typeface.DEFAULT_BOLD
      } else {
        Typeface.DEFAULT
      }
      textPaint.typeface = tf
      sweepPaint.typeface = tf
      glowPaint.typeface = tf
    }
    if (lastTextSizePx != sizePx) {
      lastTextSizePx = sizePx
      textPaint.textSize = sizePx
      sweepPaint.textSize = sizePx
      glowPaint.textSize = sizePx
      layoutValid = false
      cachedWrapWidth = -1f
      cachedAlignedWidth = -1f
    }
    spaceWidthPx = textPaint.measureText(" ")
    val fm = textPaint.fontMetrics
    val rawTextH = (fm.descent - fm.ascent).coerceAtLeast(1f)
    lineHeightPx = max(rawTextH * 1.15f, sizePx * 1.35f)
  }

  private fun parseWordsAndTokens(text: String, wordsJson: String) {
    val parsed = ArrayList<LyricWordItem>()
    var segCounter = 0
    if (wordsJson.isNotBlank()) {
      runCatching {
        val arr = JSONArray(wordsJson)
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          val wText = obj.optString("t", "")
          val wStart = obj.optDouble("s", 0.0)
          val wEnd = obj.optDouble("e", wStart)
          val prevText = if (parsed.isNotEmpty()) parsed[parsed.size - 1].text else ""
          val sp = when {
            i == 0 -> false
            obj.has("sp") -> obj.optBoolean("sp", true)
            else -> !(endsWithCjk(prevText) && startsWithCjk(wText))
          }
          val partsArr = obj.optJSONArray("p")
          val wordParts = ArrayList<LyricPart>()
          if (partsArr != null && partsArr.length() > 0) {
            val fullTextBuilder = StringBuilder()
            val partTexts = ArrayList<String>(partsArr.length())
            val partStarts = DoubleArray(partsArr.length())
            val partEnds = DoubleArray(partsArr.length())
            for (j in 0 until partsArr.length()) {
              val pObj = partsArr.optJSONObject(j) ?: continue
              val pt = pObj.optString("t", "")
              partTexts.add(pt)
              partStarts[j] = pObj.optDouble("s", wStart)
              partEnds[j] = pObj.optDouble("e", wEnd)
              fullTextBuilder.append(pt)
            }
            val joined = fullTextBuilder.toString()
            var charCursor = 0
            var prevMeasure = 0f
            for (j in 0 until partTexts.size) {
              val pt = partTexts[j]
              charCursor += pt.length
              val nextMeasure = textPaint.measureText(joined, 0, charCursor)
              val pw = (nextMeasure - prevMeasure).coerceAtLeast(0f)
              prevMeasure = nextMeasure
              val segIdx = if (syllableSync) segCounter++ else segCounter
              wordParts.add(
                LyricPart(
                  text = pt,
                  startMs = partStarts[j],
                  endMs = partEnds[j],
                  width = pw,
                  segmentIndex = segIdx,
                ),
              )
            }
          }
          val wSegIdx = if (syllableSync && wordParts.isNotEmpty()) {
            wordParts[0].segmentIndex
          } else {
            segCounter++
          }
          parsed.add(
            LyricWordItem(
              index = i,
              text = wText,
              startMs = wStart,
              endMs = wEnd,
              spaceBefore = sp,
              parts = wordParts,
              textWidth = textPaint.measureText(wText),
              segmentIndex = wSegIdx,
            ),
          )
        }
      }
    }

    words = parsed
    hasWordTiming = parsed.isNotEmpty()
    plainTokens = if (parsed.isEmpty()) tokenizePlainText(text) else emptyList()
  }

  private fun rebuildSegmentSprings() {
    var count = 0
    if (hasWordTiming) {
      for (w in words) {
        count += if (syllableSync && w.parts.isNotEmpty()) w.parts.size else 1
      }
    }
    val next = ArrayList<SpringScalar>(count)
    for (i in 0 until count) {
      next.add(SpringScalar(0f, stiffness = 480f, dampingRatio = 0.78f, threshold = 0.004f))
    }
    segmentSprings = next
  }

  private fun tokenizePlainText(text: String): List<String> {
    if (text.isBlank()) return emptyList()
    val tokens = ArrayList<String>()
    val sb = StringBuilder()
    var i = 0
    while (i < text.length) {
      val cp = text.codePointAt(i)
      val charCount = Character.charCount(cp)
      if (Character.isWhitespace(cp)) {
        if (sb.isNotEmpty()) {
          tokens.add(sb.toString())
          sb.setLength(0)
        }
      } else if (isCjkCodePoint(cp)) {
        if (sb.isNotEmpty()) {
          tokens.add(sb.toString())
          sb.setLength(0)
        }
        tokens.add(String(Character.toChars(cp)))
      } else {
        sb.appendCodePoint(cp)
      }
      i += charCount
    }
    if (sb.isNotEmpty()) tokens.add(sb.toString())
    return tokens
  }

  private fun ensureWordWidths() {
    if (!hasWordTiming) return
    val updated = ArrayList<LyricWordItem>(words.size)
    var segCounter = 0
    for (w in words) {
      val newParts = if (w.parts.isNotEmpty()) {
        val joined = w.parts.joinToString("") { it.text }
        var cursor = 0
        var prevM = 0f
        w.parts.map { part ->
          cursor += part.text.length
          val nextM = textPaint.measureText(joined, 0, cursor)
          val pw = (nextM - prevM).coerceAtLeast(0f)
          prevM = nextM
          val segIdx = if (syllableSync) segCounter++ else segCounter
          part.copy(width = pw, segmentIndex = segIdx)
        }
      } else {
        emptyList()
      }
      val wSegIdx = if (syllableSync && newParts.isNotEmpty()) {
        newParts[0].segmentIndex
      } else {
        segCounter++
      }
      updated.add(
        w.copy(
          textWidth = textPaint.measureText(w.text),
          parts = newParts,
          segmentIndex = wSegIdx,
        ),
      )
    }
    words = updated
  }

  private fun ensureWrappedLayout(availWidthPx: Float) {
    val wrapWidth = if (availWidthPx == Float.MAX_VALUE) {
      Float.MAX_VALUE
    } else {
      (availWidthPx - sidePad * 2f).coerceAtLeast(1f)
    }
    if (layoutValid && abs(cachedWrapWidth - wrapWidth) <= 0.5f) return
    layoutValid = true
    cachedWrapWidth = wrapWidth
    cachedAlignedWidth = -1f
    ensureWordWidths()

    val fm = textPaint.fontMetrics
    val rawTextH = (fm.descent - fm.ascent).coerceAtLeast(1f)
    val lineAscentOffset = (lineHeightPx - rawTextH) * 0.5f - fm.ascent
    val outLines = ArrayList<VisualLine>()
    var maxW = 0f

    if (hasWordTiming) {
      // Group non-CJK unspaced suffixes (like "'re", ",", "!") with their preceding word.
      val clusters = ArrayList<ArrayList<LyricWordItem>>()
      for (w in words) {
        val prevCluster = clusters.lastOrNull()
        val prevWord = prevCluster?.lastOrNull()
        val attachToPrev =
          prevWord != null &&
            !w.spaceBefore &&
            !(endsWithCjk(prevWord.text) && startsWithCjk(w.text))
        if (attachToPrev) {
          prevCluster!!.add(w)
        } else {
          clusters.add(ArrayList<LyricWordItem>(2).apply { add(w) })
        }
      }

      var curLinePlaced = ArrayList<PlacedWord>()
      var curWidth = 0f

      fun flushWordLine() {
        val row = outLines.size
        val topY = topPad + row * lineHeightPx
        val baselineY = topY + lineAscentOffset
        val bottomY = topY + lineHeightPx
        outLines.add(
          VisualLine(
            words = curLinePlaced,
            plainText = "",
            totalWidth = curWidth,
            lineStartX = sidePad,
            topY = topY,
            baselineY = baselineY,
            bottomY = bottomY,
          ),
        )
        maxW = max(maxW, curWidth)
        curLinePlaced = ArrayList()
        curWidth = 0f
      }

      for (cluster in clusters) {
        var clusterWidth = 0f
        for (k in cluster.indices) {
          val w = cluster[k]
          if (k > 0 && w.spaceBefore) clusterWidth += spaceWidthPx
          clusterWidth += w.textWidth
        }
        val leadingGap = if (curLinePlaced.isNotEmpty() && cluster[0].spaceBefore) spaceWidthPx else 0f
        if (curLinePlaced.isNotEmpty() && curWidth + leadingGap + clusterWidth > wrapWidth) {
          flushWordLine()
        }
        val gap = if (curLinePlaced.isNotEmpty() && cluster[0].spaceBefore) spaceWidthPx else 0f
        curWidth += gap
        for (k in cluster.indices) {
          val w = cluster[k]
          if (k > 0 && w.spaceBefore) curWidth += spaceWidthPx
          val partOffsets = if (w.parts.isNotEmpty()) {
            val offsets = FloatArray(w.parts.size)
            var acc = 0f
            for (pIdx in w.parts.indices) {
              offsets[pIdx] = acc
              acc += w.parts[pIdx].width
            }
            offsets
          } else {
            FloatArray(0)
          }
          curLinePlaced.add(
            PlacedWord(
              word = w,
              rawX = curWidth,
              x = curWidth,
              width = w.textWidth,
              partOffsets = partOffsets,
            ),
          )
          curWidth += w.textWidth
        }
      }
      if (curLinePlaced.isNotEmpty()) {
        flushWordLine()
      }
    } else if (plainTokens.isNotEmpty()) {
      val lineBuilder = StringBuilder()
      var curWidth = 0f

      fun flushPlainLine() {
        val row = outLines.size
        val topY = topPad + row * lineHeightPx
        val baselineY = topY + lineAscentOffset
        val bottomY = topY + lineHeightPx
        val lineStr = lineBuilder.toString()
        val measured = textPaint.measureText(lineStr)
        outLines.add(
          VisualLine(
            words = emptyList(),
            plainText = lineStr,
            totalWidth = measured,
            lineStartX = sidePad,
            topY = topY,
            baselineY = baselineY,
            bottomY = bottomY,
          ),
        )
        maxW = max(maxW, measured)
        lineBuilder.setLength(0)
        curWidth = 0f
      }

      var prevToken = ""
      for (tok in plainTokens) {
        val needsSpace =
          lineBuilder.isNotEmpty() && !(endsWithCjk(prevToken) && startsWithCjk(tok))
        val tokWidth = textPaint.measureText(tok)
        val gap = if (needsSpace) spaceWidthPx else 0f
        if (lineBuilder.isNotEmpty() && curWidth + gap + tokWidth > wrapWidth) {
          flushPlainLine()
        }
        val useSpace =
          lineBuilder.isNotEmpty() && !(endsWithCjk(prevToken) && startsWithCjk(tok))
        if (useSpace) {
          lineBuilder.append(' ')
          curWidth += spaceWidthPx
        }
        lineBuilder.append(tok)
        curWidth += tokWidth
        prevToken = tok
      }
      if (lineBuilder.isNotEmpty()) {
        flushPlainLine()
      }
    }

    visualLines = outLines
    maxVisualLineWidth = maxW
    totalContentHeight = if (outLines.isEmpty()) {
      0f
    } else {
      topPad + outLines.size * lineHeightPx + bottomPad
    }
  }

  private fun applyAlignment(targetWidthPx: Float) {
    if (visualLines.isEmpty()) return
    if (abs(cachedAlignedWidth - targetWidthPx) <= 0.5f) return
    cachedAlignedWidth = targetWidthPx
    val contentAreaWidth = (targetWidthPx - sidePad * 2f).coerceAtLeast(0f)
    visualLines = visualLines.map { line ->
      val offset = when (alignment) {
        "center" -> sidePad + (contentAreaWidth - line.totalWidth) * 0.5f
        "end" -> sidePad + (contentAreaWidth - line.totalWidth)
        else -> sidePad
      }
      val shiftedWords = line.words.map { pw -> pw.copy(x = offset + pw.rawX) }
      line.copy(words = shiftedWords, lineStartX = offset)
    }
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val widthMode = MeasureSpec.getMode(widthMeasureSpec)
    val widthSize = MeasureSpec.getSize(widthMeasureSpec)
    val heightMode = MeasureSpec.getMode(heightMeasureSpec)
    val heightSize = MeasureSpec.getSize(heightMeasureSpec)

    val maxAvailWidth = if (widthMode == MeasureSpec.UNSPECIFIED) {
      Float.MAX_VALUE
    } else {
      widthSize.toFloat().coerceAtLeast(1f)
    }
    ensureWrappedLayout(maxAvailWidth)

    val desiredW = ceil((maxVisualLineWidth + sidePad * 2f).toDouble()).toInt().coerceAtLeast(0)
    val measuredW = when (widthMode) {
      MeasureSpec.EXACTLY -> widthSize
      MeasureSpec.AT_MOST -> min(desiredW, widthSize)
      else -> desiredW
    }
    val desiredH = ceil(totalContentHeight.toDouble()).toInt().coerceAtLeast(0)
    val measuredH = when (heightMode) {
      MeasureSpec.EXACTLY -> heightSize
      MeasureSpec.AT_MOST -> min(desiredH, heightSize)
      else -> desiredH
    }
    applyAlignment(measuredW.toFloat())
    setMeasuredDimension(measuredW, measuredH)
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    val w = (right - left).toFloat()
    if (w > 0f) {
      ensureWrappedLayout(w)
      applyAlignment(w)
    }
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    if (w > 0 && w != oldw) {
      ensureWrappedLayout(w.toFloat())
      applyAlignment(w.toFloat())
    }
  }

  private fun needsFrame(): Boolean {
    if (!isEffectivelyVisible || reducedMotion || !animatorsEnabled()) return false
    if (isActive && isPlaying) return true
    if (!activeEmphasisSpring.isSettled) return true
    for (i in 0 until segmentSprings.size) {
      if (!segmentSprings[i].isSettled) return true
    }
    return false
  }

  private fun syncFrameLoop() {
    if (needsFrame()) {
      if (!frameScheduled) {
        frameScheduled = true
        lastFrameNanos = 0L
        choreographer.postFrameCallback(frameCallback)
      }
    } else {
      stopFrameLoop()
    }
  }

  private fun stopFrameLoop() {
    if (frameScheduled) {
      choreographer.removeFrameCallback(frameCallback)
      frameScheduled = false
    }
    lastFrameNanos = 0L
  }

  private fun onFrame(nanos: Long) {
    if (!isEffectivelyVisible || reducedMotion || !animatorsEnabled()) {
      lastFrameNanos = 0L
      return
    }
    val dtSec = if (lastFrameNanos == 0L) {
      0.016f
    } else {
      ((nanos - lastFrameNanos) / 1_000_000_000f).coerceIn(0.001f, 0.05f)
    }
    lastFrameNanos = nanos

    activeEmphasisSpring.step(dtSec)
    val posMs = currentInterpolatedPositionMs(SystemClock.uptimeMillis())
    if (hasWordTiming && segmentSprings.isNotEmpty()) {
      for (w in words) {
        if (syllableSync && w.parts.isNotEmpty()) {
          for (p in w.parts) {
            val prog = computeSegmentProgress(p.startMs, p.endMs, posMs)
            val targetLift = if (isActive && prog > 0f && prog < 1f) 1f else 0f
            val spring = segmentSprings.getOrNull(p.segmentIndex) ?: continue
            spring.setTarget(targetLift)
            spring.step(dtSec)
          }
        } else {
          val prog = computeSegmentProgress(w.startMs, w.endMs, posMs)
          val targetLift = if (isActive && prog > 0f && prog < 1f) 1f else 0f
          val spring = segmentSprings.getOrNull(w.segmentIndex) ?: continue
          spring.setTarget(targetLift)
          spring.step(dtSec)
        }
      }
    }

    invalidate()
    if (needsFrame()) {
      frameScheduled = true
      choreographer.postFrameCallback(frameCallback)
    } else {
      lastFrameNanos = 0L
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    windowVisible = windowVisibility == VISIBLE
    syncFrameLoop()
  }

  override fun onDetachedFromWindow() {
    attached = false
    stopFrameLoop()
    super.onDetachedFromWindow()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    val now = SystemClock.uptimeMillis()
    val nextVisible = visibility == VISIBLE
    if (windowVisible && !nextVisible) {
      anchorPositionMs = currentInterpolatedPositionMs(now)
      anchorUptimeMs = now
    } else if (!windowVisible && nextVisible) {
      anchorUptimeMs = now
    }
    windowVisible = nextVisible
    invalidate()
    syncFrameLoop()
  }

  override fun onVisibilityChanged(changedView: View, visibility: Int) {
    super.onVisibilityChanged(changedView, visibility)
    syncFrameLoop()
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!hasTapListener || onWordTap == null) return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        tapCandidate = true
        return true
      }
      MotionEvent.ACTION_MOVE -> {
        if (!tapCandidate) return false
        if (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop) {
          tapCandidate = false
          return false
        }
        return true
      }
      MotionEvent.ACTION_UP -> {
        val wasCandidate = tapCandidate
        tapCandidate = false
        if (
          wasCandidate &&
          abs(event.x - downX) <= touchSlop &&
          abs(event.y - downY) <= touchSlop
        ) {
          val tappedMs = resolveTapStartMs(event.x, event.y)
          onWordTap?.invoke(tappedMs)
          performClick()
          return true
        }
        return false
      }
      MotionEvent.ACTION_CANCEL -> {
        tapCandidate = false
        return false
      }
    }
    return false
  }

  override fun performClick(): Boolean {
    super.performClick()
    return true
  }

  private fun resolveTapStartMs(x: Float, y: Float): Double {
    if (!hasWordTiming || visualLines.isEmpty()) return 0.0
    var targetLine: VisualLine? = null
    var bestLineDist = Float.MAX_VALUE
    for (line in visualLines) {
      if (line.words.isEmpty()) continue
      val dist = when {
        y < line.topY -> line.topY - y
        y > line.bottomY -> y - line.bottomY
        else -> 0f
      }
      if (dist < bestLineDist) {
        bestLineDist = dist
        targetLine = line
      }
    }
    val line = targetLine ?: return words[0].startMs
    var bestWord: PlacedWord = line.words[0]
    var bestWordDist = Float.MAX_VALUE
    val hitPad = spaceWidthPx * 0.5f
    for (pw in line.words) {
      val left = pw.x - hitPad
      val right = pw.x + pw.width + hitPad
      val dist = when {
        x < left -> left - x
        x > right -> x - right
        else -> 0f
      }
      if (dist == 0f) {
        val centerDist = abs(x - (pw.x + pw.width * 0.5f))
        if (bestWordDist > 0f || centerDist < abs(x - (bestWord.x + bestWord.width * 0.5f))) {
          bestWord = pw
          bestWordDist = 0f
        }
      } else if (dist < bestWordDist) {
        bestWordDist = dist
        bestWord = pw
      }
    }
    return bestWord.word.startMs
  }

  private fun ensureSweepShader(color: Int) {
    if (sweepShader != null && cachedSweepColor == color) return
    cachedSweepColor = color
    sweepShader = LinearGradient(
      0f,
      0f,
      featherPx,
      0f,
      color,
      color and 0x00FFFFFF,
      Shader.TileMode.CLAMP,
    )
  }

  private fun computeSegmentProgress(startMs: Double, endMs: Double, posMs: Double): Float {
    val span = endMs - startMs
    if (span <= 0.0) return if (posMs >= startMs) 1f else 0f
    return ((posMs - startMs) / span).toFloat().coerceIn(0f, 1f)
  }

  private fun scaleAlpha(color: Int, factor: Float): Int {
    if (factor >= 0.999f) return color
    val a = (Color.alpha(color) * factor).roundToInt().coerceIn(0, 255)
    return (color and 0x00FFFFFF) or (a shl 24)
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val w = width.toFloat()
    val h = height.toFloat()
    if (w <= 1f || h <= 1f) return
    if (!layoutValid) {
      ensureWrappedLayout(w)
    }
    if (cachedAlignedWidth < 0f) {
      applyAlignment(w)
    }
    if (visualLines.isEmpty()) return

    val posMs = currentInterpolatedPositionMs(SystemClock.uptimeMillis())
    val emphasis = if (reducedMotion) {
      if (isActive) 1f else 0f
    } else {
      activeEmphasisSpring.value.coerceIn(0f, 1f)
    }

    val voiceScale = if (backgroundVoice) 0.86f else 1.0f
    val effActiveColor = scaleAlpha(activeColor, voiceScale)
    val effInactiveColor = scaleAlpha(inactiveColor, voiceScale)
    val effAccentColor = accentColor

    val lineScale = if (reducedMotion) 1f else 1f + 0.02f * emphasis
    val pivotX = when (alignment) {
      "center" -> w * 0.5f
      "end" -> w
      else -> 0f
    }
    val pivotY = h * 0.5f
    val saveCount = if (abs(lineScale - 1f) > 0.0005f) {
      canvas.save().also { canvas.scale(lineScale, lineScale, pivotX, pivotY) }
    } else {
      -1
    }

    if (!hasWordTiming) {
      val blended = ColorUtils.blendARGB(effInactiveColor, effActiveColor, emphasis)
      textPaint.color = blended
      for (line in visualLines) {
        canvas.drawText(line.plainText, line.lineStartX, line.baselineY, textPaint)
      }
      if (saveCount >= 0) canvas.restoreToCount(saveCount)
      return
    }

    for (line in visualLines) {
      for (pw in line.words) {
        val word = pw.word
        if (!isActive) {
          val color = if (emphasis > 0.01f) {
            ColorUtils.blendARGB(effInactiveColor, effActiveColor, emphasis)
          } else {
            effInactiveColor
          }
          textPaint.color = color
          canvas.drawText(word.text, pw.x, line.baselineY, textPaint)
          continue
        }

        if (syllableSync && word.parts.isNotEmpty()) {
          for (pIdx in word.parts.indices) {
            val part = word.parts[pIdx]
            val partX = pw.x + pw.partOffsets[pIdx]
            val prog = computeSegmentProgress(part.startMs, part.endMs, posMs)
            val lift = if (reducedMotion) {
              0f
            } else {
              segmentSprings.getOrNull(part.segmentIndex)?.value?.coerceIn(0f, 1f) ?: 0f
            }
            drawKaraokeSegment(
              canvas = canvas,
              segText = part.text,
              segX = partX,
              baselineY = line.baselineY,
              segWidth = part.width,
              startMs = part.startMs,
              posMs = posMs,
              progress = prog,
              lift = lift,
              activeColor = effActiveColor,
              inactiveColor = effInactiveColor,
              accentColor = effAccentColor,
            )
          }
        } else {
          val prog = computeSegmentProgress(word.startMs, word.endMs, posMs)
          val lift = if (reducedMotion) {
            0f
          } else {
            segmentSprings.getOrNull(word.segmentIndex)?.value?.coerceIn(0f, 1f) ?: 0f
          }
          drawKaraokeSegment(
            canvas = canvas,
            segText = word.text,
            segX = pw.x,
            baselineY = line.baselineY,
            segWidth = pw.width,
            startMs = word.startMs,
            posMs = posMs,
            progress = prog,
            lift = lift,
            activeColor = effActiveColor,
            inactiveColor = effInactiveColor,
            accentColor = effAccentColor,
          )
        }
      }
    }

    if (saveCount >= 0) {
      canvas.restoreToCount(saveCount)
    }
  }

  private fun drawKaraokeSegment(
    canvas: Canvas,
    segText: String,
    segX: Float,
    baselineY: Float,
    segWidth: Float,
    startMs: Double,
    posMs: Double,
    progress: Float,
    lift: Float,
    activeColor: Int,
    inactiveColor: Int,
    accentColor: Int,
  ) {
    if (segText.isEmpty()) return

    if (reducedMotion) {
      val highlighted = posMs >= startMs
      textPaint.color = if (highlighted) activeColor else inactiveColor
      canvas.drawText(segText, segX, baselineY, textPaint)
      return
    }

    val drawY = baselineY - maxLiftPx * lift
    if (lift > 0.02f) {
      glowPaint.color = GraceUIKitHelpers.withAlpha(accentColor, 0.18f * lift)
      glowPaint.setShadowLayer(
        dp(9f),
        0f,
        0f,
        GraceUIKitHelpers.withAlpha(accentColor, 0.44f * lift),
      )
      canvas.drawText(segText, segX, drawY, glowPaint)
    }

    if (progress <= 0.001f) {
      textPaint.color = inactiveColor
      canvas.drawText(segText, segX, drawY, textPaint)
      return
    }

    if (progress >= 0.999f) {
      textPaint.color = activeColor
      canvas.drawText(segText, segX, drawY, textPaint)
      return
    }

    // Draw unsung base text, then feathered left-to-right LinearGradient karaoke fill sweep.
    textPaint.color = inactiveColor
    canvas.drawText(segText, segX, drawY, textPaint)

    ensureSweepShader(activeColor)
    val gradStart = (segX - featherPx) + progress * (segWidth + featherPx)
    shaderMatrix.setTranslate(gradStart, 0f)
    sweepShader?.setLocalMatrix(shaderMatrix)
    sweepPaint.shader = sweepShader
    canvas.drawText(segText, segX, drawY, sweepPaint)
  }

  private fun isCjkCodePoint(cp: Int): Boolean {
    return (cp in 0x3040..0x30FF) ||
      (cp in 0x3400..0x4DBF) ||
      (cp in 0x4E00..0x9FFF) ||
      (cp in 0xAC00..0xD7AF)
  }

  private fun startsWithCjk(text: String): Boolean {
    if (text.isEmpty()) return false
    return isCjkCodePoint(text.codePointAt(0))
  }

  private fun endsWithCjk(text: String): Boolean {
    if (text.isEmpty()) return false
    return isCjkCodePoint(text.codePointBefore(text.length))
  }
}
