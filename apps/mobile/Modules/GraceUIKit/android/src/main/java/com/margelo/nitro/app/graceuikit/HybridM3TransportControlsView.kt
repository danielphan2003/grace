package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.view.Choreographer
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import com.google.android.material.R as MaterialR
import com.google.android.material.color.MaterialColors
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Genuine Material 3 Expressive connected transport controls (Previous / Play-Pause / Next)
 * modeled after mpvRx's `AudioPlayerControls.kt`:
 * - Pressing any button dynamically expands its width while squishing its neighbor(s) via bouncy springs.
 * - Play/Pause morphs between a full pill (paused), expressive squircle (playing), and tight squircle (pressed).
 * - Previous/Next morph from full pills to 16dp squircles on press with subtle press scale.
 * - Play/Pause icon crossfades with scale, and shows an animated indeterminate spinner while buffering.
 */
class HybridM3TransportControlsView
private constructor(
  override val nativeState: ViewState,
  private val group: ExpressiveTransportGroup,
) : HybridM3TransportControlsViewSpec(), NativeView, ViewOperations by nativeState, ThemeRefreshable {

  private var onPrevious: Callback<() -> Unit>? = null
  private var onPlayPause: Callback<() -> Unit>? = null
  private var onNext: Callback<() -> Unit>? = null
  private var appliedPaletteGen: Int = -1
  private var dirty = true

  override var isPlaying: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var isBuffering: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var canPrevious: Boolean = true
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var canNext: Boolean = true
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var compact: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  init {
    nativeState.bind(this)
    group.onPrevClick = { onPrevious?.callAndForget() }
    group.onPlayClick = { onPlayPause?.callAndForget() }
    group.onNextClick = { onNext?.callAndForget() }
    GraceUIKitHelpers.registerThemeListener(this)
  }

  override fun setOnPrevious(listener: Callback<() -> Unit>?) {
    onPrevious = listener
  }

  override fun setOnPlayPause(listener: Callback<() -> Unit>?) {
    onPlayPause = listener
  }

  override fun setOnNext(listener: Callback<() -> Unit>?) {
    onNext = listener
  }

  override fun refreshTheme() {
    dirty = true
    applyNow()
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    applyNow()
  }

  private fun applyNow() {
    val paletteGen = GraceUIKitHelpers.paletteGeneration
    if (!dirty && appliedPaletteGen == paletteGen) return
    dirty = false
    if (appliedPaletteGen != paletteGen) {
      group.refreshPalette()
      appliedPaletteGen = paletteGen
    }
    group.configure(
      playing = isPlaying,
      buffering = isBuffering,
      prevEnabled = canPrevious,
      nextEnabled = canNext,
      compact = compact,
    )
  }

  companion object : HybridM3TransportControlsViewSpec.Companion {
    override fun constructor(): HybridM3TransportControlsView {
      val group = ExpressiveTransportGroup(GraceUIKitHelpers.themedContext())
      return HybridM3TransportControlsView(ViewState(group), group)
    }
  }
}

private const val GLYPH_PREV = "\ue045"
private const val GLYPH_PLAY = "\ue037"
private const val GLYPH_PAUSE = "\ue034"
private const val GLYPH_NEXT = "\ue044"

private class ExpressiveTransportGroup(context: Context) : ViewGroup(context) {
  var onPrevClick: (() -> Unit)? = null
  var onPlayClick: (() -> Unit)? = null
  var onNextClick: (() -> Unit)? = null

  private val density = context.resources.displayMetrics.density
  private fun dp(v: Float): Float = v * density

  private var isPlaying = false
  private var isBuffering = false
  private var prevEnabled = true
  private var nextEnabled = true
  private var compact = false

  private var prevPressed = false
  private var playPressed = false
  private var nextPressed = false

  // Palette
  private var primaryColor = Color.WHITE
  private var onPrimaryColor = Color.BLACK
  private var secondaryContainer = Color.DKGRAY
  private var onSecondaryContainer = Color.WHITE

