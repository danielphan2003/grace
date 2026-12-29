package com.margelo.nitro.app.graceuikit

import android.app.Dialog
import android.content.DialogInterface
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.widget.FrameLayout
import androidx.activity.ComponentDialog
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.doOnLayout
import androidx.fragment.app.DialogFragment
import androidx.fragment.app.FragmentContainerView
import com.google.android.material.R as MaterialR
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.bottomsheet.BottomSheetDialogFragment
import com.google.android.material.color.MaterialColors
import com.google.android.material.shape.CornerFamily
import com.google.android.material.shape.MaterialShapeDrawable
import com.google.android.material.shape.ShapeAppearanceModel
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.Frame
import com.margelo.nitro.renderer.HybridViewController
import com.margelo.nitro.renderer.HybridViewControllerSpec
import com.margelo.nitro.renderer.HybridViewSpec
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Presents sheet and modal routes as Material 3 BottomSheetDialogFragment / DialogFragment
 * with crisp 28dp top curvature, artwork-tinted surface,
 * IME inset handling, and Predictive Back.
 */
class HybridModalScreen
private constructor(
  override val nativeState: ViewState,
) : HybridModalScreenSpec(), NativeView, ViewOperations by nativeState {
  internal val modalId: String = UUID.randomUUID().toString()
  internal val contentController = HybridViewController()
  override val viewController: HybridViewControllerSpec = contentController
  override var presentation: String = "formSheet"
  override var detents: DoubleArray = DoubleArray(0)

  private var onDismiss: Callback<() -> Unit>? = null
  private var dialogFragment: DialogFragment? = null
  private var wantsPresented = false

  override fun setOnDismiss(listener: Callback<() -> Unit>?) {
    onDismiss = listener
  }

  override fun dismiss() {
    wantsPresented = false
    ownerRegistry.remove(modalId)
    val runDismiss = {
      val current = dialogFragment
      dialogFragment = null
      if (current != null && current.isAdded) {
        // React has already begun tearing down the sheet's view tree on programmatic goBack();
        // avoid sliding an empty blank BottomSheetDialog down during dismiss.
        (current.dialog as? BottomSheetDialog)?.dismissWithAnimation = false
        current.dismissAllowingStateLoss()
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      runDismiss()
    } else {
      mainHandler.post(runDismiss)
    }
  }

  override fun setFrame(frame: Frame) {
    // Dialog owns presented content bounds; placeholder stays hidden.
  }

  override fun appendChild(child: HybridViewSpec) {
    contentController.rootState.appendChild(child)
  }

  override fun insertBefore(child: HybridViewSpec, beforeChild: HybridViewSpec) {
    contentController.rootState.insertBefore(child, beforeChild)
  }

  override fun removeChild(child: HybridViewSpec) {
    contentController.rootState.removeChild(child)
  }

  private fun presentIfNeeded() {
    if (!wantsPresented || dialogFragment != null) return
    val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return
    val manager = activity.supportFragmentManager
    if (manager.isStateSaved) return
    ownerRegistry[modalId] = this
    val args = Bundle().apply { putString(ARG_MODAL_ID, modalId) }
    val fragment: DialogFragment =
      if (presentation == "fullScreenModal") {
        GraceFullScreenModalFragment().apply { arguments = args }
      } else {
        GraceSheetModalFragment().apply { arguments = args }
      }
    dialogFragment = fragment
    fragment.showNow(manager, "grace-modal-$modalId")
  }

  internal fun handleUserDismissed(closed: DialogFragment) {
    if (dialogFragment !== closed) return
    dialogFragment = null
    wantsPresented = false
    ownerRegistry.remove(modalId)
    onDismiss?.callAndForget()
  }

  internal fun currentDialogFocus(): View? {
    val active = dialogFragment?.dialog ?: return null
    if (!active.isShowing) return null
    return active.currentFocus ?: active.window?.decorView
  }

  init {
    nativeState.bind(this)
    nativeState.view.visibility = View.GONE
    nativeState.view.addOnAttachStateChangeListener(
      object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {
          wantsPresented = true
          mainHandler.post { presentIfNeeded() }
        }

        override fun onViewDetachedFromWindow(v: View) {
          dismiss()
        }
      },
    )
  }

  companion object : HybridModalScreenSpec.Companion {
    internal const val ARG_MODAL_ID = "grace_modal_id"
    internal val ownerRegistry = ConcurrentHashMap<String, HybridModalScreen>()
    private val mainHandler = Handler(Looper.getMainLooper())

    internal fun activeDialogFocus(): View? {
      var fallbackDecor: View? = null
      for (owner in ownerRegistry.values) {
        val active = owner.dialogFragment?.dialog ?: continue
        if (!active.isShowing) continue
        active.currentFocus?.let { return it }
        if (fallbackDecor == null) fallbackDecor = active.window?.decorView
      }
      return fallbackDecor
    }

    override fun constructor(): HybridModalScreen {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridModalScreen(ViewState(view))
    }
  }
}

