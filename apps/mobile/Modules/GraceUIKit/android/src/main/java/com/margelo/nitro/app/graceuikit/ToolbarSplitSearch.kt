package com.margelo.nitro.app.graceuikit

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.text.Editable
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.animation.PathInterpolator
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toolbar
import com.margelo.nitro.navigation.AndroidNavigationChrome
import kotlin.math.roundToInt

private fun Context.dp(value: Float): Int = (value * resources.displayMetrics.density).roundToInt()

private val emphasized = PathInterpolator(0.2f, 0f, 0f, 1f)

private const val GLYPH_ARROW_BACK = "\ue5c4"
private const val GLYPH_SEARCH = "\ue8b6"
private const val GLYPH_CLOSE = "\ue5cd"

internal fun splitSegmentColor(palette: AndroidNavigationChrome.Palette): Int =
  if (palette.dark) palette.subtleBg else palette.screenBg

internal fun tintedGlyphDrawable(context: Context, glyph: String, tint: Int, sizeDp: Float = 20f): Drawable? {
  val drawable = GraceUIKitHelpers.glyphDrawable(context, glyph, sizeDp) ?: return null
  drawable.setTint(tint)
  return drawable
}

/**
 * Material 3 Expressive connected split button group matching T3 Code Nitro's top bar:
 * round outer corners (20dp) and tight inner corners (5dp) that smoothly morph round on press.
 */
internal class SplitButtonGroup(
  context: Context,
  private val palette: AndroidNavigationChrome.Palette,
) : LinearLayout(context) {
  private val segments = mutableListOf<FrameLayout>()

  init {
    orientation = HORIZONTAL
    gravity = Gravity.CENTER_VERTICAL
    clipChildren = false
    setPadding(0, 0, context.dp(12f), 0)
  }

  fun addIcon(icon: Drawable, label: String, onClick: (View) -> Unit): View {
    val image = ImageView(context).apply {
      setImageDrawable(icon)
      scaleType = ImageView.ScaleType.FIT_CENTER
    }
    val size = context.dp(20f)
    return addSegment(label, onClick) {
      it.addView(image, FrameLayout.LayoutParams(size, size, Gravity.CENTER))
    }
  }

  fun addText(text: String, onClick: (View) -> Unit): View {
    val label = TextView(context).apply {
      this.text = text
      setTextColor(palette.headerFg)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      setPadding(context.dp(14f), 0, context.dp(14f), 0)
      gravity = Gravity.CENTER
    }
    return addSegment(text, onClick) {
      it.addView(
        label,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        ),
      )
    }
  }

  private fun addSegment(
    label: String,
    onClick: (View) -> Unit,
    content: (FrameLayout) -> Unit,
  ): View {
    val segment = FrameLayout(context).apply {
      contentDescription = label
      isClickable = true
      isFocusable = true
      minimumWidth = context.dp(44f)
      setOnClickListener { onClick(it) }
    }
    content(segment)
    val params = LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, context.dp(40f))
    if (segments.isNotEmpty()) params.marginStart = context.dp(2f)
    addView(segment, params)
    segments.add(segment)
    reshape()
    return segment
  }

  private fun reshape() {
    val outer = context.dp(20f).toFloat()
    val inner = context.dp(5f).toFloat()
    segments.forEachIndexed { index, segment ->
      val first = index == 0
      val last = index == segments.lastIndex
      val shape = GradientDrawable().apply { setColor(splitSegmentColor(palette)) }
      fun corners(innerRadius: Float) {
        val start = if (first) outer else innerRadius
        val end = if (last) outer else innerRadius
        shape.cornerRadii = floatArrayOf(start, start, end, end, end, end, start, start)
      }
      corners(inner)
      val mask = GradientDrawable().apply {
        setColor(Color.WHITE)
        cornerRadius = outer
      }
      val pressed = (palette.headerFg and 0x00FFFFFF) or 0x1F000000
      segment.background = RippleDrawable(ColorStateList.valueOf(pressed), shape, mask)
      var morph: ValueAnimator? = null
      segment.setOnTouchListener { _, event ->
        val target = when (event.actionMasked) {
          MotionEvent.ACTION_DOWN -> outer
          MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> inner
          else -> null
        }
        if (target != null && !(first && last)) {
          val from = (shape.cornerRadii?.let { if (first) it[2] else it[0] }) ?: inner
          morph?.cancel()
          morph = ValueAnimator.ofFloat(from, target).apply {
            duration = 180L
            interpolator = emphasized
            addUpdateListener { corners(it.animatedValue as Float) }
            start()
          }
        }
        false
      }
    }
  }
}

