# Puts AppReader in Android's Share menu for links and text: whatever is
# shared is kept until the app takes it (window.AppReaderShare.takeShared()),
# and the page is told ("appreader-share") when more arrives while it's open.
# The app then saves the link to Read later (apps/web/src/platform/share.ts).
#
# Usage (from apps/desktop): python3 ../../scripts/android/patch_share.py
import pathlib, re, sys

root = pathlib.Path("src-tauri/gen/android/app/src/main")
manifest = root / "AndroidManifest.xml"
m = manifest.read_text()
if "android.intent.action.SEND" not in m:
    act = re.search(r'<activity\b[^>]*android:name="\.MainActivity"[^>]*>', m, re.S)
    if not act:
        sys.exit("patch_share: no .MainActivity <activity> in AndroidManifest.xml")
    tag = act.group(0)
    # One running app: a share goes to it rather than opening a second copy.
    if "launchMode" not in tag:
        tag2 = tag.replace("<activity", '<activity android:launchMode="singleTask"', 1)
    else:
        tag2 = re.sub(r'android:launchMode="[^"]*"', 'android:launchMode="singleTask"', tag)
    flt = (
        "\n            <intent-filter>\n"
        '                <action android:name="android.intent.action.SEND" />\n'
        '                <category android:name="android.intent.category.DEFAULT" />\n'
        '                <data android:mimeType="text/plain" />\n'
        "            </intent-filter>"
    )
    m = m.replace(tag, tag2 + flt, 1)
    manifest.write_text(m)

acts = list(root.glob("java/**/MainActivity.kt"))
if len(acts) != 1:
    sys.exit(f"patch_share: expected one MainActivity.kt, found {acts}")
act = acts[0]
k = act.read_text()
if "AppReaderShare" in k:
    print("patch_share: already patched")
    sys.exit(0)
if "override fun onWebViewCreate(webView: WebView) {" not in k:
    sys.exit("patch_share: run patch_local_network.py first (it adds onWebViewCreate)")

for i in ["android.content.Intent", "android.os.Bundle"]:
    if f"import {i}\n" not in k:
        pkg = re.search(r"^package .*$", k, re.M)
        k = k[: pkg.end()] + f"\nimport {i}" + k[pkg.end():]

k = k.replace(
    "    webView.addJavascriptInterface(LocalNetworkBridge(), \"AppReaderAndroid\")",
    "    webView.addJavascriptInterface(LocalNetworkBridge(), \"AppReaderAndroid\")\n"
    "    webView.addJavascriptInterface(ShareBridge(), \"AppReaderShare\")\n"
    "    shareView = webView",
    1,
)

members = '''
  // AppReader: text shared from other apps (Share → AppReader), waiting for
  // the page to take it.
  private val shared = java.util.concurrent.ConcurrentLinkedQueue<String>()
  @Volatile private var shareView: WebView? = null

ON_CREATE
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    if (keepShared(intent)) {
      shareView?.post { shareView?.evaluateJavascript("window.dispatchEvent(new Event('appreader-share'))", null) }
    }
  }

  private fun keepShared(intent: Intent?): Boolean {
    if (intent?.action != Intent.ACTION_SEND) return false
    val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
    val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
    val all = listOf(subject, text).filter { it.isNotEmpty() }.joinToString(" ")
    if (all.isEmpty()) return false
    shared.add(all)
    return true
  }

  inner class ShareBridge {
    @JavascriptInterface
    fun takeShared(): String = shared.poll() ?: ""
  }
'''
# Keep what started the app. Not again when Android recreates the activity
# (e.g. after rotating). Tauri's template may already have an onCreate.
keep = "    // AppReader: a share that started the app (not again when Android recreates it).\n    if (savedInstanceState == null) keepShared(intent)\n"
existing = re.search(r"override fun onCreate\(savedInstanceState: Bundle\?\)\s*\{[^}]*?super\.onCreate\(savedInstanceState\)\n", k)
if existing:
    k = k[: existing.end()] + keep + k[existing.end():]
    members = members.replace("ON_CREATE\n", "")
else:
    members = members.replace("ON_CREATE\n", "  override fun onCreate(savedInstanceState: Bundle?) {\n    super.onCreate(savedInstanceState)\n" + keep + "  }\n")
if not re.search(r"class MainActivity\s*:\s*TauriActivity\(\)\s*\{", k):
    k = re.sub(r"(class MainActivity\s*:\s*TauriActivity\(\))\s*$", r"\1 {\n}", k, count=1, flags=re.M)
k = re.sub(r"(class MainActivity\s*:\s*TauriActivity\(\)\s*\{)", lambda mm: mm.group(1) + members, k, count=1)
if k.count("fun onCreate(") != 1 or "keepShared(intent)" not in k:
    sys.exit("patch_share: couldn't add the share hook to onCreate")
act.write_text(k)
print("patch_share: Share → AppReader added")