  // Weight springs (matching mpvRx: sideWeight = 68, playWeight = 104, squishRatio = 0.15)
  private val prevWeightSpring = SpringScalar(68f, stiffness = 560f, dampingRatio = 0.54f, threshold = 0.08f)
  private val playWeightSpring = SpringScalar(104f, stiffness = 560f, dampingRatio = 0.54f, threshold = 0.08f)
  private val nextWeightSpring = SpringScalar(68f, stiffness = 560f, dampingRatio = 0.54f, threshold = 0.08f)

  // Corner radius springs (dp)
  private val prevCornerSpring = SpringScalar(36f, stiffness = 540f, dampingRatio = 0.52f, threshold = 0.08f)
  private val playCornerSpring = SpringScalar(36f, stiffness = 540f, dampingRatio = 0.52f, threshold = 0.08f)
  private val nextCornerSpring = SpringScalar(36f, stiffness = 540f, dampingRatio = 0.52f, threshold = 0.08f)

  // Press scale springs
  private val prevScaleSpring = SpringScalar(1f, stiffness = 700f, dampingRatio = 0.85f, threshold = 0.002f)
  private val playScaleSpring = SpringScalar(1f, stiffness = 700f, dampingRatio = 0.85f, threshold = 0.002f)
  private val nextScaleSpring = SpringScalar(1f, stiffness = 700f, dampingRatio = 0.85f, threshold = 0.002f)

  // Play <-> Pause icon morph progress (0 = play, 1 = pause)
  private val playIconMorphSpring = SpringScalar(0f, stiffness = 700f, dampingRatio = 0.92f, threshold = 0.005f)
  private var bufferAngleDeg = 0f

  private val prevButton: ExpressiveControlButton
  private val playButton: ExpressiveControlButton
  private val nextButton: ExpressiveControlButton

