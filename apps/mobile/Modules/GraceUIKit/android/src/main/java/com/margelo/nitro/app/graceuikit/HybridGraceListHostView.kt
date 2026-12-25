package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.ViewTreeObserver
import android.view.animation.DecelerateInterpolator
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.ScrollView
import androidx.core.view.ScrollingView
import androidx.core.widget.NestedScrollView
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.loadingindicator.LoadingIndicator
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.hypot
import kotlin.math.roundToInt

class HybridGraceListHostView
private constructor(
  private val host: GraceListHost,
  override val nativeState: ViewState,
) : HybridGraceListHostViewSpec(), NativeView, ViewOperations by nativeState {
  init {
    nativeState.bind(this)
  }

  override var showScrollBar: Boolean by host::showScrollBar
  override var disableOverscroll: Boolean by host::disableOverscroll
  override var reorderable: Boolean by host::reorderable
  override var reorderMinIndex: Double by host::reorderMinIndex
  override var refreshEnabled: Boolean by host::refreshEnabled
  override var refreshing: Boolean by host::refreshing

  override fun setOnUserDragStart(listener: Callback<() -> Unit>?) {
    host.onUserDragStart = listener
  }

  override fun setOnReorder(listener: Callback<(Double, Double) -> Unit>?) {
    host.onReorder = listener
  }

  override fun setOnRefresh(listener: Callback<() -> Unit>?) {
    host.onRefresh = listener
  }

  companion object : HybridGraceListHostViewSpec.Companion {
    override fun constructor(): HybridGraceListHostView {
      val host = GraceListHost(AndroidHost.context)
      return HybridGraceListHostView(host, ViewState(host))
    }
  }
}