class GraceSheetModalFragment : BottomSheetDialogFragment(), ThemeRefreshable {
  private var sheetView: View? = null
  private var rootContainer: FrameLayout? = null
  private var sheetBackground: MaterialShapeDrawable? = null
  private var currentCornerRadiusPx: Float = 0f
  private var currentFillColor: Int = Int.MIN_VALUE
  private var currentDark: Boolean = false
  private var systemBarsApplied: Boolean = false
  private var isPageSheet: Boolean = false
  private var reachesTopEdge: Boolean = false
  private var isSingleDetent: Boolean = true
  private var baseMaxHeightPx: Int = 0
  private var basePeekHeightPx: Int = 0
  private var maxSheetHeightPx: Int = 0
  private var lastImeBottomPx: Int = 0
  private var cachedTopInsetPx: Int = 0
  private var appliedDynamicTopPad: Int = -1
  private lateinit var contentContainer: FragmentContainerView
  private val scrollFocusedInputRunnable = Runnable { scrollFocusedInputIntoView() }

  private fun resolveReachesTopEdge(modal: HybridModalScreen?): Boolean {
    if (modal == null) return false
    if (modal.presentation == "pageSheet") return true
    val maxFraction = modal.detents.maxOrNull() ?: 1.0
    return maxFraction >= 0.99
  }

  private fun resolveSheetBackgroundColor(ctx: android.content.Context): Int {
    val p = GraceUIKitHelpers.activePalette
    if (p != null) {
      return if (isPageSheet) p.surface else p.surfaceContainerLow
    }
    return MaterialColors.getColor(ctx, MaterialR.attr.colorSurfaceContainerLow, Color.DKGRAY)
  }

  private fun buildSheetShapeModel(radiusPx: Float): ShapeAppearanceModel {
    return ShapeAppearanceModel.builder()
      .setTopLeftCorner(CornerFamily.ROUNDED, radiusPx)
      .setTopRightCorner(CornerFamily.ROUNDED, radiusPx)
      .setBottomLeftCorner(CornerFamily.ROUNDED, 0f)
      .setBottomRightCorner(CornerFamily.ROUNDED, 0f)
      .build()
  }

  private fun buildSheetBackground(ctx: android.content.Context, radiusPx: Float): MaterialShapeDrawable {
    return MaterialShapeDrawable(buildSheetShapeModel(radiusPx)).apply {
      fillColor = ColorStateList.valueOf(resolveSheetBackgroundColor(ctx))
      elevation = 0f
    }
  }

  private val sheetOutlineProvider = object : ViewOutlineProvider() {
    override fun getOutline(view: View, outline: Outline) {
      val r = currentCornerRadiusPx
      if (r <= 0.5f) {
        outline.setRect(0, 0, view.width, view.height)
      } else {
        outline.setRoundRect(
          0,
          0,
          view.width,
          view.height + r.toInt(),
          r,
        )
      }
    }
  }