internal fun navigationButton(toolbar: Toolbar): View? {
  val icon = toolbar.navigationIcon ?: return null
  for (index in 0 until toolbar.childCount) {
    val child = toolbar.getChildAt(index)
    if (child is ImageView && child.drawable === icon) return child
  }
  return null
}

/** Draws its pill between [setSpan]'s edges and clips its children to it so it grows out of a segment. */
internal class PillLayout(context: Context) : FrameLayout(context) {
  var shape: GradientDrawable? = null
  private var spanLeft = -1
  private var spanRight = -1

  fun setSpan(left: Int, right: Int) {
    spanLeft = left
    spanRight = right
    invalidate()
  }

  override fun dispatchDraw(canvas: Canvas) {
    val left = if (spanLeft < 0) 0 else spanLeft
    val right = if (spanRight < 0) width else spanRight
    shape?.setBounds(left, 0, right, height)
    shape?.draw(canvas)
    val save = canvas.save()
    canvas.clipRect(left, 0, right, height)
    super.dispatchDraw(canvas)
    canvas.restoreToCount(save)
  }
}

/**
 * T3 Code Nitro-style animated toolbar search: the search segment expands into a full-width pill
 * while the rest of the header crossfades out, and shrinks smoothly back into its segment on close.
 */
internal class ToolbarSearch(
  private val toolbar: Toolbar,
  private var palette: AndroidNavigationChrome.Palette,
  private val hint: String,
  private val onText: (String) -> Unit,
  private val onSubmit: (String) -> Unit,
  private val onClosed: () -> Unit,
) {
  private val context = toolbar.context
  private val container = FrameLayout(context)
  private val back = ImageView(context)
  private val pill = PillLayout(context)
  private val glyph = ImageView(context)
  private val field = EditText(context)
  private val clear = ImageView(context)
  private val pillShape = GradientDrawable()
  private var hidden: List<Pair<View, Int>> = emptyList()
  private var toolbarClippedChildren = true
  private var segmentBounds = Rect()
  private var header: BitmapDrawable? = null
  private var headerInOverlay = false
  private var leadingCenter: Float? = null
  private var animator: ValueAnimator? = null
  private var currentProgress = 0f
  private val predictiveCurve = PathInterpolator(0.1f, 0.1f, 0f, 1f)
  var isOpen = false
    private set
  var isBackGestureActive = false
    private set

  private fun applyPaletteColors(target: AndroidNavigationChrome.Palette) {
    val muted = target.headerMuted
    val fill = splitSegmentColor(target)
    back.setImageDrawable(tintedGlyphDrawable(context, GLYPH_ARROW_BACK, target.headerFg, 20f))
    back.background = RippleDrawable(
      ColorStateList.valueOf((target.headerFg and 0x00FFFFFF) or 0x1F000000),
      GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(fill)
      },
      GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(Color.WHITE)
      },
    )
    pillShape.setColor(fill)
    glyph.setImageDrawable(tintedGlyphDrawable(context, GLYPH_SEARCH, muted, 20f))
    field.setTextColor(target.headerFg)
    field.setHintTextColor(muted)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      field.textCursorDrawable =
        GradientDrawable().apply {
          shape = GradientDrawable.RECTANGLE
          setColor(target.headerFg)
          setSize(context.dp(2f).coerceAtLeast(2), context.dp(22f).coerceAtLeast(2))
        }
    }
    clear.setImageDrawable(tintedGlyphDrawable(context, GLYPH_CLOSE, muted, 20f))
    pill.invalidate()
  }

  fun updatePalette(next: AndroidNavigationChrome.Palette) {
    if (palette == next) return
    palette = next
    applyPaletteColors(next)
  }

  init {
    back.apply {
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Close search"
      setOnClickListener { close() }
    }
    pillShape.cornerRadius = context.dp(20f).toFloat()
    pill.shape = pillShape
    field.apply {
      background = null
      setPadding(0, 0, 0, 0)
      this.hint = this@ToolbarSearch.hint
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
      isSingleLine = true
      imeOptions = EditorInfo.IME_ACTION_SEARCH or EditorInfo.IME_FLAG_NO_FULLSCREEN
      addTextChangedListener(
        object : TextWatcher {
          override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
          override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
          override fun afterTextChanged(s: Editable?) {
            val text = s?.toString() ?: ""
            fadeClear(text.isNotEmpty())
            onText(text)
          }
        },
      )
      setOnEditorActionListener { _, _, _ ->
        hideKeyboard()
        onSubmit(text?.toString() ?: "")
        true
      }
    }
    clear.apply {
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Clear search"
      alpha = 0f
      visibility = View.INVISIBLE
      setOnClickListener { field.setText("") }
    }
    applyPaletteColors(palette)
    val glyphSize = context.dp(20f)
    pill.addView(
      glyph,
      FrameLayout.LayoutParams(glyphSize, glyphSize, Gravity.CENTER_VERTICAL or Gravity.START).apply {
        marginStart = context.dp(14f)
      },
    )
    pill.addView(
      field,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      ).apply {
        marginStart = context.dp(46f)
        marginEnd = context.dp(44f)
      },
    )
    pill.addView(
      clear,
      FrameLayout.LayoutParams(context.dp(40f), context.dp(40f), Gravity.CENTER_VERTICAL or Gravity.END),
    )
    container.addView(
      back,
      FrameLayout.LayoutParams(context.dp(40f), context.dp(40f), Gravity.CENTER_VERTICAL or Gravity.START),
    )
    container.addView(
      pill,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        context.dp(40f),
        Gravity.CENTER_VERTICAL,
      ).apply {
        marginStart = context.dp(48f)
        marginEnd = context.dp(12f)
      },
    )
  }

  private fun fadeClear(show: Boolean) {
    val shown = clear.visibility == View.VISIBLE && clear.alpha > 0f
    if (show == shown) return
    clear.animate().cancel()
    if (show) {
      clear.visibility = View.VISIBLE
      clear.scaleX = 0.6f
      clear.scaleY = 0.6f
      clear.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(150L).setInterpolator(emphasized).start()
    } else {
      clear.animate().alpha(0f).setDuration(100L).withEndAction { clear.visibility = View.INVISIBLE }.start()
    }
  }

  private fun boundsIn(view: View, ancestor: View): Rect {
    val a = IntArray(2)
    val b = IntArray(2)
    view.getLocationInWindow(a)
    ancestor.getLocationInWindow(b)
    return Rect(a[0] - b[0], a[1] - b[1], a[0] - b[0] + view.width, a[1] - b[1] + view.height)
  }

  private fun snapshot(): BitmapDrawable? {
    if (toolbar.width <= 0 || toolbar.height <= 0) return null
    val bitmap = Bitmap.createBitmap(toolbar.width, toolbar.height, Bitmap.Config.ARGB_8888)
    toolbar.draw(Canvas(bitmap))
    return BitmapDrawable(context.resources, bitmap).apply {
      setBounds(0, 0, toolbar.width, toolbar.height)
    }
  }

  fun open(segment: View) {
    if (isOpen) return
    isOpen = true
    animator?.cancel()
    segmentBounds = boundsIn(segment, toolbar)
    leadingCenter = navigationButton(toolbar)?.takeIf { it.visibility == View.VISIBLE }?.let {
      boundsIn(it, toolbar).exactCenterX()
    }
    header?.bitmap?.recycle()
    header = snapshot()
    hidden = (0 until toolbar.childCount)
      .map { toolbar.getChildAt(it) }
      .filter { it !== container }
      .map { it to it.visibility }
    for ((view, _) in hidden) view.visibility = View.GONE
    if (container.parent == null) {
      toolbar.addView(
        container,
        Toolbar.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        ),
      )
    }
    container.clipChildren = false
    toolbarClippedChildren = toolbar.clipChildren
    toolbar.clipChildren = false
    container.visibility = View.VISIBLE
    header?.let {
      it.alpha = 255
      attachHeaderOverlay(it)
    }
    field.setText("")
    clear.visibility = View.INVISIBLE
    clear.alpha = 0f
    setProgress(0f)
    container.post {
      animate(0f, 1f, 260L) { done -> if (done) detachHeaderOverlay() }
      field.requestFocus()
      (context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager)
        ?.showSoftInput(field, 0)
    }
  }

  private fun attachHeaderOverlay(drawable: BitmapDrawable) {
    if (headerInOverlay) return
    toolbar.overlay.add(drawable)
    headerInOverlay = true
  }

  private fun detachHeaderOverlay() {
    if (!headerInOverlay) return
    header?.let { toolbar.overlay.remove(it) }
    headerInOverlay = false
  }

  fun close() {
    if (!isOpen) return
    isOpen = false
    isBackGestureActive = false
    hideKeyboard()
    if (field.text.isNotEmpty()) field.setText("")
    header?.let(::attachHeaderOverlay)
    animate(currentProgress.coerceIn(0f, 1f), 0f, 220L) { done ->
      if (done) restore()
      onClosed()
    }
  }

  fun beginBackGesture() {
    if (!isOpen) return
    isBackGestureActive = true
    animator?.cancel()
    header?.let(::attachHeaderOverlay)
  }

  fun updateBackGesture(rawProgress: Float) {
    if (!isOpen) return
    isBackGestureActive = true
    animator?.cancel()
    val clamped = rawProgress.coerceIn(0f, 1f)
    header?.let(::attachHeaderOverlay)
    val eased = predictiveCurve.getInterpolation(clamped)
    setProgress((1f - eased * 0.42f).coerceIn(0.55f, 1f))
  }

  fun cancelBackGesture() {
    if (!isOpen) return
    isBackGestureActive = false
    val start = currentProgress.coerceIn(0f, 1f)
    if (start >= 0.995f) {
      setProgress(1f)
      detachHeaderOverlay()
      return
    }
    animate(start, 1f, 180L) { done ->
      if (done) detachHeaderOverlay()
    }
  }

  fun commitBackGesture() {
    if (!isOpen) return
    isOpen = false
    isBackGestureActive = false
    hideKeyboard()
    if (field.text.isNotEmpty()) field.setText("")
    header?.let(::attachHeaderOverlay)
    animate(currentProgress.coerceIn(0f, 1f), 0f, 180L) { done ->
      if (done) restore()
      onClosed()
    }
  }

  fun setText(text: String) {
    if (!isOpen) return
    field.setText(text)
    field.setSelection(field.text.length)
  }

  fun dismissNow() {
    if (!isOpen) return
    isOpen = false
    isBackGestureActive = false
    animator?.cancel()
    hideKeyboard()
    if (field.text.isNotEmpty()) field.setText("")
    restore()
  }

  private fun restore() {
    toolbar.clipChildren = toolbarClippedChildren
    for ((view, visibility) in hidden) view.visibility = visibility
    hidden = emptyList()
    (container.parent as? ViewGroup)?.removeView(container)
    detachHeaderOverlay()
    header?.bitmap?.recycle()
    header = null
  }

  private fun hideKeyboard() {
    field.clearFocus()
    (context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager)
      ?.hideSoftInputFromWindow(field.windowToken, 0)
  }

  private fun animate(from: Float, to: Float, duration: Long, end: (Boolean) -> Unit): ValueAnimator {
    animator?.cancel()
    var cancelled = false
    return ValueAnimator.ofFloat(from, to).apply {
      this.duration = duration
      interpolator = emphasized
      addUpdateListener { setProgress(it.animatedValue as Float) }
      addListener(
        object : AnimatorListenerAdapter() {
          override fun onAnimationCancel(animation: Animator) {
            cancelled = true
          }

          override fun onAnimationEnd(animation: Animator) {
            if (animator === animation) animator = null
            end(!cancelled)
          }
        },
      )
      animator = this
      start()
    }
  }

  private fun setProgress(t: Float) {
    currentProgress = t.coerceIn(0f, 1f)
    if (pill.width <= 0) return
    val pillInToolbar = boundsIn(pill, toolbar)
    val startLeft = segmentBounds.left - pillInToolbar.left
    val startRight = segmentBounds.right - pillInToolbar.left
    val left = (startLeft * (1f - t)).roundToInt()
    val right = (startRight + (pill.width - startRight) * t).roundToInt()
    pill.setSpan(left, right)
    val glyphSize = context.dp(20f)
    val startInset = ((startRight - startLeft) - glyphSize) / 2f
    val inset = startInset + (context.dp(14f) - startInset) * t
    glyph.translationX = left + inset - context.dp(14f)
    field.translationX = glyph.translationX
    glyph.setColorFilter(blend(palette.headerFg, palette.headerMuted, t))
    field.alpha = ((t - 0.6f) / 0.4f).coerceIn(0f, 1f)
    val leading = leadingCenter
    if (leading != null) {
      back.translationX = 0f
      back.translationX = leading - boundsIn(back, toolbar).exactCenterX()
      back.alpha = ((t - 0.15f) / 0.6f).coerceIn(0f, 1f)
      back.rotation = 0f
      back.scaleX = 1f
      back.scaleY = 1f
    } else {
      back.translationX = 0f
      back.rotation = 0f
      back.alpha = ((t - 0.2f) / 0.8f).coerceIn(0f, 1f)
      val scale = 0.6f + 0.4f * t
      back.scaleX = scale
      back.scaleY = scale
    }
    header?.alpha = ((1f - t / 0.45f).coerceIn(0f, 1f) * 255).toInt()
  }

  private fun blend(from: Int, to: Int, t: Float): Int {
    fun channel(shift: Int) =
      (((from shr shift) and 0xFF) * (1f - t) + ((to shr shift) and 0xFF) * t).roundToInt()
    return (channel(24) shl 24) or (channel(16) shl 16) or (channel(8) shl 8) or channel(0)
  }
}