private class GraceListHost(context: Context) : FrameLayout(context), ThemeRefreshable,
  ViewTreeObserver.OnGlobalLayoutListener, ViewTreeObserver.OnScrollChangedListener {
  private var scrollable: View? = null
  private var reorder: RowReorder? = null
  private val scrollbarPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
  private var scrollbarAlpha = 0f
  private var fadeAnimator: ValueAnimator? = null
  private var lastScrollOffset = Int.MIN_VALUE
  private var userDragging = false
  private var userScrollWindowUntilMs = 0L
  private val fadeOutRunnable = Runnable { startScrollbarFadeOut() }

  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private val pillSizePx = GraceUIKitHelpers.dp(context, 44f)
  private val triggerPullPx = GraceUIKitHelpers.dp(context, 64f).toFloat()
  private val restingPullPx = GraceUIKitHelpers.dp(context, 64f).toFloat()
  private val maxPullPx = GraceUIKitHelpers.dp(context, 116f).toFloat()
  private val pullEaseOut = PathInterpolator(0.23f, 1f, 0.32f, 1f)
  private val refreshPillBg = GradientDrawable().apply { shape = GradientDrawable.OVAL }
  private var refreshPill: FrameLayout? = null
  private var refreshIndicator: LoadingIndicator? = null
  private var builtRefreshThemeGen = -1
  private var pullOffset = 0f
  private var pullAnimator: ValueAnimator? = null
  private var isPulling = false
  private var activePointerId = MotionEvent.INVALID_POINTER_ID
  private var downX = 0f
  private var downY = 0f
  private var pullStartY = 0f
  private var crossedTrigger = false
  private var awaitingRefreshAck = false
  private val refreshAckTimeoutRunnable = Runnable {
    if (awaitingRefreshAck && !refreshing && !isPulling) {
      awaitingRefreshAck = false
      animatePullTo(0f, 180L)
    }
  }

  init {
    setWillNotDraw(false)
    clipChildren = true
    clipToPadding = true
  }
  private val scrollListener = object : RecyclerView.OnScrollListener() {
    override fun onScrollStateChanged(recyclerView: RecyclerView, newState: Int) {
      when (newState) {
        RecyclerView.SCROLL_STATE_DRAGGING -> {
          userDragging = true
          userScrollWindowUntilMs = android.os.SystemClock.uptimeMillis() + 1800L
          onUserDragStart?.callAndForget()
          awakenOverlayScrollbar()
        }
        RecyclerView.SCROLL_STATE_SETTLING -> {
          userDragging = false
          if (android.os.SystemClock.uptimeMillis() <= userScrollWindowUntilMs) {
            userScrollWindowUntilMs = android.os.SystemClock.uptimeMillis() + 1200L
          }
        }
        else -> {
          userDragging = false
        }
      }
    }

    override fun onScrolled(recyclerView: RecyclerView, dx: Int, dy: Int) {
      if (dy != 0 && isUserScrollActive()) awakenOverlayScrollbar()
    }
  }

  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    when (ev.actionMasked) {
      MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE -> {
        userScrollWindowUntilMs = android.os.SystemClock.uptimeMillis() + 1800L
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        userScrollWindowUntilMs = android.os.SystemClock.uptimeMillis() + 1000L
      }
    }
    return super.dispatchTouchEvent(ev)
  }

  private fun isUserScrollActive(): Boolean =
    userDragging || android.os.SystemClock.uptimeMillis() <= userScrollWindowUntilMs

  var onUserDragStart: Callback<() -> Unit>? = null
  var onReorder: Callback<(Double, Double) -> Unit>? = null
  var onRefresh: Callback<() -> Unit>? = null
  var showScrollBar = true
    set(value) {
      if (field == value) return
      field = value
      if (!value) hideOverlayScrollbar()
      refreshTheme()
    }
  var disableOverscroll = false
    set(value) {
      if (field == value) return
      field = value
      refreshTheme()
    }
  var reorderable = false
    set(value) {
      if (field == value) return
      field = value
      bindReorder()
    }
  var reorderMinIndex = 0.0
    set(value) {
      if (field == value) return
      field = value
      bindReorder()
    }
  var refreshEnabled = false
    set(value) {
      if (field == value) return
      field = value
      if (!value) {
        isPulling = false
        awaitingRefreshAck = false
        removeCallbacks(refreshAckTimeoutRunnable)
        animatePullTo(0f, 180L)
      }
    }
  var refreshing = false
    set(value) {
      val changed = field != value
      field = value
      removeCallbacks(refreshAckTimeoutRunnable)
      val wasUserPull = isPulling || awaitingRefreshAck
      awaitingRefreshAck = false
      if (!changed) return
      if (value) {
        if (refreshEnabled && wasUserPull) {
          ensureRefreshPill()
          animatePullTo(restingPullPx, 220L)
        }
      } else if (!isPulling) {
        animatePullTo(0f, 180L)
      }
    }

  override fun onViewAdded(child: View) {
    super.onViewAdded(child)
    val pill = refreshPill
    if (pill != null && child !== pill) {
      pill.bringToFront()
    }
  }

  override fun onInterceptTouchEvent(ev: MotionEvent): Boolean {
    val view = scrollable
    if (!refreshEnabled || refreshing || view == null) {
      return super.onInterceptTouchEvent(ev)
    }
    when (ev.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        activePointerId = ev.getPointerId(0)
        downX = ev.x
        downY = ev.y
        isPulling = false
        crossedTrigger = false
      }
      MotionEvent.ACTION_MOVE -> {
        if (isPulling) return true
        val idx = ev.findPointerIndex(activePointerId)
        if (idx < 0) return false
        val dx = ev.getX(idx) - downX
        val dy = ev.getY(idx) - downY
        if (!view.canScrollVertically(-1) && dy > touchSlop && dy > abs(dx) * 1.35f) {
          pullAnimator?.cancel()
          pullAnimator = null
          removeCallbacks(refreshAckTimeoutRunnable)
          awaitingRefreshAck = false
          isPulling = true
          crossedTrigger = false
          pullStartY = ev.getY(idx) - pullOffset
          ensureRefreshPill()
          parent?.requestDisallowInterceptTouchEvent(true)
          return true
        }
      }
      MotionEvent.ACTION_POINTER_UP -> {
        onSecondaryPointerUp(ev)
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        isPulling = false
        activePointerId = MotionEvent.INVALID_POINTER_ID
      }
    }
    return super.onInterceptTouchEvent(ev)
  }

  override fun onTouchEvent(ev: MotionEvent): Boolean {
    if (!isPulling) return super.onTouchEvent(ev)
    when (ev.actionMasked) {
      MotionEvent.ACTION_MOVE -> {
        val idx = ev.findPointerIndex(activePointerId)
        if (idx < 0) return true
        val rawDy = (ev.getY(idx) - pullStartY).coerceAtLeast(0f)
        val damped = maxPullPx * (1f - exp((-rawDy / (maxPullPx * 1.15f)).toDouble()).toFloat())
        if (!crossedTrigger && damped >= triggerPullPx) {
          crossedTrigger = true
          performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
        } else if (crossedTrigger && damped < triggerPullPx * 0.85f) {
          crossedTrigger = false
        }
        pullOffset = damped
        applyPullVisuals()
        return true
      }
      MotionEvent.ACTION_POINTER_UP -> {
        onSecondaryPointerUp(ev)
        return true
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        val shouldTrigger = ev.actionMasked == MotionEvent.ACTION_UP && pullOffset >= triggerPullPx
        isPulling = false
        activePointerId = MotionEvent.INVALID_POINTER_ID
        parent?.requestDisallowInterceptTouchEvent(false)
        if (shouldTrigger) {
          awaitingRefreshAck = true
          animatePullTo(restingPullPx, 220L)
          removeCallbacks(refreshAckTimeoutRunnable)
          postDelayed(refreshAckTimeoutRunnable, 450L)
          onRefresh?.callAndForget()
        } else {
          animatePullTo(0f, 180L)
        }
        return true
      }
    }
    return super.onTouchEvent(ev)
  }

  private fun onSecondaryPointerUp(ev: MotionEvent) {
    val liftedIndex = ev.actionIndex
    val liftedId = ev.getPointerId(liftedIndex)
    if (liftedId != activePointerId) return
    val nextIndex = if (liftedIndex == 0) 1 else 0
    if (nextIndex < ev.pointerCount) {
      val prevY = ev.getY(liftedIndex)
      val nextY = ev.getY(nextIndex)
      activePointerId = ev.getPointerId(nextIndex)
      downY += (nextY - prevY)
      pullStartY += (nextY - prevY)
    } else {
      activePointerId = MotionEvent.INVALID_POINTER_ID
    }
  }

  private fun ensureRefreshPill() {
    val currentGen = GraceUIKitHelpers.themeGeneration
    if (refreshPill != null && builtRefreshThemeGen == currentGen) {
      applyRefreshPillColors()
      return
    }
    refreshPill?.let { removeView(it) }
    val themedCtx = GraceUIKitHelpers.themedContext()
    val pill = FrameLayout(themedCtx).apply {
      background = refreshPillBg
      elevation = GraceUIKitHelpers.dp(context, 3f).toFloat()
      outlineProvider = ViewOutlineProvider.BACKGROUND
      clipToOutline = true
      visibility = View.GONE
      alpha = 0f
      importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }
    val indicator = LoadingIndicator(themedCtx).apply {
      setIndicatorSize(GraceUIKitHelpers.dp(themedCtx, 30f))
      contentDescription = "Refreshing library"
      importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }
    pill.addView(
      indicator,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        Gravity.CENTER,
      ),
    )
    addView(
      pill,
      FrameLayout.LayoutParams(pillSizePx, pillSizePx, Gravity.TOP or Gravity.CENTER_HORIZONTAL),
    )
    refreshPill = pill
    refreshIndicator = indicator
    builtRefreshThemeGen = currentGen
    applyRefreshPillColors()
    layoutRefreshPill()
    applyPullVisuals()
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    layoutRefreshPill()
  }

  private fun layoutRefreshPill() {
    val pill = refreshPill ?: return
    val hostW = width
    if (hostW <= 0) return
    val spec = MeasureSpec.makeMeasureSpec(pillSizePx, MeasureSpec.EXACTLY)
    pill.measure(spec, spec)
    val pillLeft = (hostW - pillSizePx) / 2
    pill.layout(pillLeft, 0, pillLeft + pillSizePx, pillSizePx)
  }

  private fun applyRefreshPillColors() {
    val palette = GraceUIKitHelpers.activePalette
    val bgColor = palette?.primaryContainer ?: 0xFFE8DEF8.toInt()
    val fgColor = palette?.onPrimaryContainer ?: 0xFF21005D.toInt()
    refreshPillBg.setColor(bgColor)
    refreshIndicator?.setIndicatorColor(fgColor)
    refreshPill?.invalidate()
  }

  private fun animatePullTo(target: Float, durationMs: Long) {
    pullAnimator?.cancel()
    pullAnimator = null
    if (!ValueAnimator.areAnimatorsEnabled() || abs(pullOffset - target) < 0.5f) {
      pullOffset = target
      applyPullVisuals()
      return
    }
    pullAnimator = ValueAnimator.ofFloat(pullOffset, target).apply {
      duration = durationMs
      interpolator = pullEaseOut
      addUpdateListener {
        pullOffset = it.animatedValue as Float
        applyPullVisuals()
      }
      start()
    }
  }

  private fun applyPullVisuals() {
    val pill = refreshPill ?: return
    val active = refreshing || awaitingRefreshAck
    if (pullOffset <= 0.5f && !active && !isPulling) {
      pill.visibility = View.GONE
      pill.alpha = 0f
      pill.scaleX = 0.72f
      pill.scaleY = 0.72f
      pill.translationY = -pillSizePx.toFloat()
      refreshIndicator?.rotation = 0f
      return
    }
    if (pill.visibility != View.VISIBLE) {
      pill.visibility = View.VISIBLE
      pill.bringToFront()
    }
    val progress = (pullOffset / triggerPullPx).coerceIn(0f, 1f)
    val overPull = ((pullOffset - triggerPullPx) / (maxPullPx - triggerPullPx).coerceAtLeast(1f))
      .coerceIn(0f, 1f)
    val scale = if (active && !isPulling) 1f else (0.72f + 0.28f * progress + 0.06f * overPull)
    val alphaValue = if (active && !isPulling) 1f else (progress * 1.45f).coerceIn(0f, 1f)
    val restY = GraceUIKitHelpers.dp(context, 12f).toFloat()
    val travel = if (active && !isPulling) {
      restY
    } else {
      (-pillSizePx + (pillSizePx + restY) * progress + overPull * GraceUIKitHelpers.dp(context, 18f))
    }
    pill.translationY = travel
    pill.scaleX = scale
    pill.scaleY = scale
    pill.alpha = alphaValue
    refreshIndicator?.rotation = if (isPulling) (progress * 72f + overPull * 28f) else 0f
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    GraceUIKitHelpers.registerThemeListener(this)
    viewTreeObserver.addOnGlobalLayoutListener(this)
    viewTreeObserver.addOnScrollChangedListener(this)
    onGlobalLayout()
  }

  override fun onDetachedFromWindow() {
    removeCallbacks(refreshAckTimeoutRunnable)
    pullAnimator?.cancel()
    pullAnimator = null
    isPulling = false
    awaitingRefreshAck = false
    viewTreeObserver.removeOnScrollChangedListener(this)
    viewTreeObserver.removeOnGlobalLayoutListener(this)
    GraceUIKitHelpers.unregisterThemeListener(this)
    hideOverlayScrollbar()
    bind(null)
    super.onDetachedFromWindow()
  }

  // Nitro can mount or replace the RecyclerView inside a list shell or a refresh wrapper.
  private fun findScrollable(group: ViewGroup): View? {
    for (index in 0 until group.childCount) {
      val child = group.getChildAt(index)
      if (child === refreshPill) continue
      when (child) {
        is RecyclerView, is ScrollView, is NestedScrollView -> return child
        is ViewGroup -> findScrollable(child)?.let { return it }
      }
    }
    return null
  }

  override fun onGlobalLayout() {
    val current = scrollable
    if (current != null && current.isAttachedToWindow) {
      if (current.isVerticalScrollBarEnabled) refreshTheme()
      return
    }
    val child = findScrollable(this)
    if (child !== current) bind(child)
    else if (child != null && child.isVerticalScrollBarEnabled) refreshTheme()
  }

  override fun onScrollChanged() {
    if (!showScrollBar) return
    val view = scrollable ?: return
    val offset = verticalScrollOffset(view)
    if (lastScrollOffset == Int.MIN_VALUE) {
      lastScrollOffset = offset
      return
    }
    if (offset != lastScrollOffset) {
      lastScrollOffset = offset
      if (isUserScrollActive()) awakenOverlayScrollbar()
    }
  }

  private fun bind(child: View?) {
    (scrollable as? RecyclerView)?.removeOnScrollListener(scrollListener)
    scrollable = child
    lastScrollOffset = child?.let { verticalScrollOffset(it) } ?: Int.MIN_VALUE
    (child as? RecyclerView)?.addOnScrollListener(scrollListener)
    bindReorder()
    refreshTheme()
  }

  private fun bindReorder() {
    reorder?.detach()
    reorder = null
    val rv = scrollable as? RecyclerView ?: return
    if (reorderable) {
      reorder = RowReorder(rv, reorderMinIndex.toInt().coerceAtLeast(0)) { from, to ->
        onReorder?.callAndForget(from.toDouble(), to.toDouble())
      }
    }
  }

  override fun refreshTheme() {
    if (refreshPill != null) {
      if (builtRefreshThemeGen != GraceUIKitHelpers.themeGeneration) {
        ensureRefreshPill()
      } else {
        applyRefreshPillColors()
      }
    }
    val view = scrollable ?: return
    view.overScrollMode = if (disableOverscroll) OVER_SCROLL_NEVER else OVER_SCROLL_IF_CONTENT_SCROLLS
    // GraceListHost draws the themed Material 3 overlay scrollbar in dispatchDraw so programmatically
    // instantiated RecyclerView and NitroScrollView widgets always render visible scroll indicators.
    view.isVerticalScrollBarEnabled = false
    if (showScrollBar && scrollbarAlpha > 0f) invalidate()
  }

  private fun verticalScrollMetrics(view: View): Triple<Int, Int, Int>? {
    return when (view) {
      is ScrollingView -> Triple(
        view.computeVerticalScrollRange(),
        view.computeVerticalScrollExtent(),
        view.computeVerticalScrollOffset(),
      )
      is ScrollView -> Triple(
        view.getChildAt(0)?.height ?: 0,
        view.height,
        view.scrollY,
      )
      else -> null
    }
  }

  private fun verticalScrollOffset(view: View): Int = when (view) {
    is ScrollingView -> view.computeVerticalScrollOffset()
    is ScrollView -> view.scrollY
    else -> 0
  }

  // Match T3 Code Mobile: only show a scroll indicator when content genuinely overflows
  // meaningfully beyond the viewport, never on short or nearly-fitting surfaces.
  private fun overflowScrollMetrics(view: View): Triple<Int, Int, Int>? {
    val metrics = verticalScrollMetrics(view) ?: return null
    val (range, extent, _) = metrics
    return if (extent > 0 && range > (extent * 1.25f).roundToInt()) metrics else null
  }

  private fun awakenOverlayScrollbar() {
    if (!showScrollBar) return
    val view = scrollable ?: return
    overflowScrollMetrics(view) ?: return
    removeCallbacks(fadeOutRunnable)
    fadeAnimator?.cancel()
    fadeAnimator = null
    scrollbarAlpha = 1f
    invalidate()
    postDelayed(fadeOutRunnable, 700L)
  }

  private fun startScrollbarFadeOut() {
    fadeAnimator?.cancel()
    fadeAnimator = null
    if (!ValueAnimator.areAnimatorsEnabled()) {
      scrollbarAlpha = 0f
      invalidate()
      return
    }
    fadeAnimator = ValueAnimator.ofFloat(scrollbarAlpha, 0f).apply {
      duration = 240L
      interpolator = DecelerateInterpolator()
      addUpdateListener {
        scrollbarAlpha = it.animatedValue as Float
        invalidate()
      }
      start()
    }
  }

  private fun hideOverlayScrollbar() {
    removeCallbacks(fadeOutRunnable)
    fadeAnimator?.cancel()
    fadeAnimator = null
    if (scrollbarAlpha != 0f) {
      scrollbarAlpha = 0f
      invalidate()
    }
  }

  override fun dispatchDraw(canvas: Canvas) {
    super.dispatchDraw(canvas)
    if (!showScrollBar || scrollbarAlpha <= 0.005f || width <= 0 || height <= 0) return
    val view = scrollable ?: return
    val (range, extent, offset) = overflowScrollMetrics(view) ?: return

    val thumbWidth = GraceUIKitHelpers.dp(context, 3f).toFloat()
    val insetRight = GraceUIKitHelpers.dp(context, 3f).toFloat()
    val insetVertical = GraceUIKitHelpers.dp(context, 8f).toFloat()
    val trackTop = insetVertical
    val trackHeight = (height - insetVertical * 2f).coerceAtLeast(1f)
    val minThumbHeight = GraceUIKitHelpers.dp(context, 32f).toFloat().coerceAtMost(trackHeight * 0.45f)
    val thumbHeight = (trackHeight * (extent.toFloat() / range.toFloat())).coerceIn(minThumbHeight, trackHeight)
    val maxOffset = (range - extent).coerceAtLeast(1)
    val fraction = (offset.toFloat() / maxOffset.toFloat()).coerceIn(0f, 1f)
    val thumbTop = trackTop + (trackHeight - thumbHeight) * fraction
    val right = width - insetRight
    val left = right - thumbWidth
    val radius = thumbWidth / 2f

    val baseColor = GraceUIKitHelpers.activePalette?.onSurfaceVariant ?: 0xFF888888.toInt()
    scrollbarPaint.color = GraceUIKitHelpers.withAlpha(baseColor, 0.38f * scrollbarAlpha)
    canvas.drawRoundRect(left, thumbTop, right, thumbTop + thumbHeight, radius, radius, scrollbarPaint)
  }
}

