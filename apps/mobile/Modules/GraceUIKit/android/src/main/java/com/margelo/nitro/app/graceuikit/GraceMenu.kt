package com.margelo.nitro.app.graceuikit

import android.app.Activity
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.TextUtils
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.view.AccessibilityDelegateCompat
import androidx.core.view.ViewCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import com.google.android.material.R as MaterialR
import com.google.android.material.color.MaterialColors
import java.lang.ref.WeakReference
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Anchored floating popup menu styled with Grace's active M3E / artwork palette.
 */
internal class GraceMenu private constructor(
  private val anchor: View,
  private val title: String?,
  private val gravity: Int,
  private val onSelect: (String) -> Unit,
  private val onDismiss: (() -> Unit)?,
) {
  private val context: Context = GraceUIKitHelpers.themedContext(anchor.context)
  private val style = GraceMenuStyle.resolve(context)
  private val density = context.resources.displayMetrics.density
  private fun dp(value: Float) = (value * density).roundToInt()

  private val shadowMargin = dp(14f)
  private val card = FrameLayout(context)
  private val root = object : FrameLayout(context) {
    override fun onTouchEvent(event: MotionEvent): Boolean {
      if (event.actionMasked == MotionEvent.ACTION_DOWN) {
        dismiss()
        return true
      }
      return super.onTouchEvent(event)
    }
  }
  private val popup = PopupWindow(root, 0, 0, true)
  private var cardWidth = 0
  private var maxCardHeight = 0
  private var dismissing = false

  private fun showAnchored(items: List<GraceMenuItem>) {
    val display = Rect()
    anchor.getWindowVisibleDisplayFrame(display)
    val location = IntArray(2)
    anchor.getLocationInWindow(location)
    val edge = dp(8f)
    val gap = dp(4f)
    val maxWidth = min(dp(300f), (display.width() - 2 * edge).coerceAtLeast(dp(180f)))

    val content = buildContent(items)
    val unspecified = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
    content.measure(unspecified, unspecified)
    cardWidth = content.measuredWidth.coerceIn(min(dp(180f), maxWidth), maxWidth)
    val contentHeight = measuredHeight(content)

    val anchorTop = location[1]
    val anchorBottom = anchorTop + anchor.height
    val spaceBelow = (display.bottom - anchorBottom - gap - edge).coerceAtLeast(0)
    val spaceAbove = (anchorTop - display.top - gap - edge).coerceAtLeast(0)
    val above = contentHeight > spaceBelow && spaceAbove > spaceBelow
    maxCardHeight = min(contentHeight, if (above) spaceAbove else spaceBelow).coerceAtLeast(dp(48f))

    val anchorStart = location[0] + if (gravity == Gravity.START) 0 else anchor.width - cardWidth
    val maxX = (display.right - edge - cardWidth).coerceAtLeast(display.left + edge)
    val x = anchorStart.coerceIn(display.left + edge, maxX)
    val rawTop = if (above) anchorTop - gap - maxCardHeight else anchorBottom + gap
    val maxY = (display.bottom - edge - maxCardHeight).coerceAtLeast(display.top + edge)
    val cardTop = rawTop.coerceIn(display.top + edge, maxY)

    presentCard(
      content = content,
      x = x,
      cardTop = cardTop,
      cardGravity = if (above) Gravity.BOTTOM else Gravity.TOP,
      pivotX = if (gravity == Gravity.START) 0f else cardWidth.toFloat(),
      pivotY = if (above) maxCardHeight.toFloat() else 0f,
    )
  }

  private fun showCenteredNearBottom(items: List<GraceMenuItem>) {
    val display = Rect()
    anchor.getWindowVisibleDisplayFrame(display)
    val edge = dp(12f)
    val maxWidth = min(dp(320f), (display.width() - 2 * edge).coerceAtLeast(dp(200f)))

    val content = buildContent(items)
    val unspecified = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
    content.measure(unspecified, unspecified)
    cardWidth = content.measuredWidth.coerceIn(min(dp(220f), maxWidth), maxWidth)
    val contentHeight = measuredHeight(content)
    val availableHeight = (display.height() - 2 * edge - dp(48f)).coerceAtLeast(dp(48f))
    maxCardHeight = min(contentHeight, availableHeight)

    val maxX = (display.right - edge - cardWidth).coerceAtLeast(display.left + edge)
    val x = (display.centerX() - cardWidth / 2).coerceIn(display.left + edge, maxX)
    val maxY = (display.bottom - edge - maxCardHeight).coerceAtLeast(display.top + edge)
    val preferredBottom = display.bottom - dp(72f)
    val cardTop = (preferredBottom - maxCardHeight).coerceIn(display.top + edge, maxY)

    presentCard(
      content = content,
      x = x,
      cardTop = cardTop,
      cardGravity = Gravity.BOTTOM,
      pivotX = cardWidth / 2f,
      pivotY = maxCardHeight.toFloat(),
    )
  }

  private fun presentCard(
    content: View,
    x: Int,
    cardTop: Int,
    cardGravity: Int,
    pivotX: Float,
    pivotY: Float,
  ) {
    card.background = GradientDrawable().apply {
      cornerRadius = dp(20f).toFloat()
      setColor(style.surfaceContainerHigh)
    }
    if (style.dark) {
      card.foreground = GradientDrawable().apply {
        cornerRadius = dp(20f).toFloat()
        setStroke(dp(1f).coerceAtLeast(1), style.outlineVariant)
      }
    }
    card.isClickable = true
    card.outlineProvider = ViewOutlineProvider.BACKGROUND
    card.clipToOutline = true
    card.elevation = dp(8f).toFloat()
    card.addView(
      content,
      FrameLayout.LayoutParams(cardWidth, ViewGroup.LayoutParams.MATCH_PARENT),
    )
    root.addView(
      card,
      FrameLayout.LayoutParams(cardWidth, maxCardHeight).apply {
        setMargins(shadowMargin, shadowMargin, shadowMargin, shadowMargin)
        this.gravity = cardGravity
      },
    )

    popup.width = cardWidth + 2 * shadowMargin
    popup.height = maxCardHeight + 2 * shadowMargin
    popup.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
    popup.isOutsideTouchable = true
    popup.isClippingEnabled = false
    popup.animationStyle = 0
    popup.setOnDismissListener {
      unregisterIfActive(this)
      onDismiss?.invoke()
    }
    popup.showAtLocation(anchor, Gravity.NO_GRAVITY, x - shadowMargin, cardTop - shadowMargin)

    card.pivotX = pivotX
    card.pivotY = pivotY
    card.alpha = 0f
    card.scaleX = 0.88f
    card.scaleY = 0.88f
    card.animate()
      .alpha(1f)
      .scaleX(1f)
      .scaleY(1f)
      .setDuration(200L)
      .setInterpolator(EMPHASIZED)
      .start()
  }

  fun dismiss() {
    if (dismissing) return
    dismissing = true
    card.animate().cancel()
    card.animate()
      .alpha(0f)
      .scaleX(0.95f)
      .scaleY(0.95f)
      .setDuration(120L)
      .setInterpolator(EMPHASIZED_ACCELERATE)
      .withEndAction {
        runCatching { popup.dismiss() }
          .onFailure { Log.w("GraceUIKit", "Menu popup dismiss failed", it) }
      }
      .start()
  }

  private fun dismissImmediate() {
    dismissing = true
    card.animate().cancel()
    runCatching { popup.dismiss() }
      .onFailure { Log.w("GraceUIKit", "Menu popup dismiss failed", it) }
  }

  private fun measuredHeight(content: View): Int {
    content.measure(
      View.MeasureSpec.makeMeasureSpec(cardWidth, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
    )
    return content.measuredHeight
  }

  private fun buildContent(items: List<GraceMenuItem>): View {
    val list = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(dp(6f), dp(6f), dp(6f), dp(6f))
    }
    if (!title.isNullOrEmpty()) {
      list.addView(menuHeading(title))
    }

    val sections = groupSections(items)
    val showIconColumn = items.any { it.icon.isNotEmpty() }
    val hasSelectableGroup = items.any { it.checked }

    sections.forEachIndexed { index, section ->
      if (index > 0) {
        list.addView(divider())
      }
      if (section.title.isNotEmpty() && section.title != title) {
        list.addView(sectionHeading(section.title))
      }
      for (item in section.items) {
        list.addView(buildRow(item, showIconColumn, hasSelectableGroup))
      }
    }

    return ScrollView(context).apply {
      setBackgroundColor(style.surfaceContainerHigh)
      isVerticalScrollBarEnabled = false
      overScrollMode = View.OVER_SCROLL_NEVER
      addView(list)
    }
  }

  private fun buildRow(
    item: GraceMenuItem,
    showIconColumn: Boolean,
    hasSelectableGroup: Boolean,
  ): View {
    val checked = item.checked
    val row = LinearLayout(context).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      minimumHeight = dp(48f)
      setPadding(dp(12f), dp(8f), dp(12f), dp(8f))
      background = rowBackground(checked)
      isSelected = checked
      isEnabled = !item.disabled
      isClickable = !item.disabled
      alpha = if (item.disabled) 0.38f else 1f
      contentDescription = item.title
    }

    ViewCompat.setAccessibilityDelegate(
      row,
      object : AccessibilityDelegateCompat() {
        override fun onInitializeAccessibilityNodeInfo(
          host: View,
          info: AccessibilityNodeInfoCompat,
        ) {
          super.onInitializeAccessibilityNodeInfo(host, info)
          if (hasSelectableGroup) {
            info.isCheckable = true
            info.isChecked = checked
          }
        }
      },
    )

    if (showIconColumn) {
      val iconView = ImageView(context).apply {
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      }
      if (item.icon.isNotEmpty()) {
        val iconDrawable = GraceUIKitHelpers.glyphDrawable(context, item.icon, 20f)
        iconDrawable?.setTint(
          when {
            item.destructive -> style.error
            checked -> style.primary
            else -> style.onSurfaceVariant
          },
        )
        iconView.setImageDrawable(iconDrawable)
        iconView.visibility = View.VISIBLE
      } else {
        iconView.visibility = View.INVISIBLE
      }
      row.addView(
        iconView,
        LinearLayout.LayoutParams(dp(20f), dp(20f)).apply {
          marginEnd = dp(12f)
        },
      )
    }

    val titleColor = when {
      item.destructive -> style.error
      checked -> style.onSecondaryContainer
      else -> style.onSurface
    }
    val labels = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
    labels.addView(
      textView(item.title, 16f, titleColor, medium = false).apply {
        maxLines = 2
        ellipsize = TextUtils.TruncateAt.END
      },
    )
    if (item.subtitle.isNotEmpty()) {
      labels.addView(
        textView(item.subtitle, 13f, style.onSurfaceVariant, medium = false).apply {
          maxLines = 2
          ellipsize = TextUtils.TruncateAt.END
          setPadding(0, dp(1f), 0, 0)
        },
      )
    }
    row.addView(labels, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))

    if (checked) {
      val checkDrawable = GraceUIKitHelpers.glyphDrawable(context, CHECK_GLYPH, 20f)
      checkDrawable?.setTint(style.primary)
      row.addView(
        ImageView(context).apply {
          setImageDrawable(checkDrawable)
          importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        },
        LinearLayout.LayoutParams(dp(20f), dp(20f)).apply {
          marginStart = dp(12f)
        },
      )
    }

    if (!item.disabled) {
      row.setOnClickListener {
        if (dismissing) return@setOnClickListener
        dismiss()
        onSelect(item.id)
      }
    }

    return row
  }

  private fun menuHeading(label: String): View =
    textView(label, 14f, style.onSurface, medium = true).apply {
      maxLines = 2
      ellipsize = TextUtils.TruncateAt.END
      setPadding(dp(12f), dp(8f), dp(12f), dp(6f))
    }

  private fun sectionHeading(label: String): View =
    textView(label, 12f, style.onSurfaceVariant, medium = true).apply {
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      setPadding(dp(12f), dp(6f), dp(12f), dp(4f))
    }

  private fun divider(): View =
    View(context).apply {
      setBackgroundColor(style.outlineVariant)
      importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        dp(1f).coerceAtLeast(1),
      ).apply {
        setMargins(dp(12f), dp(6f), dp(12f), dp(6f))
      }
    }

  private fun textView(value: String, sizeSp: Float, color: Int, medium: Boolean): TextView =
    TextView(context).apply {
      text = value
      setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
      setTextColor(color)
      typeface = if (medium) Typeface.create("sans-serif-medium", Typeface.NORMAL) else Typeface.DEFAULT
      includeFontPadding = false
    }

  private fun rowBackground(selected: Boolean): Drawable {
    val radius = dp(14f).toFloat()
    val fill = GradientDrawable().apply {
      cornerRadius = radius
      setColor(if (selected) style.secondaryContainer else Color.TRANSPARENT)
    }
    val mask = GradientDrawable().apply {
      cornerRadius = radius
      setColor(Color.WHITE)
    }
    return RippleDrawable(ColorStateList.valueOf(style.pressed), fill, mask)
  }

  private data class Section(val title: String, val items: List<GraceMenuItem>)

  private fun groupSections(items: List<GraceMenuItem>): List<Section> {
    val result = ArrayList<Section>()
    var currentTitle: String? = null
    var bucket = ArrayList<GraceMenuItem>()
    for (item in items) {
      if (currentTitle == null) {
        currentTitle = item.section
        bucket.add(item)
      } else if (item.section == currentTitle) {
        bucket.add(item)
      } else {
        result.add(Section(currentTitle, bucket))
        currentTitle = item.section
        bucket = ArrayList<GraceMenuItem>().apply { add(item) }
      }
    }
    if (currentTitle != null) {
      result.add(Section(currentTitle, bucket))
    }
    return result
  }

  companion object {
    private const val CHECK_GLYPH = "\ue5ca"
    private val EMPHASIZED = PathInterpolator(0.2f, 0f, 0f, 1f)
    private val EMPHASIZED_ACCELERATE = PathInterpolator(0.3f, 0f, 0.8f, 0.15f)
    @Volatile private var activeMenu: WeakReference<GraceMenu>? = null

    fun dismissActive() {
      val previous = activeMenu?.get()
      activeMenu = null
      previous?.dismissImmediate()
    }

    private fun registerActive(menu: GraceMenu) {
      dismissActive()
      activeMenu = WeakReference(menu)
    }

    private fun unregisterIfActive(menu: GraceMenu) {
      if (activeMenu?.get() === menu) {
        activeMenu = null
      }
    }

    private fun createMenu(
      anchor: View,
      title: String?,
      gravity: Int,
      onDismiss: (() -> Unit)?,
      onSelect: (String) -> Unit,
    ): GraceMenu {
      val menu = GraceMenu(
        anchor = anchor,
        title = title?.takeIf { it.isNotEmpty() },
        gravity = gravity,
        onSelect = onSelect,
        onDismiss = onDismiss,
      )
      registerActive(menu)
      return menu
    }

    fun show(
      anchor: View,
      items: List<GraceMenuItem>,
      title: String? = null,
      gravity: Int = Gravity.START,
      onDismiss: (() -> Unit)? = null,
      onSelect: (String) -> Unit,
    ): GraceMenu? {
      if (items.isEmpty() || anchor.windowToken == null) return null
      val menu = createMenu(anchor, title, gravity, onDismiss, onSelect)
      menu.showAnchored(items)
      return menu
    }

    fun showFloating(
      activity: Activity,
      items: List<GraceMenuItem>,
      title: String? = null,
      onSelect: (String) -> Unit,
    ): GraceMenu? {
      if (items.isEmpty() || activity.isFinishing || activity.isDestroyed) return null
      val decorView = activity.window?.decorView ?: return null
      if (decorView.windowToken == null) return null
      val menu = createMenu(decorView, title, Gravity.CENTER_HORIZONTAL, null, onSelect)
      menu.showCenteredNearBottom(items)
      return menu
    }
  }
}

