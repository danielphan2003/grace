package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.os.Handler
import android.os.Looper
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ScrollView
import androidx.core.view.ScrollingView
import androidx.core.widget.NestedScrollView
import androidx.recyclerview.widget.RecyclerView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs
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

  override fun setOnUserDragStart(listener: Callback<() -> Unit>?) {
    host.onUserDragStart = listener
  }

  override fun setOnReorder(listener: Callback<(Double, Double) -> Unit>?) {
    host.onReorder = listener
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

  init {
    setWillNotDraw(false)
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

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    GraceUIKitHelpers.registerThemeListener(this)
    viewTreeObserver.addOnGlobalLayoutListener(this)
    viewTreeObserver.addOnScrollChangedListener(this)
    onGlobalLayout()
  }

  override fun onDetachedFromWindow() {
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
      when (val child = group.getChildAt(index)) {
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

  private fun awakenOverlayScrollbar() {
    if (!showScrollBar) return
    val view = scrollable ?: return
    val (range, extent, _) = verticalScrollMetrics(view) ?: return
    // Match T3 Code Mobile: only show a scroll indicator when content genuinely overflows
    // meaningfully beyond the viewport, never on short or nearly-fitting surfaces.
    if (extent <= 0 || range <= (extent * 1.25f).roundToInt()) return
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
    val (range, extent, offset) = verticalScrollMetrics(view) ?: return
    if (extent <= 0 || range <= (extent * 1.25f).roundToInt()) return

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
      val screenWidth = (rv.rootView?.width?.takeIf { it > 0 } ?: rv.resources.displayMetrics.widthPixels).toFloat()
      if (event.rawX <= edgePx || event.rawX >= screenWidth - edgePx) return false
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
