# Reader Mini

A minimalist, keyboard-driven RSS/Atom reader for Chromium browsers. Reader Mini combines a compact phone-style reel preview in the toolbar popup with a fast, Google Reader-inspired three-pane workspace.

![Manifest](https://img.shields.io/badge/Manifest-V3-1a73e8)
![Dependencies](https://img.shields.io/badge/dependencies-none-2ea44f)
![Build](https://img.shields.io/badge/build-no%20build%20step-orange)
![License](https://img.shields.io/badge/license-MIT-blue)

## Features

### Phone-style toolbar preview

- Fixed **375 × 600** rounded phone screen with a floating bezel and inner display.
- Vertical reel of article cards with mouse-wheel and keyboard snap navigation.
- **Catch-Up**, **Unread**, and **Starred** filters with a live card counter.
- Cards show the feed name, relative time, cover image when available, headline, excerpt, star/read actions, and **Read More**.
- The active card is marked as read after it has been visible for about 1.5 seconds.
- A floating subscribe pill appears when the current page exposes an unsubscribed RSS/Atom or YouTube feed.
- Compact popup search filters the current card set.

### Full reader workspace

- Classic three-pane layout: subscriptions, article list, and reading pane.
- **All Items**, **Unread**, and **Starred** views plus per-feed filtering and unread counts.
- Add feeds by direct feed URL, website URL, or YouTube channel URL.
- Automatic RSS/Atom feed discovery from page `<link rel="alternate">` tags.
- YouTube channel metadata detection and conversion to the channel RSS feed.
- Full-text search across titles, authors, feed names, URLs, and article summaries.
- OPML import and export for moving subscriptions between readers.
- Starred articles and read/unread state are preserved across feed refreshes.
- Responsive layout: the desktop workspace collapses to a single-column mobile view with a slide-over subscription drawer.
- Keyboard shortcuts for reading, navigation, search, refresh, and opening the original article.

### Security and privacy

- Article HTML is sanitized before rendering. Scripts, frames, forms, SVG/script content, event-handler attributes, unsafe URLs, and dangerous embedded content are removed.
- The service worker uses a small custom XML parser instead of `DOMParser`, which is unavailable in Manifest V3 service workers.
- No analytics, tracking, accounts, or external Reader Mini service.
- Subscriptions, articles, and read/star state are stored locally with `chrome.storage.local`.
- Network requests are made only to the feeds and websites you add or browse for feed discovery.

## Install from source

Reader Mini currently runs as an unpacked extension.

1. Clone this repository:

   ```bash
   git clone https://github.com/pytxt/reader-mini.git
   ```

2. Open your Chromium browser's extensions page:

   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`

3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select the cloned `reader-mini` folder — the folder that contains `manifest.json`.
6. Pin Reader Mini to the toolbar if desired.

After pulling updates, return to the extensions page and click **Reload** on Reader Mini. Refresh already-open web pages so the content script can run there again.

## Quick start

1. Click the Reader Mini toolbar icon to open the phone reel.
2. Open **Full View ↗** for the complete three-pane reader.
3. Use **+ Add Feed** in the sidebar to paste:
   - an RSS or Atom feed URL,
   - a website URL with feed autodiscovery, or
   - a YouTube channel URL.
4. Alternatively, open a website with an RSS/Atom feed and click **Subscribe: \<site name\>** in the popup.
5. Use **Refresh** to fetch new articles immediately. Feeds also refresh automatically every 30 minutes.
6. Use **Export OPML** to back up subscriptions or **Import OPML** to bring in an existing feed list.

## Keyboard shortcuts

### Full reader

| Shortcut | Action |
| --- | --- |
| `j` | Select the next article and mark it read |
| `k` | Select the previous article |
| `m` | Toggle read/unread for the selected article |
| `s` | Star or unstar the selected article |
| `v` | Open the original article in a new tab |
| `r` | Refresh all feeds |
| `/` | Focus reader search |
| `Enter` | Apply search immediately while the search field is focused |
| `Esc` | Clear search, close popovers/drawers, or exit mobile reading view |

### Phone popup

| Shortcut | Action |
| --- | --- |
| `ArrowDown` or `j` | Move to the next card |
| `ArrowUp` or `k` | Move to the previous card |
| `s` | Toggle star on the active card |
| `m` | Toggle read/unread on the active card |
| `r` | Refresh feeds |
| `Esc` | Close popup search |

Keyboard shortcuts are ignored while typing in form fields, except for search-specific `Enter` and `Escape` handling.

## Search

The full reader search field appears below the article-list header. Search terms are combined with AND logic and match:

- article titles,
- authors,
- feed titles,
- article URLs, and
- plain-text article summaries.

Search applies within the current view, so you can search all items, unread items, starred items, or one selected feed. The popup includes a smaller search field that filters the current Catch-Up, Unread, or Starred reel.

## Project structure

```text
reader-mini/
├── manifest.json      # Manifest V3 configuration, permissions, popup and content script
├── background.js      # Service worker: feed fetching, XML/OPML parsing, storage, alarms, badges
├── content.js         # Page feed discovery and YouTube channel metadata detection
├── popup.html         # Phone-style reel popup markup
├── popup.css          # Phone frame, reel, cards, popup search and responsive popup styles
├── popup.js           # Reel rendering, snap navigation, popup search and popup actions
├── reader.html        # Full three-pane reader markup
├── reader.css         # Full reader layout, editorial theme and responsive styles
├── reader.js          # Reader rendering, sanitization, search, shortcuts and state updates
├── icons/             # Extension icons in 16, 48 and 128 pixel sizes
├── CONTRIBUTING.md    # Development and pull-request guidelines
├── SECURITY.md        # Security reporting and extension security model
├── CODE_OF_CONDUCT.md # Community behavior guidelines
└── LICENSE            # MIT license
```

## Data and permissions

| Permission | Why it is used |
| --- | --- |
| `storage` | Save subscriptions, cached articles, read state, starred state and UI data. |
| `unlimitedStorage` | Allow article caches and feed history to grow beyond the default storage quota. |
| `alarms` | Schedule feed refreshes every 30 minutes. |
| `activeTab` | Support feed detection and reader/focus actions involving the active tab. |
| `host_permissions` for `http://*/*` and `https://*/*` | Fetch feeds, discover feeds on websites, and run the feed-detection content script. |

Reader Mini does not require an account. Feed data is stored in the browser's local extension storage.

## Development

Reader Mini intentionally uses **no framework, package manager, bundler, TypeScript, or build pipeline**. The extension runs directly from the source files.

### Syntax checks

Node.js can check the JavaScript files:

```bash
node --check background.js
node --check content.js
node --check popup.js
node --check reader.js
```

Validate the manifest with PowerShell:

```powershell
Get-Content manifest.json -Raw | ConvertFrom-Json
```

### Manual verification checklist

Before submitting a change, verify the relevant flows in a real Chromium browser:

1. Load the unpacked extension without errors.
2. Add a direct RSS feed and a website URL that uses feed autodiscovery.
3. Open a page with `<link rel="alternate" type="application/rss+xml">` and confirm the detected-feed pill/badge.
4. Open the popup and verify wheel/keyboard card navigation, auto-read, star/read actions, search, and **Read More**.
5. Open the full reader and verify filters, feed selection, search, shortcuts, OPML export/import, and article sanitization.
6. Resize to a narrow viewport and verify the mobile list/reading/drawer behavior.
7. Check the browser console and extension service-worker console for errors.

More detail is available in [CONTRIBUTING.md](CONTRIBUTING.md).

## Contributing

Issues, feature requests, documentation improvements, and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before participating.

For security issues, follow [SECURITY.md](SECURITY.md) rather than opening a public issue.

## License

Reader Mini is released under the [MIT License](LICENSE).