/** Preview the gap with translations. Only the JS list data source commits a move. */
private class RowReorder(
  private val rv: RecyclerView,
  private val minIndex: Int,
  private val onReorder: (Int, Int) -> Unit,
) : RecyclerView.OnItemTouchListener, RecyclerView.OnChildAttachStateChangeListener {
  private val handler = Handler(Looper.getMainLooper())
  private val slop = ViewConfiguration.get(rv.context).scaledTouchSlop
  private val edge = GraceUIKitHelpers.dp(rv.context, 48f).toFloat()
  private val easing = DecelerateInterpolator()
  private val shifts = mutableMapOf<View, Float>()
  private var downX = 0f
  private var downY = 0f
  private var fingerY = 0f
  private var grabOffset = 0f
  private var source: View? = null
  private var from = RecyclerView.NO_POSITION
  private var target = RecyclerView.NO_POSITION
  private var dragging = false

  init {
    rv.addOnItemTouchListener(this)
    rv.addOnChildAttachStateChangeListener(this)
  }

  fun detach() {
    finish(false)
    rv.removeOnItemTouchListener(this)
    rv.removeOnChildAttachStateChangeListener(this)
  }

  private val startDrag = Runnable {
    val row = source ?: return@Runnable
    if (!rv.isAttachedToWindow || rv.getChildAdapterPosition(row) != from ||
      rv.scrollState != RecyclerView.SCROLL_STATE_IDLE
    ) {
      finish(false)
      return@Runnable
    }
    dragging = true
    target = from
    grabOffset = downY - row.top
    rv.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    rv.parent?.requestDisallowInterceptTouchEvent(true)
    row.translationZ = GraceUIKitHelpers.dp(rv.context, 10f).toFloat()
    row.scaleX = 1.02f
    row.scaleY = 1.02f
    row.alpha = 0.96f
  }

  override fun onInterceptTouchEvent(rv: RecyclerView, event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      finish(false)
      val edgePx = GraceUIKitHelpers.dp(rv.context, 28f).toFloat()
      val root = rv.rootView
      val location = IntArray(2)
      val windowLeft: Float
      val windowWidth: Float
      if (root != null && root.width > 0) {
        root.getLocationOnScreen(location)
        windowLeft = location[0].toFloat()
        windowWidth = root.width.toFloat()
      } else {
        windowLeft = 0f
        windowWidth = rv.resources.displayMetrics.widthPixels.toFloat()
      }
      val localX = event.rawX - windowLeft
      if (localX <= edgePx || localX >= windowWidth - edgePx) return false
      val row = rv.findChildViewUnder(event.x, event.y) ?: return false
      val index = rv.getChildAdapterPosition(row)
      if (index < minIndex) return false
      source = row
      from = index
      downX = event.x
      downY = event.y
      fingerY = downY
      handler.postDelayed(startDrag, ViewConfiguration.getLongPressTimeout().toLong())
      return false
    }
    if (dragging) {
      // The first intercepted event cancels the child and may itself be the release.
      onTouchEvent(rv, event)
      return true
    }
    if (source != null && (event.actionMasked != MotionEvent.ACTION_MOVE ||
        hypot(event.x - downX, event.y - downY) > slop ||
        event.x !in 0f..rv.width.toFloat() || event.y !in 0f..rv.height.toFloat())
    ) finish(false)
    return false
  }

  override fun onRequestDisallowInterceptTouchEvent(disallowIntercept: Boolean) {
    if (disallowIntercept && !dragging) finish(false)
  }

  override fun onTouchEvent(rv: RecyclerView, event: MotionEvent) {
    if (!dragging) return
    when (event.actionMasked) {
      MotionEvent.ACTION_MOVE -> {
        fingerY = event.y
        updateGap()
        rv.removeCallbacks(autoScroll)
        if (dragging && edgeStep() != 0) rv.postOnAnimation(autoScroll)
      }
      MotionEvent.ACTION_UP -> finish(true)
      MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> finish(false)
    }
  }

  private fun edgeStep(): Int {
    val distance = when {
      fingerY < edge -> fingerY - edge
      fingerY > rv.height - edge -> fingerY - (rv.height - edge)
      else -> 0f
    }
    return (distance.coerceIn(-edge, edge) / 6f).roundToInt()
  }

  private val autoScroll = object : Runnable {
    override fun run() {
      if (!dragging) return
      val step = edgeStep()
      if (step == 0 || !rv.canScrollVertically(step)) return
      rv.scrollBy(0, step)
      updateGap()
      if (dragging) rv.postOnAnimation(this)
    }
  }

  private fun updateGap() {
    val row = source ?: return
    if (rv.getChildAdapterPosition(row) != from) {
      finish(false)
      return
    }
    // Account for the row's changing layout position while scrolling under a still finger.
    val height = row.height.toFloat()
    val top = (fingerY - grabOffset).coerceIn(0f, (rv.height - height).coerceAtLeast(0f))
    row.translationY = top - row.top
    val center = top + height / 2f
    var nearest = target
    var distance = Float.MAX_VALUE
    for (i in 0 until rv.childCount) {
      val child = rv.getChildAt(i)
      val index = rv.getChildAdapterPosition(child)
      if (index < minIndex) continue
      val delta = abs(center - (child.top + child.height / 2f))
      if (delta < distance) {
        nearest = index
        distance = delta
      }
    }
    if (nearest != target) {
      target = nearest
      rv.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
    }
    for (i in 0 until rv.childCount) {
      val child = rv.getChildAt(i)
      val index = rv.getChildAdapterPosition(child)
      val shift = when {
        index > from && index <= target -> -height
        index < from && index >= target -> height
        else -> 0f
      }
      if ((shifts[child] ?: 0f) == shift) continue
      shifts[child] = shift
      child.animate().translationY(shift).setDuration(150L).setInterpolator(easing).start()
    }
  }

  override fun onChildViewAttachedToWindow(view: View) = Unit

  override fun onChildViewDetachedFromWindow(view: View) {
    if (view === source) finish(false) else resetShift(view)
  }

  private fun resetShift(view: View) {
    if (shifts.remove(view) == null) return
    view.animate().cancel()
    view.translationY = 0f
  }

  private fun finish(commit: Boolean) {
    handler.removeCallbacks(startDrag)
    rv.removeCallbacks(autoScroll)
    val row = source ?: return
    source = null
    if (!dragging) return
    dragging = false
    rv.parent?.requestDisallowInterceptTouchEvent(false)
    row.translationY = 0f
    row.translationZ = 0f
    row.scaleX = 1f
    row.scaleY = 1f
    row.alpha = 1f
    shifts.keys.toList().forEach(::resetShift)
    if (commit && target != from && rv.getChildAdapterPosition(row) == from) {
      onReorder(from - minIndex, target - minIndex)
    }
  }
}