  private val glass = GraceGlassSurface(this) { configureGlass(this) }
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
    clipChildren = false
    clipToPadding = false
    prevButton = ExpressiveControlButton(context, isPrimary = false).apply {
      contentDescription = "Previous track"
      onPressChanged = { pressed ->
        if (prevPressed != pressed) {
          prevPressed = pressed
          updateSpringTargets()
        }
      }
      setOnClickListener {
        if (prevEnabled) onPrevClick?.invoke()
      }
    }
    playButton = ExpressiveControlButton(context, isPrimary = true).apply {
      contentDescription = "Play"
      elevation = dp(4f)
      onPressChanged = { pressed ->
        if (playPressed != pressed) {
          playPressed = pressed
          updateSpringTargets()
        }
      }
      setOnClickListener {
        onPlayClick?.invoke()
      }
    }
    nextButton = ExpressiveControlButton(context, isPrimary = false).apply {
      contentDescription = "Next track"
      onPressChanged = { pressed ->
        if (nextPressed != pressed) {
          nextPressed = pressed
          updateSpringTargets()
        }
      }
      setOnClickListener {
        if (nextEnabled) onNextClick?.invoke()
      }
    }
    addView(prevButton)
    addView(playButton)
    addView(nextButton)
    refreshPalette()
  }

  fun refreshPalette() {
    val p = GraceUIKitHelpers.activePalette
    val isDark = p?.dark ?: GraceUIKitHelpers.resolvedDark()
    primaryColor = p?.primary ?: MaterialColors.getColor(context, androidx.appcompat.R.attr.colorPrimary, Color.WHITE)
    onPrimaryColor = p?.onPrimary ?: MaterialColors.getColor(context, MaterialR.attr.colorOnPrimary, Color.BLACK)
    secondaryContainer = p?.secondaryContainer
      ?: MaterialColors.getColor(context, MaterialR.attr.colorSecondaryContainer, Color.DKGRAY)
    onSecondaryContainer = p?.onSecondaryContainer
      ?: MaterialColors.getColor(context, MaterialR.attr.colorOnSecondaryContainer, Color.WHITE)
    prevButton.setTonalStroke(onSecondaryContainer, isDark)
    nextButton.setTonalStroke(onSecondaryContainer, isDark)
    applyVisuals()
  }

  fun configure(
    playing: Boolean,
    buffering: Boolean,
    prevEnabled: Boolean,
    nextEnabled: Boolean,
    compact: Boolean,
  ) {
    this.isPlaying = playing
    this.isBuffering = buffering
    this.prevEnabled = prevEnabled
    this.nextEnabled = nextEnabled
    this.compact = compact

    prevButton.isEnabled = prevEnabled
    nextButton.isEnabled = nextEnabled
    playButton.contentDescription = when {
      buffering -> "Buffering, tap to pause"
      playing -> "Pause"
      else -> "Play"
    }
    if (!prevEnabled) prevPressed = false
    if (!nextEnabled) nextPressed = false

    updateSpringTargets()
  }

  private fun restingPillRadiusDp(): Float {
    val hDp = if (height > 0) height / density else if (compact) 62f else 72f
    return hDp / 2f
  }

  private fun updateSpringTargets() {
    val sideWeight = if (compact) 58f else 68f
    val playWeight = if (compact) 86f else 104f
    val squishRatio = 0.15f

    val targetPrevW = when {
      prevPressed && prevEnabled -> sideWeight * (1f + squishRatio)
      playPressed -> sideWeight - (playWeight * squishRatio * 0.5f)
      else -> sideWeight
    }
    val targetPlayW = when {
      playPressed -> playWeight * (1f + squishRatio)
      prevPressed && prevEnabled -> playWeight - (sideWeight * squishRatio)
      nextPressed && nextEnabled -> playWeight - (sideWeight * squishRatio)
      else -> playWeight
    }
    val targetNextW = when {
      nextPressed && nextEnabled -> sideWeight * (1f + squishRatio)
      playPressed -> sideWeight - (playWeight * squishRatio * 0.5f)
      else -> sideWeight
    }

    prevWeightSpring.setTarget(targetPrevW)
    playWeightSpring.setTarget(targetPlayW)
    nextWeightSpring.setTarget(targetNextW)

    val pillDp = restingPillRadiusDp()
    prevCornerSpring.setTarget(if (prevPressed && prevEnabled) 16f else pillDp)
    nextCornerSpring.setTarget(if (nextPressed && nextEnabled) 16f else pillDp)
    playCornerSpring.setTarget(
      when {
        playPressed -> 14f
        isPlaying -> if (compact) 18f else 22f
        else -> pillDp
      },
    )

    prevScaleSpring.setTarget(if (prevPressed && prevEnabled) 0.975f else 1f)
    playScaleSpring.setTarget(if (playPressed) 0.975f else 1f)
    nextScaleSpring.setTarget(if (nextPressed && nextEnabled) 0.975f else 1f)
    playIconMorphSpring.setTarget(if (isPlaying) 1f else 0f)

    applyVisuals()
    ensureFrameLoop()
  }

  private fun applyVisuals() {
    val sideDisabledBg = GraceUIKitHelpers.withAlpha(secondaryContainer, 0.38f)
    val sideRipple = GraceUIKitHelpers.withAlpha(onSecondaryContainer, 0.14f)
    val playRipple = GraceUIKitHelpers.withAlpha(onPrimaryColor, 0.18f)

    val prevFg = GraceUIKitHelpers.withAlpha(onSecondaryContainer, if (prevEnabled) 1f else 0.38f)
    val nextFg = GraceUIKitHelpers.withAlpha(onSecondaryContainer, if (nextEnabled) 1f else 0.38f)

    val sideIconDp = if (compact) 26f else 30f
    val playIconDp = if (compact) 30f else 34f

    updateSideButton(prevButton, prevEnabled, prevCornerSpring, GLYPH_PREV, prevFg, sideDisabledBg, sideRipple, sideIconDp)
    playButton.updateVisual(
      bgColor = primaryColor,
      rippleColor = playRipple,
      cornerPx = dp(playCornerSpring.value),
      glyphPrimary = GLYPH_PLAY,
      glyphSecondary = GLYPH_PAUSE,
      morph = playIconMorphSpring.value.coerceIn(0f, 1f),
      iconColor = onPrimaryColor,
      iconSizePx = dp(playIconDp),
      buffering = isBuffering,
      bufferAngleDeg = bufferAngleDeg,
    )
    updateSideButton(nextButton, nextEnabled, nextCornerSpring, GLYPH_NEXT, nextFg, sideDisabledBg, sideRipple, sideIconDp)

    prevButton.scaleX = prevScaleSpring.value
    prevButton.scaleY = prevScaleSpring.value
    playButton.scaleX = playScaleSpring.value
    playButton.scaleY = playScaleSpring.value
    nextButton.scaleX = nextScaleSpring.value
    nextButton.scaleY = nextScaleSpring.value
    invalidate()
  }

  private fun updateSideButton(
    button: ExpressiveControlButton,
    enabled: Boolean,
    cornerSpring: SpringScalar,
    glyph: String,
    foreground: Int,
    sideDisabledBg: Int,
    sideRipple: Int,
    sideIconDp: Float,
  ) {
    button.updateVisual(
      bgColor = if (enabled) secondaryContainer else sideDisabledBg,
      rippleColor = sideRipple,
      cornerPx = dp(cornerSpring.value),
      glyphPrimary = glyph,
      glyphSecondary = null,
      morph = 0f,
      iconColor = foreground,
      iconSizePx = dp(sideIconDp),
      buffering = false,
      bufferAngleDeg = 0f,
    )
  }

  private fun configureGlass(geometry: GlassGeometry) {
    val dark = GraceUIKitHelpers.activePalette?.dark ?: GraceUIKitHelpers.resolvedDark()
    val side = if (dark) 0.83f else 0.78f
    prevButton.addLens(geometry, 0, secondaryContainer, side)
    playButton.addLens(geometry, 1, primaryColor, 0.86f, merge(prevButton, playButton))
    nextButton.addLens(geometry, 2, secondaryContainer, side, merge(playButton, nextButton))
  }

  // The width springs already displace neighboring buttons. Bridge just the
  // pressed pair. A smooth union spans a gap when its radius exceeds twice the gap.
  private fun merge(a: View, b: View): Float {
    if (!a.isEnabled || !b.isEnabled) return 0f
    val amount = ((1f - min(a.scaleX, b.scaleX)) / 0.025f).coerceIn(0f, 1f)
    val gap = b.left - a.right + (a.width * (1f - a.scaleX) + b.width * (1f - b.scaleX)) / 2f
    return (2f * gap + dp(5f)) * amount
  }

  override fun dispatchDraw(canvas: Canvas) {
    if (!glass.draw(canvas)) {
      prevButton.drawContainer(canvas)
      playButton.drawContainer(canvas)
      nextButton.drawContainer(canvas)
    }
    super.dispatchDraw(canvas)
  }

  private fun layoutButtons(w: Int, h: Int) {
    if (w <= 0 || h <= 0) return
    val gap = dp(if (compact) 10f else 12f).roundToInt()
    val avail = (w - gap * 2).coerceAtLeast(3)
    val wPrev = prevWeightSpring.value.coerceAtLeast(1f)
    val wPlay = playWeightSpring.value.coerceAtLeast(1f)
    val wNext = nextWeightSpring.value.coerceAtLeast(1f)
    val sum = wPrev + wPlay + wNext

    val prevPx = (avail * (wPrev / sum)).roundToInt().coerceAtLeast(1)
    val nextPx = (avail * (wNext / sum)).roundToInt().coerceAtLeast(1)
    val playPx = (avail - prevPx - nextPx).coerceAtLeast(1)

    prevButton.measure(MeasureSpec.makeMeasureSpec(prevPx, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
    playButton.measure(MeasureSpec.makeMeasureSpec(playPx, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
    nextButton.measure(MeasureSpec.makeMeasureSpec(nextPx, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))

    prevButton.layout(0, 0, prevPx, h)
    val playLeft = prevPx + gap
    playButton.layout(playLeft, 0, playLeft + playPx, h)
    val nextLeft = playLeft + playPx + gap
    nextButton.layout(nextLeft, 0, w, h)
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val w = MeasureSpec.getSize(widthMeasureSpec)
    val h = MeasureSpec.getSize(heightMeasureSpec).takeIf { it > 0 } ?: dp(if (compact) 62f else 72f).roundToInt()
    setMeasuredDimension(w, h)
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    val w = r - l
    val h = b - t
    if (changed && h > 0) {
      val pillDp = h / density / 2f
      if (!prevPressed) prevCornerSpring.snapTo(pillDp)
      if (!nextPressed) nextCornerSpring.snapTo(pillDp)
      if (!playPressed && !isPlaying) playCornerSpring.snapTo(pillDp)
    }
    layoutButtons(w, h)
    applyVisuals()
  }

  private fun needsFrame(): Boolean {
    if (!isEffectivelyVisible) return false
    val animEnabled = ValueAnimator.areAnimatorsEnabled()
    if (!animEnabled) return false
    if (isBuffering) return true
    return !prevWeightSpring.isSettled ||
      !playWeightSpring.isSettled ||
      !nextWeightSpring.isSettled ||
      !prevCornerSpring.isSettled ||
      !playCornerSpring.isSettled ||
      !nextCornerSpring.isSettled ||
      !prevScaleSpring.isSettled ||
      !playScaleSpring.isSettled ||
      !nextScaleSpring.isSettled ||
      !playIconMorphSpring.isSettled
  }

  private fun ensureFrameLoop() {
    if (!frameScheduled && needsFrame()) {
      frameScheduled = true
      lastFrameNanos = 0L
      choreographer.postFrameCallback(frameCallback)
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
    if (!isEffectivelyVisible) {
      lastFrameNanos = 0L
      return
    }
    val dt = if (lastFrameNanos == 0L) 0.016f else ((nanos - lastFrameNanos) / 1_000_000_000f).coerceIn(0.001f, 0.05f)
    lastFrameNanos = nanos

    val weightsMoved =
      prevWeightSpring.step(dt) or playWeightSpring.step(dt) or nextWeightSpring.step(dt)
    prevCornerSpring.step(dt)
    playCornerSpring.step(dt)
    nextCornerSpring.step(dt)
    prevScaleSpring.step(dt)
    playScaleSpring.step(dt)
    nextScaleSpring.step(dt)
    playIconMorphSpring.step(dt)

    if (isBuffering) {
      bufferAngleDeg = (bufferAngleDeg + dt * 280f) % 360f
    }

    if (weightsMoved) {
      layoutButtons(width, height)
    }
    applyVisuals()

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
    ensureFrameLoop()
  }

  override fun onDetachedFromWindow() {
    attached = false
    stopFrameLoop()
    super.onDetachedFromWindow()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    windowVisible = visibility == VISIBLE
    if (windowVisible) ensureFrameLoop() else stopFrameLoop()
  }

  override fun onVisibilityChanged(changedView: View, visibility: Int) {
    super.onVisibilityChanged(changedView, visibility)
    if (isEffectivelyVisible) ensureFrameLoop() else stopFrameLoop()
  }
}

private class ExpressiveControlButton(
  context: Context,
  private val isPrimary: Boolean,
) : View(context) {
  var onPressChanged: ((Boolean) -> Unit)? = null

  private val density = context.resources.displayMetrics.density
  private fun dp(v: Float): Float = v * density

  private val bgShape = GradientDrawable().apply { shape = GradientDrawable.RECTANGLE }
  private val maskShape = GradientDrawable().apply {
    shape = GradientDrawable.RECTANGLE
    setColor(Color.WHITE)
  }
  private val rippleDrawable = RippleDrawable(ColorStateList.valueOf(Color.TRANSPARENT), null, maskShape)

  private val iconPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    typeface = GraceUIKitHelpers.iconTypeface(context)
    textAlign = Paint.Align.CENTER
  }
  private val spinnerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
  }
  private val arcRect = RectF()

  private var glyphPrimary: String = ""
  private var glyphSecondary: String? = null
  private var morph: Float = 0f
  private var iconColor: Int = Color.WHITE
  private var iconSizePx: Float = dp(28f)
  private var buffering: Boolean = false
  private var bufferAngleDeg: Float = 0f
  private var lastRippleColor: Int = Color.TRANSPARENT
  private var lastBgColor: Int = Color.TRANSPARENT
  private var lastCornerPx: Float = -1f

  init {
    isClickable = true
    isFocusable = true
    background = rippleDrawable
  }

  fun addLens(geometry: GlassGeometry, index: Int, color: Int, strength: Float, merge: Float = 0f) {
    geometry.pill(
      index, left + width / 2f, top + height / 2f, width * scaleX, height * scaleY,
      lastCornerPx * scaleX, color, if (isEnabled) strength else 0.38f, merge,
    )
  }

  fun drawContainer(canvas: Canvas) {
    val save = canvas.save()
    canvas.translate(left.toFloat(), top.toFloat())
    canvas.concat(matrix)
    bgShape.draw(canvas)
    canvas.restoreToCount(save)
  }

  fun setTonalStroke(onSecondaryContainer: Int, isDark: Boolean) {
    bgShape.setStroke(
      dp(1f).roundToInt().coerceAtLeast(1),
      GraceUIKitHelpers.withAlpha(onSecondaryContainer, if (isDark) 0.14f else 0.10f),
    )
  }

  fun updateVisual(
    bgColor: Int,
    rippleColor: Int,
    cornerPx: Float,
    glyphPrimary: String,
    glyphSecondary: String?,
    morph: Float,
    iconColor: Int,
    iconSizePx: Float,
    buffering: Boolean,
    bufferAngleDeg: Float,
  ) {
    val maxR = min(width, height).takeIf { it > 0 }?.div(2f) ?: cornerPx
    val clampedR = cornerPx.coerceIn(0f, maxR)
    if (lastCornerPx != clampedR) {
      lastCornerPx = clampedR
      bgShape.cornerRadius = clampedR
      maskShape.cornerRadius = clampedR
    }
    if (lastBgColor != bgColor) {
      lastBgColor = bgColor
      bgShape.setColor(bgColor)
    }
    if (lastRippleColor != rippleColor) {
      lastRippleColor = rippleColor
      rippleDrawable.setColor(ColorStateList.valueOf(rippleColor))
    }
    this.glyphPrimary = glyphPrimary
    this.glyphSecondary = glyphSecondary
    this.morph = morph
    this.iconColor = iconColor
    this.iconSizePx = iconSizePx
    this.buffering = buffering
    this.bufferAngleDeg = bufferAngleDeg
    invalidate()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    bgShape.setBounds(0, 0, w, h)
    if (w > 0 && h > 0 && lastCornerPx > 0f) {
      val clamped = lastCornerPx.coerceAtMost(min(w, h) / 2f)
      bgShape.cornerRadius = clamped
      maskShape.cornerRadius = clamped
    }
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!isEnabled) return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> onPressChanged?.invoke(true)
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> onPressChanged?.invoke(false)
    }
    return super.onTouchEvent(event)
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val cx = width / 2f
    val cy = height / 2f

    if (buffering && isPrimary) {
      val r = dp(13f)
      spinnerPaint.strokeWidth = dp(3.2f)
      spinnerPaint.color = GraceUIKitHelpers.withAlpha(iconColor, 0.25f)
      canvas.drawCircle(cx, cy, r, spinnerPaint)
      spinnerPaint.color = iconColor
      arcRect.set(cx - r, cy - r, cx + r, cy + r)
      canvas.drawArc(arcRect, bufferAngleDeg, 105f, false, spinnerPaint)
      return
    }

    val secondary = glyphSecondary
    if (secondary == null) {
      drawCenteredGlyph(canvas, glyphPrimary, cx, cy, iconSizePx, iconColor)
      return
    }

    // AnimatedIcon crossfade + scale matching mpvRx (enter 0.78->1, exit 1->0.78)
    val outAlpha = (1f - morph).coerceIn(0f, 1f)
    val inAlpha = morph.coerceIn(0f, 1f)
    if (outAlpha > 0.02f) {
      val scale = 0.78f + 0.22f * outAlpha
      drawCenteredGlyph(
        canvas,
        glyphPrimary,
        cx,
        cy,
        iconSizePx * scale,
        GraceUIKitHelpers.withAlpha(iconColor, outAlpha),
      )
    }
    if (inAlpha > 0.02f) {
      val scale = 0.78f + 0.22f * inAlpha
      drawCenteredGlyph(
        canvas,
        secondary,
        cx,
        cy,
        iconSizePx * scale,
        GraceUIKitHelpers.withAlpha(iconColor, inAlpha),
      )
    }
  }

  private fun drawCenteredGlyph(
    canvas: Canvas,
    glyph: String,
    cx: Float,
    cy: Float,
    sizePx: Float,
    color: Int,
  ) {
    if (glyph.isEmpty()) return
    iconPaint.textSize = sizePx
    iconPaint.color = color
    val fm = iconPaint.fontMetrics
    val baseline = cy - (fm.ascent + fm.descent) / 2f
    canvas.drawText(glyph, cx, baseline, iconPaint)
  }
}