private class GraceMenuStyle(
  val dark: Boolean,
  val surfaceContainerHigh: Int,
  val onSurface: Int,
  val onSurfaceVariant: Int,
  val primary: Int,
  val secondaryContainer: Int,
  val onSecondaryContainer: Int,
  val error: Int,
  val outlineVariant: Int,
  val pressed: Int,
) {
  companion object {
    fun resolve(context: Context): GraceMenuStyle {
      val palette = GraceUIKitHelpers.activePalette
      if (palette != null) {
        return GraceMenuStyle(
          dark = palette.dark,
          surfaceContainerHigh = palette.surfaceContainerHigh,
          onSurface = palette.onSurface,
          onSurfaceVariant = palette.onSurfaceVariant,
          primary = palette.primary,
          secondaryContainer = palette.secondaryContainer,
          onSecondaryContainer = palette.onSecondaryContainer,
          error = palette.error,
          outlineVariant = palette.outlineVariant,
          pressed = GraceUIKitHelpers.withAlpha(palette.onSurface, 0.12f),
        )
      }
      val dark = GraceUIKitHelpers.resolvedDark()
      val onSurface = MaterialColors.getColor(
        context,
        MaterialR.attr.colorOnSurface,
        if (dark) Color.WHITE else Color.BLACK,
      )
      return GraceMenuStyle(
        dark = dark,
        surfaceContainerHigh = MaterialColors.getColor(
          context,
          MaterialR.attr.colorSurfaceContainerHigh,
          if (dark) 0xFF252B2A.toInt() else 0xFFE3EAE7.toInt(),
        ),
        onSurface = onSurface,
        onSurfaceVariant = MaterialColors.getColor(
          context,
          MaterialR.attr.colorOnSurfaceVariant,
          if (dark) 0xFFBEC9C5.toInt() else 0xFF3F4946.toInt(),
        ),
        primary = MaterialColors.getColor(
          context,
          androidx.appcompat.R.attr.colorPrimary,
          onSurface,
        ),
        secondaryContainer = MaterialColors.getColor(
          context,
          MaterialR.attr.colorSecondaryContainer,
          if (dark) 0xFF334B47.toInt() else 0xFFCCE8E2.toInt(),
        ),
        onSecondaryContainer = MaterialColors.getColor(
          context,
          MaterialR.attr.colorOnSecondaryContainer,
          onSurface,
        ),
        error = MaterialColors.getColor(
          context,
          androidx.appcompat.R.attr.colorError,
          if (dark) 0xFFFFB4AB.toInt() else 0xFFBA1A1A.toInt(),
        ),
        outlineVariant = MaterialColors.getColor(
          context,
          MaterialR.attr.colorOutlineVariant,
          if (dark) 0xFF3F4946.toInt() else 0xFFBEC9C5.toInt(),
        ),
        pressed = GraceUIKitHelpers.withAlpha(onSurface, 0.12f),
      )
    }
  }
}
