# AppReader browser extension

Saves web pages to your AppReader library to read later, like Raindrop or
Pocket, through your own AppReader sync server ([setup](SYNC-SETUP.md)).
Pages are saved as clean articles (no menus, ads or scripts) with their
pictures, so they read offline. They arrive in **Read later** in the app on
all your devices, and you can highlight them like a book.

Works in Chrome, Edge, Brave and other Chromium browsers, and in Firefox
121 or newer.

## Install

The extension isn't in the browser stores yet. Download the zip for your
browser from the latest release (`AppReader_extension_<version>_chrome.zip`
or `…_firefox.zip`), then:

- **Chrome, Edge, Brave:** unzip it into a folder you'll keep. Open
  `chrome://extensions` (`edge://extensions` in Edge), turn on **Developer
  mode**, click **Load unpacked** and pick the folder.
- **Firefox:** open `about:debugging#/runtime/this-firefox`, click **Load
  Temporary Add-on…** and pick the zip. Firefox removes temporary add-ons when
  it restarts; to keep it, the add-on has to be signed by Mozilla (upload the
  zip to addons.mozilla.org as an unlisted add-on, which is free).

The options page opens after installing. Enter your sync server's address
and your AppReader username and password. The extension signs in as a device
called "Browser extension" and keeps only that device's own key, never your
password; you can sign it out from the app (**Sync → Your devices and
password**) like any other device.

## Saving

- Click the **AppReader** button in the toolbar, add tags if you like, and
  **Save**. It says if the page is already in your library.
- Right-click a page → **Save page to AppReader**, or a link → **Save link to
  AppReader**.
- Press **Alt+Shift+S** on a page (change it at `chrome://extensions/shortcuts`
  or in Firefox's add-on settings).

The button shows ✓ when a page is saved, = when it was already saved, and ! if
saving failed (hover over it to see why).

## What is sent

- **Save page** (button, menu, shortcut) sends the page as you see it, so
  pages you're signed in to are saved, not their sign-in page. The extension
  can read a page only when you click its button, menu item or shortcut
  (Chrome's "activeTab"); it has no access to sites otherwise.
- **Save link** sends only the address; your sync server downloads the page.
  Pages behind a sign-in can't be saved this way.
- Pictures are downloaded by the server and stored inside the article (up to
  2 MB each, 12 MB per page). Pictures it can't download, such as ones that
  need your sign-in, are left out.

Everything goes only to your own sync server.