  private fun writeSheetSurface(
    sheet: View,
    ctx: android.content.Context,
    radiusPx: Float,
    installOutlineProvider: Boolean,
  ) {
    val clamped = radiusPx.coerceAtLeast(0f)
    val fillColor = resolveSheetBackgroundColor(ctx)
    val fill = ColorStateList.valueOf(fillColor)
    // Prefer mutating Material's own attached MaterialShapeDrawable so BottomSheetBehavior
    // and MaterialBottomContainerBackHelper share the exact surface fill with zero uncolored gap.
    val existing = sheet.background as? MaterialShapeDrawable
    val bg = existing ?: sheetBackground ?: buildSheetBackground(ctx, clamped)
    bg.shapeAppearanceModel = buildSheetShapeModel(clamped)
    bg.fillColor = fill
    bg.elevation = 0f
    sheetBackground = bg
    currentFillColor = fillColor
    if (sheet.background !== bg) {
      sheet.background = bg
    }
    if (installOutlineProvider) {
      sheet.elevation = 0f
      sheet.outlineProvider = sheetOutlineProvider
    }
    sheet.clipToOutline = clamped > 0.5f
    sheet.invalidateOutline()
  }

  private fun applySheetSurface(sheet: View, ctx: android.content.Context, radiusPx: Float) {
    writeSheetSurface(sheet, ctx, radiusPx, installOutlineProvider = true)
    sheet.invalidate()
  }

  private fun applyCornerRadius(radiusPx: Float) {
    val clamped = radiusPx.coerceAtLeast(0f)
    val sheet = sheetView ?: return
    val ctx = sheet.context
    val fillColor = resolveSheetBackgroundColor(ctx)
    val attached = sheet.background as? MaterialShapeDrawable
    val radiusChanged = kotlin.math.abs(clamped - currentCornerRadiusPx) >= 0.5f
    val colorChanged = attached == null || fillColor != currentFillColor
    if (!radiusChanged && !colorChanged) return
    currentCornerRadiusPx = clamped
    writeSheetSurface(sheet, ctx, clamped, installOutlineProvider = false)
  }

  private fun applyDynamicTopClearance(sheetTopPx: Int) {
    if (!reachesTopEdge || isPageSheet) return
    val overlap = (cachedTopInsetPx - sheetTopPx).coerceAtLeast(0)
    if (overlap == appliedDynamicTopPad) return
    appliedDynamicTopPad = overlap
    contentContainer.setPadding(0, overlap, 0, 0)
  }

