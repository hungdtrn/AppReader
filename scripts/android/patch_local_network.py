# Adds the "Nearby devices" permission AppReader needs to reach a sync server
# (or Ollama) on the home network, and a small bridge so the app can ask for
# it. Phones that enforce Android's local network protection block apps
# without it (Chrome asks for the same permission).
#
# The same bridge turns off Android's own Copy/Share/Select all menu for text
# selected in a book, where AppReader shows its own toolbar (Highlight, Ask,
# Search, Copy). Text boxes keep Android's menu, for pasting.
#
# Usage (from apps/desktop): python3 ../../scripts/android/patch_local_network.py
import pathlib, re, sys

root = pathlib.Path("src-tauri/gen/android/app/src/main")
manifest = root / "AndroidManifest.xml"
m = manifest.read_text()
# Android 13-16: NEARBY_WIFI_DEVICES ("Nearby devices"). Android 17+:
# ACCESS_LOCAL_NETWORK, in the same "Nearby devices" group.
perm = (
    '<uses-permission android:name="android.permission.NEARBY_WIFI_DEVICES" android:usesPermissionFlags="neverForLocation" />\n'
    '    <uses-permission android:name="android.permission.ACCESS_LOCAL_NETWORK" />'
)
if "NEARBY_WIFI_DEVICES" not in m:
    if "<application" not in m:
        sys.exit("patch_local_network: no <application> in AndroidManifest.xml")
    m = m.replace("<application", perm + "\n    <application", 1)
    manifest.write_text(m)

acts = list(root.glob("java/**/MainActivity.kt"))
if len(acts) != 1:
    sys.exit(f"patch_local_network: expected one MainActivity.kt, found {acts}")
act = acts[0]
k = act.read_text()
if "AppReaderAndroid" in k:
    print("patch_local_network: already patched")
    sys.exit(0)
if not re.search(r"class MainActivity\s*:\s*TauriActivity\(\)", k):
    sys.exit("patch_local_network: MainActivity doesn't extend TauriActivity()")

imports = [
    "android.content.pm.PackageManager",
    "android.os.Build",
    "android.view.ActionMode",
    "android.view.Menu",
    "android.view.MenuInflater",
    "android.view.View",
    "android.webkit.JavascriptInterface",
    "android.webkit.WebView",
    "android.widget.PopupMenu",
    "android.content.res.Configuration",
    "androidx.core.view.ViewCompat",
    "androidx.core.view.WindowCompat",
    "androidx.core.view.WindowInsetsCompat",
]
pkg = re.search(r"^package .*$", k, re.M)
add = "".join(f"\nimport {i}" for i in imports if f"import {i}\n" not in k + "\n")
k = k[: pkg.end()] + "\n" + add + k[pkg.end():]

members = '''
  // AppReader: "Nearby devices" (local network) permission, asked for by the
  // app when it can't reach a server on the home network.
  private val localNetworkPermission =
    if (Build.VERSION.SDK_INT >= 37) "android.permission.ACCESS_LOCAL_NETWORK" else "android.permission.NEARBY_WIFI_DEVICES"
  @Volatile private var localNetworkAsking = false
  // True while a book is open and no text box has focus: selecting text then
  // shows AppReader's toolbar instead of Android's menu.
  @Volatile private var bookSelection = false

  override fun onWindowStartingActionMode(callback: ActionMode.Callback?, type: Int): ActionMode? {
    if (callback == null || type != ActionMode.TYPE_FLOATING || !bookSelection) {
      return super.onWindowStartingActionMode(callback, type)
    }
    // The web view still keeps its selection and handles; only the menu is
    // left out, by running its menu callbacks on a mode that shows nothing.
    val mode = SilentActionMode(callback)
    return if (callback.onCreateActionMode(mode, mode.menu)) mode else null
  }

  private inner class SilentActionMode(private val callback: ActionMode.Callback) : ActionMode() {
    private val items: Menu = PopupMenu(this@MainActivity, window.decorView).menu
    private var finished = false
    override fun setTitle(title: CharSequence?) {}
    override fun setTitle(resId: Int) {}
    override fun setSubtitle(subtitle: CharSequence?) {}
    override fun setSubtitle(resId: Int) {}
    override fun setCustomView(view: View?) {}
    override fun invalidate() {
      if (!finished) callback.onPrepareActionMode(this, items)
    }
    override fun finish() {
      if (finished) return
      finished = true
      callback.onDestroyActionMode(this)
    }
    override fun getMenu(): Menu = items
    override fun getTitle(): CharSequence? = null
    override fun getSubtitle(): CharSequence? = null
    override fun getCustomView(): View? = null
    override fun getMenuInflater(): MenuInflater = this@MainActivity.menuInflater
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webView.addJavascriptInterface(LocalNetworkBridge(), "AppReaderAndroid")
    keepClearOfSystemBars(webView)
  }

  // AppReader: Android draws apps edge to edge (under the status bar, the
  // camera cut-out and the navigation bar). Keep the app's own bars clear of
  // them, and of the keyboard, by padding the web view's container; the
  // padding shows the app's background colour, with matching bar icons.
  private fun keepClearOfSystemBars(@Suppress("UNUSED_PARAMETER") webView: WebView) {
    // The window's content frame: the web view is placed inside it.
    val root = window.decorView.findViewById<View>(android.R.id.content)
    val night = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    root.setBackgroundColor(if (night) 0xFF16191F.toInt() else 0xFFFAF8F3.toInt())
    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = !night
      isAppearanceLightNavigationBars = !night
    }
    ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
      )
      v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(root)
  }

  inner class LocalNetworkBridge {
    @JavascriptInterface
    fun localNetworkStatus(): String = when {
      Build.VERSION.SDK_INT < 33 -> "granted"
      // Granted counts even if the prompt's answer hasn't come back yet.
      checkSelfPermission(localNetworkPermission) == PackageManager.PERMISSION_GRANTED -> "granted"
      localNetworkAsking -> "asking"
      else -> "denied"
    }

    @JavascriptInterface
    fun setBookSelection(on: Boolean) {
      bookSelection = on
    }

    @JavascriptInterface
    fun requestLocalNetwork() {
      if (Build.VERSION.SDK_INT < 33 || localNetworkAsking) return
      localNetworkAsking = true
      runOnUiThread { requestPermissions(arrayOf(localNetworkPermission)) { _ -> localNetworkAsking = false } }
    }
  }
'''
cls = re.search(r"class MainActivity\s*:\s*TauriActivity\(\)\s*(\{)?", k)
if cls.group(1):
    # Insert before the class's closing brace (the last one in the file).
    end = k.rstrip().rfind("}")
    k = k[:end] + members + "}\n"
else:
    k = k[: cls.end()].rstrip() + " {" + members + "}\n" + k[cls.end():]
act.write_text(k)
print(f"patch_local_network: permission declared, bridge added to {act}")
