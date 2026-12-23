package com.margelo.nitro.app.graceuikit

import android.graphics.Typeface
import android.util.TypedValue
import android.view.Gravity
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.TextView
import android.widget.Toolbar
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.util.WeakHashMap

/**
 * Configures the hosting `NavigationStackScreenView` Android `Toolbar` with a T3 Code Nitro-style
 * connected M3E `SplitButtonGroup` and animated expanding `ToolbarSearch`.
 */
class HybridNavigationBarItems
private constructor(
  override val nativeState: ViewState,
) : HybridNavigationBarItemsSpec(), NativeView, ViewOperations by nativeState, ThemeRefreshable {

  private var configuredToolbar: Toolbar? = null
  private var onSearchTextChanged: Callback<(String) -> Unit>? = null
  private var onSearchActiveChanged: Callback<(Boolean) -> Unit>? = null
  private var onSearchSubmitted: Callback<(String) -> Unit>? = null
  private var onFilterSelected: Callback<(String) -> Unit>? = null
  private var onActionSelected: Callback<(String) -> Unit>? = null
  private var lastSignature: String? = null
  private var lastTitleSignature: String? = null
  private var dirty = false
  private var pendingApply = false
  private var wasShown = false
  private var searchBack: OnBackPressedCallback? = null

  private val chromeListener: () -> Unit = {
    lastSignature = null
    lastTitleSignature = null
    scheduleApply()
  }

  private val visibilityListener = ViewTreeObserver.OnPreDrawListener {
    val shown = isHostFragmentVisible()
    if (shown && (!wasShown || pendingApply)) {
      wasShown = true
      val current = configuredToolbar
      if (current == null || activeOwnerByToolbar[current] !== this) {
        lastSignature = null
        lastTitleSignature = null
      }
      pendingApply = false
      scheduleApply()
    } else if (!shown && wasShown) {
      wasShown = false
      val current = configuredToolbar
      if (current != null && searchByToolbar[current]?.isBackGestureActive != true) {
        dismissSearch(current)
      }
    }
    true
  }

  override var leadingTitle: String? = null
    set(value) {
      if (field == value) return
      field = value
      scheduleApply()
    }

  override var leadingSubtitle: String? = null
    set(value) {
      if (field == value) return
      field = value
      scheduleApply()
    }

  override var searchPlaceholder: String? = null
    set(value) {
      if (field == value) return
      field = value
      scheduleApply()
    }

  override var filters: Array<GraceNavFilter> = emptyArray()
    set(value) {
      field = value
      scheduleApply()
    }

  override var filterTitle: String? = null
    set(value) {
      if (field == value) return
      field = value
      scheduleApply()
    }

  override var actions: Array<GraceNavAction> = emptyArray()
    set(value) {
      field = value
      scheduleApply()
    }

  override var menuItems: Array<GraceMenuItem> = emptyArray()
    set(value) {
      field = value
      scheduleApply()
    }

  override var menuTitle: String? = null
    set(value) {
      if (field == value) return
      field = value
      scheduleApply()
    }

  override fun setOnSearchTextChanged(listener: Callback<(String) -> Unit>?) {
    onSearchTextChanged = listener
  }

  override fun setOnSearchActiveChanged(listener: Callback<(Boolean) -> Unit>?) {
    onSearchActiveChanged = listener
  }

  override fun setOnSearchSubmitted(listener: Callback<(String) -> Unit>?) {
    onSearchSubmitted = listener
  }

  override fun setSearchText(text: String) {
    nativeState.view.post {
      val toolbar = configuredToolbar ?: findHostingToolbar() ?: return@post
      searchByToolbar[toolbar]?.setText(text)
    }
  }

  override fun dismissSearch() {
    nativeState.view.post {
      val toolbar = configuredToolbar ?: findHostingToolbar() ?: return@post
      searchByToolbar[toolbar]?.close()
    }
  }

  override fun setOnFilterSelected(listener: Callback<(String) -> Unit>?) {
    onFilterSelected = listener
  }

  override fun setOnActionSelected(listener: Callback<(String) -> Unit>?) {
    onActionSelected = listener
  }

  override fun refreshTheme() {
    lastSignature = null
    lastTitleSignature = null
    scheduleApply()
  }

  private fun scheduleApply() {
    if (dirty || !nativeState.view.isAttachedToWindow) return
    dirty = true
    nativeState.view.post {
      dirty = false
      if (nativeState.view.isAttachedToWindow) applyToToolbar()
    }
  }

  private fun isHostFragmentVisible(): Boolean {
    var cursor: View? = nativeState.view
    while (cursor != null) {
      if (cursor !== nativeState.view && cursor.visibility != View.VISIBLE) return false
      val parent = cursor.parent
      cursor = parent as? View
    }
    return nativeState.view.isAttachedToWindow
  }

  private fun findHostingToolbar(): Toolbar? {
    var parent = nativeState.view.parent
    while (parent is ViewGroup) {
      for (i in 0 until parent.childCount) {
        val child = parent.getChildAt(i)
        if (child is Toolbar) return child
      }
      parent = parent.parent
    }
    return null
  }

  private fun styleToolbar(toolbar: Toolbar, palette: AndroidNavigationChrome.Palette) {
    val headerBg = AndroidNavigationChrome.headerBackground(toolbar, palette)
    toolbar.setBackgroundColor(headerBg)
    toolbar.setTitleTextColor(palette.headerFg)
    toolbar.setSubtitleTextColor(palette.headerMuted)
    toolbar.navigationIcon?.mutate()?.setTint(palette.headerFg)
    (toolbar.parent as? View)?.setBackgroundColor(headerBg)
    val currentTitle = toolbar.title?.toString()
    val currentSubtitle = toolbar.subtitle?.toString()
    val hasSubtitle = !currentSubtitle.isNullOrEmpty()
    for (i in 0 until toolbar.childCount) {
      val child = toolbar.getChildAt(i)
      if (child is TextView && child.tag != CUSTOM_TITLE_TAG) {
        val childText = child.text?.toString()
        if (hasSubtitle && childText == currentSubtitle) {
          child.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
          child.typeface = Typeface.create("sans-serif", Typeface.NORMAL)
          child.setTextColor(palette.headerMuted)
        } else if (childText == currentTitle) {
          child.setTextSize(TypedValue.COMPLEX_UNIT_SP, if (hasSubtitle) 18f else 21f)
          child.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
          child.setTextColor(palette.headerFg)
        }
      }
    }
  }

  private fun openSearch(toolbar: Toolbar, segment: View) {
    if (searchByToolbar[toolbar]?.isOpen == true) return
    val activity = runCatching { AndroidHost.activity as? ComponentActivity }.getOrNull() ?: return
    val palette = AndroidNavigationChrome.paletteFor(toolbar.context)
    lateinit var opened: ToolbarSearch
    opened = ToolbarSearch(
      toolbar = toolbar,
      palette = palette,
      hint = searchPlaceholder ?: "Search",
      onText = { onSearchTextChanged?.callAndForget(it) },
      onSubmit = { onSearchSubmitted?.callAndForget(it) },
      onClosed = { onSearchClosed(toolbar, opened) },
    )
    searchByToolbar[toolbar] = opened
    searchOwnersByToolbar[toolbar] = this
    searchBack?.remove()
    searchBack = object : OnBackPressedCallback(true) {
      override fun handleOnBackStarted(backEvent: BackEventCompat) {
        opened.beginBackGesture()
      }

      override fun handleOnBackProgressed(backEvent: BackEventCompat) {
        opened.updateBackGesture(backEvent.progress)
      }

      override fun handleOnBackCancelled() {
        opened.cancelBackGesture()
      }

      override fun handleOnBackPressed() {
        opened.commitBackGesture()
      }
    }.also { activity.onBackPressedDispatcher.addCallback(it) }
    opened.open(segment)
    onSearchActiveChanged?.callAndForget(true)
    toolbar.post { if (opened.isOpen) AndroidNavigationChrome.setSearchActive(true) }
  }

  private fun onSearchClosed(toolbar: Toolbar, closed: ToolbarSearch) {
    if (searchByToolbar[toolbar] !== closed) return
    searchByToolbar.remove(toolbar)
    searchOwnersByToolbar.remove(toolbar)
    searchBack?.remove()
    searchBack = null
    onSearchActiveChanged?.callAndForget(false)
    AndroidNavigationChrome.setSearchActive(false)
    if (pendingApply || lastSignature == null) {
      scheduleApply()
    }
  }

  private fun dismissSearch(toolbar: Toolbar) {
    val open = searchByToolbar.remove(toolbar) ?: return
    searchOwnersByToolbar.remove(toolbar)
    open.dismissNow()
    searchBack?.remove()
    searchBack = null
    onSearchActiveChanged?.callAndForget(false)
    AndroidNavigationChrome.setSearchActive(false)
    if (pendingApply || lastSignature == null) {
      scheduleApply()
    }
  }

  private fun clearToolbar() {
    val toolbar = configuredToolbar ?: return
    configuredToolbar = null
    lastSignature = null
    lastTitleSignature = null
    wasShown = false
    if (activeOwnerByToolbar[toolbar] === this) {
      activeOwnerByToolbar.remove(toolbar)
      toolbar.subtitle = null
      dismissSearch(toolbar)
      toolbar.menu.clear()
      toolbar.setOnMenuItemClickListener(null)
    }
  }

  private fun isFilterCustomized(): Boolean {
    if (filters.isEmpty()) return false
    val firstByGroup = HashSet<String>()
    for (filter in filters) {
      val isFirstInGroup = firstByGroup.add(filter.group)
      if (!isFirstInGroup && filter.on) return true
    }
    return false
  }

  private fun applyToToolbar() {
    val toolbar = findHostingToolbar() ?: return
    val visible = isHostFragmentVisible()
    val ownsToolbar = activeOwnerByToolbar[toolbar] === this
    if (!visible && !ownsToolbar) {
      wasShown = false
      pendingApply = true
      return
    }
    val palette = AndroidNavigationChrome.paletteFor(toolbar.context)
    val openSearch = searchByToolbar[toolbar]
    if (openSearch?.isOpen == true) {
      styleToolbar(toolbar, palette)
      openSearch.updatePalette(palette)
      pendingApply = true
      return
    }
    if (configuredToolbar != null && configuredToolbar !== toolbar) {
      clearToolbar()
    }
    configuredToolbar = toolbar
    wasShown = visible
    pendingApply = false
    activeOwnerByToolbar[toolbar] = this

    val titleSig = buildString {
      append(palette.headerBg).append('|').append(palette.headerFg).append('|')
      append(palette.headerMuted).append('|')
      append(leadingTitle ?: "").append('|').append(leadingSubtitle ?: "")
    }
    if (titleSig != lastTitleSignature) {
      lastTitleSignature = titleSig
      if (!leadingTitle.isNullOrEmpty()) {
        toolbar.title = leadingTitle
      }
      toolbar.subtitle = leadingSubtitle
    }
    styleToolbar(toolbar, palette)

    val iconTint = palette.headerFg
    val segmentBg = splitSegmentColor(palette)
    val filterCustomized = isFilterCustomized()
    val accentTint = GraceUIKitHelpers.activePalette?.primary ?: palette.actionBg
    val signature = buildString {
      append(iconTint).append('|').append(palette.headerBg).append('|').append(segmentBg).append('|')
      append(accentTint).append('|')
      append(searchPlaceholder ?: "").append('|')
      append(filterCustomized).append('|').append(filterTitle ?: "").append('|')
      filters.forEach { append(it.id).append(':').append(it.on).append(',') }
      append('|')
      actions.forEach { append(it.id).append(':').append(it.title).append(':').append(it.glyph).append(',') }
      append('|')
      menuItems.forEach {
        append(it.id).append(':').append(it.title).append(':').append(it.subtitle).append(':')
        append(it.icon).append(':').append(it.checked).append(':').append(it.disabled).append(',')
      }
    }
    if (signature == lastSignature) return
    lastSignature = signature

    val menu = toolbar.menu
    menu.clear()

    val context = toolbar.context
    val group = SplitButtonGroup(context, palette)

    val searchText = searchPlaceholder
    if (searchText != null) {
      tintedGlyphDrawable(context, GLYPH_SEARCH, iconTint)?.let { icon ->
        group.addIcon(icon, searchText) { segment -> openSearch(toolbar, segment) }
      }
    }

    if (filters.isNotEmpty()) {
      val filterIconTint = if (filterCustomized) accentTint else iconTint
      tintedGlyphDrawable(context, GLYPH_FILTER, filterIconTint)?.let { icon ->
        group.addIcon(icon, filterTitle ?: "Sort and filter") { segment ->
          val items = filters.map { entry ->
            GraceMenuItem(
              id = entry.id,
              title = entry.title,
              subtitle = entry.subtitle ?: "",
              icon = entry.glyph ?: "",
              checked = entry.on,
              destructive = false,
              disabled = false,
              section = entry.group,
            )
          }
          GraceMenu.show(
            anchor = segment,
            items = items,
            title = filterTitle ?: "Sort & filter",
            gravity = Gravity.END,
          ) { id ->
            onFilterSelected?.callAndForget(id)
          }
        }
      }
    }

    actions.forEach { action ->
      val onPress: (View) -> Unit = { onActionSelected?.callAndForget(action.id) }
      val icon = if (action.glyph.isNotEmpty()) {
        tintedGlyphDrawable(context, action.glyph, iconTint)
      } else {
        null
      }
      if (icon != null) {
        group.addIcon(icon, action.title, onPress)
      } else {
        group.addText(action.title, onPress)
      }
    }

    if (menuItems.isNotEmpty()) {
      tintedGlyphDrawable(context, GLYPH_MORE, iconTint)?.let { icon ->
        group.addIcon(icon, menuTitle ?: "More options") { segment ->
          GraceMenu.show(
            anchor = segment,
            items = menuItems.toList(),
            title = menuTitle,
            gravity = Gravity.END,
          ) { id ->
            onActionSelected?.callAndForget(id)
          }
        }
      }
    }

    if (group.childCount > 0) {
      val item = menu.add(Menu.NONE, ID_GROUP, 0, "")
      item.actionView = group
      item.setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
    }
    toolbar.setOnMenuItemClickListener(null)
  }

  init {
    nativeState.bind(this)
    nativeState.view.visibility = View.GONE
    nativeState.view.addOnAttachStateChangeListener(
      object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {
          dirty = false
          GraceUIKitHelpers.registerThemeListener(this@HybridNavigationBarItems)
          AndroidNavigationChrome.addListener(chromeListener)
          v.viewTreeObserver.addOnPreDrawListener(visibilityListener)
          v.post { applyToToolbar() }
        }

        override fun onViewDetachedFromWindow(v: View) {
          GraceUIKitHelpers.unregisterThemeListener(this@HybridNavigationBarItems)
          AndroidNavigationChrome.removeListener(chromeListener)
          v.viewTreeObserver.removeOnPreDrawListener(visibilityListener)
          clearToolbar()
        }
      },
    )
  }

  companion object : HybridNavigationBarItemsSpec.Companion {
    private val activeOwnerByToolbar = WeakHashMap<Toolbar, HybridNavigationBarItems>()
    private val searchByToolbar = WeakHashMap<Toolbar, ToolbarSearch>()
    private val searchOwnersByToolbar = WeakHashMap<Toolbar, HybridNavigationBarItems>()
    private const val CUSTOM_TITLE_TAG = "t3_custom_title"
    private const val ID_GROUP = 1001
    private const val GLYPH_SEARCH = "\ue8b6"
    private const val GLYPH_FILTER = "\ue164"
    private const val GLYPH_MORE = "\ueae1"

    internal fun dismissAllActiveSearches() {
      val entries = searchOwnersByToolbar.entries.toList()
      for ((toolbar, owner) in entries) {
        if (searchByToolbar[toolbar]?.isBackGestureActive == true) continue
        owner.dismissSearch(toolbar)
      }
    }

    override fun constructor(): HybridNavigationBarItems {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridNavigationBarItems(ViewState(view))
    }
  }
}