  private fun consumeImeInsets(insets: WindowInsetsCompat): WindowInsetsCompat {
    return WindowInsetsCompat.Builder(insets)
      .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE)
      .build()
  }

  private fun applyImeInsets(imeBottom: Int) {
    val clampedIme = imeBottom.coerceAtLeast(0)
    val previousIme = lastImeBottomPx
    lastImeBottomPx = clampedIme
    val root = rootContainer
    if (root != null && root.paddingBottom != clampedIme) {
      root.setPadding(0, 0, 0, clampedIme)
    }

    val sheetDialog = dialog as? BottomSheetDialog
    val sheet = sheetView
    if (sheetDialog != null && sheet != null) {
      val behavior = sheetDialog.behavior
      if (!reachesTopEdge && baseMaxHeightPx > 0 && behavior.state != BottomSheetBehavior.STATE_HIDDEN) {
        val decorHeight = activity?.window?.decorView?.height ?: 0
        val dynamicMax =
          if (decorHeight > 0) (decorHeight - cachedTopInsetPx).coerceAtLeast(baseMaxHeightPx)
          else maxSheetHeightPx.coerceAtLeast(baseMaxHeightPx)
        val targetHeight = (baseMaxHeightPx + clampedIme).coerceAtMost(dynamicMax)
        val targetPeek = (basePeekHeightPx + clampedIme).coerceAtMost(dynamicMax)
        val lp = sheet.layoutParams
        if (lp != null && lp.height != targetHeight) {
          lp.height = targetHeight
          sheet.layoutParams = lp
          sheet.requestLayout()
          sheet.invalidateOutline()
        }
        if (behavior.peekHeight != targetPeek) {
          behavior.peekHeight = targetPeek
        }
      } else if (
        reachesTopEdge &&
          !isSingleDetent &&
          clampedIme > 0 &&
          behavior.state == BottomSheetBehavior.STATE_COLLAPSED
      ) {
        behavior.state = BottomSheetBehavior.STATE_EXPANDED
      }
    }

    if (clampedIme > 0 && clampedIme != previousIme) {
      scheduleScrollFocusedInputIntoView()
    }
  }

  private fun scheduleScrollFocusedInputIntoView() {
    val root = rootContainer ?: return
    root.removeCallbacks(scrollFocusedInputRunnable)
    root.postDelayed(scrollFocusedInputRunnable, 64L)
  }

  private fun scrollFocusedInputIntoView() {
    if (!isAdded || lastImeBottomPx <= 0) return
    val focused = dialog?.currentFocus ?: return
    if (!focused.onCheckIsTextEditor() || !focused.isAttachedToWindow) return
    if (focused.width <= 0 || focused.height <= 0) return
    val extraBottom = GraceUIKitHelpers.dp(focused.context, 72f)
    focused.requestRectangleOnScreen(
      Rect(0, 0, focused.width, focused.height + extraBottom),
      false,
    )
  }

  private fun syncSystemBarsAppearance() {
    val window = dialog?.window ?: return
    val isDark = GraceUIKitHelpers.activePalette?.dark ?: true
    if (systemBarsApplied && currentDark == isDark) return
    currentDark = isDark
    systemBarsApplied = true
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    controller.isAppearanceLightStatusBars = !isDark
    controller.isAppearanceLightNavigationBars = !isDark
  }

  private fun resolveTopInsetPx(): Int {
    val decor = activity?.window?.decorView ?: return 0
    val insets = ViewCompat.getRootWindowInsets(decor) ?: return 0
    return insets.getInsets(
      WindowInsetsCompat.Type.statusBars() or WindowInsetsCompat.Type.displayCutout(),
    ).top
  }

  private fun configureDialogWindowEdgeToEdge(window: android.view.Window) {
    @Suppress("DEPRECATION")
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    @Suppress("DEPRECATION")
    window.statusBarColor = Color.TRANSPARENT
    @Suppress("DEPRECATION")
    window.navigationBarColor = Color.TRANSPARENT
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
    }
    val attrs = window.attributes
    attrs.layoutInDisplayCutoutMode =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
      } else {
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    window.attributes = attrs
  }

  override fun onCreateDialog(savedInstanceState: Bundle?): Dialog {
    val ctx = GraceUIKitHelpers.themedContext(requireContext())
    val sheetThemeId = ctx.resources.getIdentifier("GraceBottomSheetDialogTheme", "style", ctx.packageName)
    val dialog = BottomSheetDialog(ctx, if (sheetThemeId != 0) sheetThemeId else theme)
    dialog.dismissWithAnimation = true
    dialog.window?.let { configureDialogWindowEdgeToEdge(it) }
    return dialog
  }

  override fun onCreateView(
    inflater: LayoutInflater,
    container: ViewGroup?,
    savedInstanceState: Bundle?,
  ): View {
    val context = GraceUIKitHelpers.themedContext(requireContext())
    val modal = resolveModalOwner()
    isPageSheet = modal?.presentation == "pageSheet"
    reachesTopEdge = resolveReachesTopEdge(modal)
    cachedTopInsetPx = resolveTopInsetPx()
    val maxCornerRadiusPx = GraceUIKitHelpers.dp(context, 28f).toFloat()
    val startsAtTop = isPageSheet || ((modal?.detents?.minOrNull() ?: 1.0) >= 0.99)
    // Edge-to-edge sheets sit flush behind the status bar / display cutout with 0dp corners
    // at y == 0 (letting physical display corners frame them), smoothly morphing to the
    // consistent 28dp top curvature whenever pulled below the top edge.
    currentCornerRadiusPx = if (startsAtTop) 0f else maxCornerRadiusPx

    // Keep the root transparent so Material's design_bottom_sheet container owns the sheet
    // background and corners. During M3 predictive back, MaterialBottomContainerBackHelper
    // scales design_bottom_sheet from the bottom and counter-scales its direct children from
    // the top; putting the MaterialShapeDrawable directly on design_bottom_sheet ensures the
    // full sheet surface stays painted beneath counter-scaled content with zero gap.
    val root = FrameLayout(context).apply {
      background = null
      clipToOutline = false
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
    }
    rootContainer = root

    contentContainer = FragmentContainerView(context).apply {
      id = View.generateViewId()
      tag = AndroidNavigationChrome.SHEET_CONTENT_TAG
      setBackgroundColor(Color.TRANSPARENT)
    }
    root.addView(
      contentContainer,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      ),
    )

    ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
      val topInset = insets.getInsets(
        WindowInsetsCompat.Type.statusBars() or WindowInsetsCompat.Type.displayCutout(),
      ).top
      if (topInset > 0) cachedTopInsetPx = topInset
      val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      applyImeInsets(imeBottom)
      // rootContainer owns the sheet's IME padding; strip IME from child dispatch so nested
      // keyboard-inset hosts inside ScrollPage never double-pad sheet content.
      consumeImeInsets(insets)
    }
    ViewCompat.setWindowInsetsAnimationCallback(
      root,
      object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>,
        ): WindowInsetsCompat = consumeImeInsets(insets)

        override fun onEnd(animation: WindowInsetsAnimationCompat) {
          if (animation.typeMask and WindowInsetsCompat.Type.ime() == 0) return
          val rootInsets = ViewCompat.getRootWindowInsets(root) ?: return
          val imeBottom = rootInsets.getInsets(WindowInsetsCompat.Type.ime()).bottom
          applyImeInsets(imeBottom)
          if (imeBottom > 0) scheduleScrollFocusedInputIntoView()
        }
      },
    )
    GraceUIKitHelpers.registerThemeListener(this)
    return root
  }

  override fun refreshTheme() {
    val ctx = GraceUIKitHelpers.themedContext()
    val sheet = sheetView
    if (sheet != null) {
      applySheetSurface(sheet, ctx, currentCornerRadiusPx)
    } else {
      val fillColor = resolveSheetBackgroundColor(ctx)
      currentFillColor = fillColor
      sheetBackground?.fillColor = ColorStateList.valueOf(fillColor)
    }
    syncSystemBarsAppearance()
  }

  override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
    super.onViewCreated(view, savedInstanceState)
    attachModalContent(contentContainer.id)
  }

  override fun onStart() {
    super.onStart()
    val modal = resolveModalOwner() ?: return
    val sheetDialog = dialog as? BottomSheetDialog ?: return
    sheetDialog.dismissWithAnimation = true
    sheetDialog.window?.let { configureDialogWindowEdgeToEdge(it) }
    sheetDialog.findViewById<View>(MaterialR.id.touch_outside)?.contentDescription = "Dismiss sheet"
    val sheet = sheetDialog.findViewById<View>(MaterialR.id.design_bottom_sheet) ?: return
    sheetView = sheet
    sheet.elevation = 0f
    val themedCtx = GraceUIKitHelpers.themedContext()
    applySheetSurface(sheet, themedCtx, currentCornerRadiusPx)
    // Material's BottomSheetBehavior installs its default MaterialShapeDrawable during first
    // layout; re-apply our artwork-tinted fill once layout finishes and on dialog show so
    // predictive back never exposes Material's uncolored fallback surface below the scroll content.
    sheet.doOnLayout { laidOut ->
      applySheetSurface(laidOut, GraceUIKitHelpers.themedContext(), currentCornerRadiusPx)
    }
    sheetDialog.setOnShowListener {
      applySheetSurface(sheet, GraceUIKitHelpers.themedContext(), currentCornerRadiusPx)
      // Re-run CoordinatorLayout's onLayoutChild once the dialog and nested React ScrollView are
      // attached so BottomSheetBehavior binds its nestedScrollingChildRef reliably.
      sheet.post { sheet.requestLayout() }
    }
    contentContainer.setOnHierarchyChangeListener(
      object : ViewGroup.OnHierarchyChangeListener {
        override fun onChildViewAdded(parent: View?, child: View?) {
          sheet.post { sheet.requestLayout() }
        }

        override fun onChildViewRemoved(parent: View?, child: View?) = Unit
      },
    )

    val decor = requireActivity().window.decorView
    val rootInsets = ViewCompat.getRootWindowInsets(decor)
    val statusBar = rootInsets?.getInsets(
      WindowInsetsCompat.Type.statusBars() or WindowInsetsCompat.Type.displayCutout(),
    )?.top ?: 0
    if (statusBar > 0) cachedTopInsetPx = statusBar

    val detents = modal.detents
    val maxFraction = if (isPageSheet) 1.0 else (detents.maxOrNull()?.coerceIn(0.36, 1.0) ?: 1.0)
    val initialFraction = if (isPageSheet) 1.0 else (detents.minOrNull()?.coerceIn(0.36, maxFraction) ?: maxFraction)
    val singleDetent = isPageSheet || detents.size <= 1 || initialFraction >= maxFraction - 0.01
    isSingleDetent = singleDetent

    // Strip fitsSystemWindows on Material's outer containers for all sheets so every sheet
    // sits flush against the physical bottom behind the gesture bar (zero dimmed scrim gap),
    // and full-height sheets extend true edge-to-edge behind the status bar and cutout.
    listOf(
      sheetDialog.findViewById<View>(MaterialR.id.container),
      sheetDialog.findViewById<View>(MaterialR.id.coordinator),
      sheet,
    ).forEach { v ->
      if (v != null) {
        v.fitsSystemWindows = false
        v.setPadding(0, 0, 0, 0)
        ViewCompat.setOnApplyWindowInsetsListener(v) { view, insets ->
          view.setPadding(0, 0, 0, 0)
          insets
        }
      }
    }
    sheet.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
      if (v.paddingBottom != 0 || v.paddingTop != 0) {
        v.setPadding(0, 0, 0, 0)
      }
    }
    sheetDialog.window?.decorView?.post { syncSystemBarsAppearance() }
    syncSystemBarsAppearance()

    if (reachesTopEdge) {
      val fullHeight = decor.height.coerceAtLeast(1)
      val peekHeight = if (singleDetent) fullHeight else (fullHeight * initialFraction).toInt()
      sheet.layoutParams.height = fullHeight
      sheet.requestLayout()

      val maxCornerPx = GraceUIKitHelpers.dp(sheet.context, 28f).toFloat()
      val dragRampPx = GraceUIKitHelpers.dp(sheet.context, 48f).toFloat().coerceAtLeast(1f)
      configureBehavior(
        behavior = sheetDialog.behavior,
        singleDetent = singleDetent,
        peekHeight = peekHeight,
        removeExpandedCorners = true,
        handleStateChanged = { newState, bottomSheet ->
          if (newState == BottomSheetBehavior.STATE_EXPANDED) {
            applyCornerRadius(0f)
            applyDynamicTopClearance(0)
            syncSystemBarsAppearance()
          } else if (newState == BottomSheetBehavior.STATE_COLLAPSED) {
            val top = bottomSheet.top.coerceAtLeast(0)
            applyCornerRadius(maxCornerPx * (top / dragRampPx).coerceIn(0f, 1f))
            applyDynamicTopClearance(top)
            syncSystemBarsAppearance()
          }
        },
        handleSlide = { bottomSheet ->
          val top = bottomSheet.top.coerceAtLeast(0)
          val progress = (top / dragRampPx).coerceIn(0f, 1f)
          applyCornerRadius(maxCornerPx * progress)
          applyDynamicTopClearance(top)
          syncSystemBarsAppearance()
        },
      )
      val initialTop = if (singleDetent) 0 else (fullHeight - peekHeight).coerceAtLeast(0)
      applyCornerRadius(maxCornerPx * (initialTop / dragRampPx).coerceIn(0f, 1f))
      applyDynamicTopClearance(initialTop)
      val initialIme =
        ViewCompat.getRootWindowInsets(sheet)?.getInsets(WindowInsetsCompat.Type.ime())?.bottom
          ?: lastImeBottomPx
      if (initialIme > 0) applyImeInsets(initialIme)
      return
    }

    val screenHeight = (decor.height - statusBar).coerceAtLeast(1)
    val maxHeight = (screenHeight * maxFraction).toInt()
    val peekHeight = (screenHeight * initialFraction).toInt()
    baseMaxHeightPx = maxHeight
    basePeekHeightPx = peekHeight
    maxSheetHeightPx = screenHeight
    sheet.layoutParams.height = maxHeight
    sheet.requestLayout()
    configureBehavior(
      behavior = sheetDialog.behavior,
      singleDetent = singleDetent,
      peekHeight = peekHeight,
      removeExpandedCorners = false,
    )
    val initialIme =
      ViewCompat.getRootWindowInsets(sheet)?.getInsets(WindowInsetsCompat.Type.ime())?.bottom
        ?: lastImeBottomPx
    if (initialIme > 0) applyImeInsets(initialIme)
  }

  private fun configureBehavior(
    behavior: BottomSheetBehavior<FrameLayout>,
    singleDetent: Boolean,
    peekHeight: Int,
    removeExpandedCorners: Boolean,
    handleStateChanged: ((Int, View) -> Unit)? = null,
    handleSlide: ((View) -> Unit)? = null,
  ) {
    behavior.apply {
      isGestureInsetBottomIgnored = true
      setShouldRemoveExpandedCorners(removeExpandedCorners)
      hideFriction = 0.45f
      significantVelocityThreshold = 260
      skipCollapsed = singleDetent
      this.peekHeight = peekHeight
      state = if (singleDetent) {
        BottomSheetBehavior.STATE_EXPANDED
      } else {
        BottomSheetBehavior.STATE_COLLAPSED
      }
      if (handleStateChanged != null || handleSlide != null) {
        addBottomSheetCallback(
          object : BottomSheetBehavior.BottomSheetCallback() {
            override fun onStateChanged(bottomSheet: View, newState: Int) {
              handleStateChanged?.invoke(newState, bottomSheet)
            }

            override fun onSlide(bottomSheet: View, slideOffset: Float) {
              handleSlide?.invoke(bottomSheet)
            }
          },
        )
      }
    }
  }

  override fun onDestroyView() {
    rootContainer?.removeCallbacks(scrollFocusedInputRunnable)
    GraceUIKitHelpers.unregisterThemeListener(this)
    sheetView = null
    rootContainer = null
    super.onDestroyView()
  }

  override fun onCancel(dialog: DialogInterface) {
    super.onCancel(dialog)
    notifyUserDismissed()
  }

  override fun onDismiss(dialog: DialogInterface) {
    super.onDismiss(dialog)
    notifyUserDismissed()
  }
}

