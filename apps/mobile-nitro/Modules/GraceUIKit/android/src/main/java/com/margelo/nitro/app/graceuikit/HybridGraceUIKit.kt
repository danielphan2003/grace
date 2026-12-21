package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatDelegate
import androidx.fragment.app.FragmentActivity
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.bottomsheet.BottomSheetDragHandleView
import com.google.android.material.color.MaterialColors
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitro.renderer.AndroidHost
import org.json.JSONObject

class HybridGraceUIKit : HybridGraceUIKitSpec() {
  private val mainHandler = Handler(Looper.getMainLooper())

  override fun setAndroidNavigationStyle(configJson: String) {
    val activity = runCatching { AndroidHost.activity as? FragmentActivity }.getOrNull()
    AndroidNavigationChrome.applyNavigationConfig(configJson, activity)
  }

  override fun setAppearanceMode(mode: String) {
    val nightMode = when (mode) {
      "dark" -> AppCompatDelegate.MODE_NIGHT_YES
      "light" -> AppCompatDelegate.MODE_NIGHT_NO
      else -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
    }
    mainHandler.post {
      if (AppCompatDelegate.getDefaultNightMode() != nightMode) {
        AppCompatDelegate.setDefaultNightMode(nightMode)
      }
    }
  }

  override fun isSystemColorsAvailable(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S

  override fun getSystemColorPalettesJson(): String {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return ""
    val ctx = AndroidHost.context
    fun hex(resId: Int): String = String.format("#%06X", 0xFFFFFF and ctx.getColor(resId))
    fun tone(dark: Boolean): JSONObject {
      val obj = JSONObject()
      obj.put("primary", hex(if (dark) android.R.color.system_accent1_200 else android.R.color.system_accent1_600))
      obj.put("onPrimary", hex(if (dark) android.R.color.system_accent1_800 else android.R.color.system_accent1_0))
      obj.put("primaryContainer", hex(if (dark) android.R.color.system_accent1_700 else android.R.color.system_accent1_100))
      obj.put("onPrimaryContainer", hex(if (dark) android.R.color.system_accent1_100 else android.R.color.system_accent1_900))
      obj.put("secondary", hex(if (dark) android.R.color.system_accent2_200 else android.R.color.system_accent2_600))
      obj.put("onSecondary", hex(if (dark) android.R.color.system_accent2_800 else android.R.color.system_accent2_0))
      obj.put("secondaryContainer", hex(if (dark) android.R.color.system_accent2_700 else android.R.color.system_accent2_100))
      obj.put("onSecondaryContainer", hex(if (dark) android.R.color.system_accent2_100 else android.R.color.system_accent2_900))
      obj.put("tertiary", hex(if (dark) android.R.color.system_accent3_200 else android.R.color.system_accent3_600))
      obj.put("tertiaryContainer", hex(if (dark) android.R.color.system_accent3_700 else android.R.color.system_accent3_100))
      obj.put("onTertiaryContainer", hex(if (dark) android.R.color.system_accent3_100 else android.R.color.system_accent3_900))
      obj.put("surface", hex(if (dark) android.R.color.system_neutral1_900 else android.R.color.system_neutral1_10))
      obj.put("onSurface", hex(if (dark) android.R.color.system_neutral1_100 else android.R.color.system_neutral1_900))
      obj.put("onSurfaceVariant", hex(if (dark) android.R.color.system_neutral2_200 else android.R.color.system_neutral2_700))
      obj.put("surfaceContainerLowest", hex(if (dark) android.R.color.system_neutral1_1000 else android.R.color.system_neutral1_0))
      obj.put("surfaceContainerLow", hex(if (dark) android.R.color.system_neutral1_900 else android.R.color.system_neutral1_50))
      obj.put("surfaceContainer", hex(if (dark) android.R.color.system_neutral1_800 else android.R.color.system_neutral1_100))
      obj.put("surfaceContainerHigh", hex(if (dark) android.R.color.system_neutral1_800 else android.R.color.system_neutral1_100))
      obj.put("surfaceContainerHighest", hex(if (dark) android.R.color.system_neutral1_700 else android.R.color.system_neutral1_200))
      obj.put("outline", hex(if (dark) android.R.color.system_neutral2_400 else android.R.color.system_neutral2_500))
      obj.put("outlineVariant", hex(if (dark) android.R.color.system_neutral2_700 else android.R.color.system_neutral2_200))
      obj.put("error", if (dark) "#FFB4AB" else "#BA1A1A")
      obj.put("errorContainer", if (dark) "#93000A" else "#FFDAD6")
      obj.put("onErrorContainer", if (dark) "#FFDAD6" else "#410002")
      return obj
    }
    return JSONObject().apply {
      put("light", tone(dark = false))
      put("dark", tone(dark = true))
    }.toString()
  }

  override fun areAnimatorsEnabled(): Boolean =
    runCatching { ValueAnimator.areAnimatorsEnabled() }.getOrDefault(true)

  override fun haptic(kind: String) {
    mainHandler.post {
      val root = runCatching { AndroidHost.activity.window?.decorView }.getOrNull() ?: return@post
      val code = when (kind) {
        "confirm" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.VIRTUAL_KEY
        "longPress" -> HapticFeedbackConstants.LONG_PRESS
        "tick" -> HapticFeedbackConstants.CLOCK_TICK
        else -> HapticFeedbackConstants.CONTEXT_CLICK
      }
      root.performHapticFeedback(code)
    }
  }

  override fun showMenu(
    title: String,
    items: Array<GraceMenuItem>,
    onSelect: Callback<(id: String) -> Unit>,
  ) {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      if (activity.isFinishing || activity.isDestroyed) return@post
      val ctx = activity
      val dialog = BottomSheetDialog(ctx)
      val onSurface = MaterialColors.getColor(ctx, com.google.android.material.R.attr.colorOnSurface, Color.WHITE)
      val onSurfaceVariant = MaterialColors.getColor(ctx, com.google.android.material.R.attr.colorOnSurfaceVariant, Color.GRAY)
      val primary = MaterialColors.getColor(ctx, androidx.appcompat.R.attr.colorPrimary, onSurface)
      val secondaryContainer = MaterialColors.getColor(ctx, com.google.android.material.R.attr.colorSecondaryContainer, Color.DKGRAY)
      val onSecondaryContainer = MaterialColors.getColor(ctx, com.google.android.material.R.attr.colorOnSecondaryContainer, onSurface)
      val errorColor = MaterialColors.getColor(ctx, androidx.appcompat.R.attr.colorError, Color.RED)
      val outlineVariant = MaterialColors.getColor(ctx, com.google.android.material.R.attr.colorOutlineVariant, Color.GRAY)
      val rippleColor = (onSurface and 0x00FFFFFF) or (0x1F shl 24)

      val root = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(
          GraceUIKitHelpers.dp(ctx, 16f),
          0,
          GraceUIKitHelpers.dp(ctx, 16f),
          GraceUIKitHelpers.dp(ctx, 20f),
        )
      }

      root.addView(
        BottomSheetDragHandleView(ctx),
        LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { gravity = Gravity.CENTER_HORIZONTAL },
      )

      if (title.isNotEmpty()) {
        root.addView(
          TextView(ctx).apply {
            text = title
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
            setTextColor(onSurface)
            setPadding(
              GraceUIKitHelpers.dp(ctx, 12f),
              0,
              GraceUIKitHelpers.dp(ctx, 12f),
              GraceUIKitHelpers.dp(ctx, 12f),
            )
          },
        )
      }

      val list = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
      var lastSection = ""
      items.forEachIndexed { idx, item ->
        if (item.section.isNotEmpty() && item.section != lastSection) {
          if (idx > 0) {
            list.addView(
              View(ctx).apply {
                setBackgroundColor(outlineVariant)
              },
              LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, GraceUIKitHelpers.dp(ctx, 1f).coerceAtLeast(1)).apply {
                setMargins(
                  GraceUIKitHelpers.dp(ctx, 12f),
                  GraceUIKitHelpers.dp(ctx, 8f),
                  GraceUIKitHelpers.dp(ctx, 12f),
                  GraceUIKitHelpers.dp(ctx, 8f),
                )
              },
            )
          }
          list.addView(
            TextView(ctx).apply {
              text = item.section
              setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
              setTextColor(onSurfaceVariant)
              setPadding(
                GraceUIKitHelpers.dp(ctx, 12f),
                GraceUIKitHelpers.dp(ctx, 4f),
                GraceUIKitHelpers.dp(ctx, 12f),
                GraceUIKitHelpers.dp(ctx, 4f),
              )
            },
          )
          lastSection = item.section
        }

        val radius = GraceUIKitHelpers.dp(ctx, 16f).toFloat()
        val fill = GradientDrawable().apply {
          cornerRadius = radius
          setColor(if (item.checked) secondaryContainer else Color.TRANSPARENT)
        }
        val mask = GradientDrawable().apply {
          cornerRadius = radius
          setColor(Color.WHITE)
        }
        val fg = when {
          item.destructive -> errorColor
          item.checked -> onSecondaryContainer
          else -> onSurface
        }
        val row = LinearLayout(ctx).apply {
          orientation = LinearLayout.HORIZONTAL
          gravity = Gravity.CENTER_VERTICAL
          minimumHeight = GraceUIKitHelpers.dp(ctx, 52f)
          setPadding(
            GraceUIKitHelpers.dp(ctx, 14f),
            GraceUIKitHelpers.dp(ctx, 10f),
            GraceUIKitHelpers.dp(ctx, 14f),
            GraceUIKitHelpers.dp(ctx, 10f),
          )
          background = RippleDrawable(ColorStateList.valueOf(rippleColor), fill, mask)
          isEnabled = !item.disabled
          alpha = if (item.disabled) 0.38f else 1f
          if (!item.disabled) {
            setOnClickListener {
              dialog.dismiss()
              onSelect.callAndForget(item.id)
            }
          }
        }

        val iconGlyph = if (item.icon.isNotEmpty()) item.icon else if (item.checked) "\ue5ca" else ""
        if (iconGlyph.isNotEmpty()) {
          val drawable = GraceUIKitHelpers.glyphDrawable(ctx, iconGlyph, 22f)
          drawable?.setTint(if (item.destructive) errorColor else if (item.checked) primary else onSurfaceVariant)
          row.addView(
            ImageView(ctx).apply { setImageDrawable(drawable) },
            LinearLayout.LayoutParams(GraceUIKitHelpers.dp(ctx, 22f), GraceUIKitHelpers.dp(ctx, 22f)).apply {
              marginEnd = GraceUIKitHelpers.dp(ctx, 14f)
            },
          )
        }

        val textCol = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        textCol.addView(
          TextView(ctx).apply {
            text = item.title
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setTextColor(fg)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
          },
        )
        if (item.subtitle.isNotEmpty()) {
          textCol.addView(
            TextView(ctx).apply {
              text = item.subtitle
              setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
              setTextColor(onSurfaceVariant)
              maxLines = 1
              ellipsize = TextUtils.TruncateAt.END
            },
          )
        }
        row.addView(textCol, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))

        if (item.checked && item.icon.isNotEmpty()) {
          val checkDrawable = GraceUIKitHelpers.glyphDrawable(ctx, "\ue5ca", 20f)
          checkDrawable?.setTint(primary)
          row.addView(
            ImageView(ctx).apply { setImageDrawable(checkDrawable) },
            LinearLayout.LayoutParams(GraceUIKitHelpers.dp(ctx, 20f), GraceUIKitHelpers.dp(ctx, 20f)).apply {
              marginStart = GraceUIKitHelpers.dp(ctx, 10f)
            },
          )
        }

        list.addView(
          row,
          LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            bottomMargin = GraceUIKitHelpers.dp(ctx, 2f)
          },
        )
      }

      root.addView(
        ScrollView(ctx).apply {
          isVerticalScrollBarEnabled = false
          addView(list)
        },
        LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT),
      )

      dialog.setContentView(root)
      dialog.show()
    }
  }

  companion object : HybridGraceUIKitSpec.Companion {
    override fun constructor(): HybridGraceUIKit = HybridGraceUIKit()
  }
}