class GraceFullScreenModalFragment : DialogFragment() {
  private lateinit var contentContainer: FragmentContainerView

  override fun onCreateDialog(savedInstanceState: Bundle?): Dialog {
    val dialog = ComponentDialog(
      GraceUIKitHelpers.themedContext(),
      MaterialR.style.Theme_Material3Expressive_DynamicColors_DayNight_NoActionBar,
    )
    dialog.window?.apply {
      setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
      setWindowAnimations(android.R.style.Animation_Activity)
      @Suppress("DEPRECATION")
      setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    }
    return dialog
  }

  override fun onCreateView(
    inflater: LayoutInflater,
    container: ViewGroup?,
    savedInstanceState: Bundle?,
  ): View {
    val context = GraceUIKitHelpers.themedContext()
    contentContainer = FragmentContainerView(context).apply {
      id = View.generateViewId()
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
    }
    return contentContainer
  }

  override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
    super.onViewCreated(view, savedInstanceState)
    attachModalContent(contentContainer.id)
  }

  override fun onCancel(dialog: DialogInterface) {
    super.onCancel(dialog)
    notifyUserDismissed()
  }

  override fun onDismiss(dialog: DialogInterface) {
    super.onDismiss(dialog)
    notifyUserDismissed()
  }
}

private fun DialogFragment.resolveModalOwner(): HybridModalScreen? {
  val id = arguments?.getString(HybridModalScreen.ARG_MODAL_ID) ?: return null
  return HybridModalScreen.ownerRegistry[id]
}

private fun DialogFragment.attachModalContent(containerId: Int) {
  val owner = resolveModalOwner()
  if (owner == null) {
    dismissAllowingStateLoss()
    return
  }
  val child = owner.contentController.fragment
  if (!child.isAdded) {
    childFragmentManager.beginTransaction().add(containerId, child).commitNow()
  }
}

private fun DialogFragment.notifyUserDismissed() {
  resolveModalOwner()?.handleUserDismissed(this)
}
