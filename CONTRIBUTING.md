# Contributing to Reader Mini

Thanks for your interest in improving Reader Mini! This guide describes the project's constraints, development workflow, testing expectations, and pull-request process.

## Project principles

Reader Mini is intentionally small and dependency-free.

- Use plain **HTML, CSS, and vanilla JavaScript**.
- Do **not** add React, TypeScript, Vue, Svelte, npm packages, bundlers, transpilers, or multi-file build pipelines.
- The extension must run directly from the repository after loading it as an unpacked Manifest V3 extension.
- Keep the runtime file set small. Documentation and GitHub metadata are welcome, but generated build output and dependencies should not be committed.
- Preserve the existing user experience unless a change intentionally redesigns it. In particular, keep the keyboard-first workflow, phone reel popup, three-pane reader, and mobile behavior working.

## Before you start

1. Search existing [issues](https://github.com/pytxt/reader-mini/issues) and pull requests to avoid duplicate work.
2. For large features or visual redesigns, open an issue first to discuss scope and direction.
3. For small bug fixes or documentation improvements, feel free to open a pull request directly.

## Development setup

You need:

- A Chromium-based browser such as Chrome, Edge, Brave, or Arc.
- Git.
- Node.js is optional but useful for `node --check`.

Load the extension:

1. Clone the repository.
2. Open `chrome://extensions` or the equivalent extensions page in your browser.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the repository root containing `manifest.json`.
5. After code changes, click **Reload** on the extension card.
6. Refresh open web pages after changing `content.js`.

There is no install or build command.

## Architecture overview

| File | Responsibility |
| --- | --- |
| `manifest.json` | Manifest V3 configuration, permissions, content script, popup, icons. |
| `background.js` | Service worker: feed fetching, XML/OPML parsing, storage updates, alarms, badge state, and message actions. |
| `content.js` | Detects RSS/Atom `<link>` tags and YouTube channel metadata on web pages. |
| `popup.html`, `popup.css`, `popup.js` | Compact 375×600 phone-style reel preview. |
| `reader.html`, `reader.css`, `reader.js` | Full three-pane reader, search, sanitized article rendering, OPML UI, and keyboard shortcuts. |
| `icons/` | Toolbar and extension icons. |

### Important Manifest V3 constraints

- The background service worker has no DOM and no `DOMParser`. XML and OPML parsing must use the safe custom parser in `background.js` or another dependency-free string/tree approach.
- Never use `innerHTML` with raw feed XML or untrusted article HTML in the service worker.
- In reader/popup pages, untrusted article content must be sanitized or converted to safe DOM nodes before insertion.
- Prefer `createElement`, `textContent`, `setAttribute`, and `replaceChildren`. If HTML parsing is necessary in an extension page, use an allowlist sanitizer and remove scripts, event handlers, dangerous URLs, frames, forms, and embedded content.

## Coding guidelines

### JavaScript

- Match the existing IIFE/module style and indentation.
- Use clear function names and small focused functions.
- Keep message-action response shapes stable unless the change updates all callers and documentation.
- Handle feed failures per feed; one broken feed must not break refresh for all subscriptions.
- Preserve `isRead` and `isStarred` when merging refreshed articles.
- Avoid adding runtime dependencies.
- All user-visible strings should be plain text and rendered safely.

### CSS and layout

- Use the existing design tokens and spacing language where possible.
- Do not remove element IDs or classes used by `reader.js`, `popup.js`, tests, or mobile state classes.
- Preserve these mobile body classes:
  - `mobile-reading`
  - `mobile-sidebar-open`
- Test at desktop widths and narrow/mobile widths.
- Keep touch targets reasonably large on mobile and ensure keyboard focus states remain visible.

### HTML

- Keep markup semantic and accessible.
- Associate labels with inputs.
- Use buttons for actions and links only for navigation.
- Do not add inline scripts; Manifest V3's content security policy should remain strict.

## Validation

Before opening a pull request, run syntax checks for changed JavaScript:

```bash
node --check background.js
node --check content.js
node --check popup.js
node --check reader.js
```

If you change `manifest.json`, validate that it parses as JSON. In Windows PowerShell:

```powershell
Get-Content manifest.json -Raw | ConvertFrom-Json
```

On macOS/Linux:

```bash
node -e "JSON.parse(require('fs').readFileSync('manifest.json','utf8')); console.log('manifest.json OK')"
```

### Manual test checklist

Run the parts relevant to your change:

- [ ] The extension loads with no manifest or service-worker errors.
- [ ] The toolbar popup opens at the intended 375×600 size.
- [ ] Popup filters, search, wheel/keyboard navigation, star/read actions, auto-read, and **Read More** work.
- [ ] The full reader renders the sidebar, article list, and reading pane.
- [ ] Adding a direct feed URL works.
- [ ] Adding a website URL discovers its RSS/Atom feed.
- [ ] Detected feeds appear on pages with RSS/Atom `<link>` tags.
- [ ] YouTube channel metadata produces the expected channel RSS feed.
- [ ] Refresh isolates feed errors and preserves read/star state.
- [ ] Reader search matches expected fields and clears correctly.
- [ ] Keyboard shortcuts still work and do not fire while typing in inputs.
- [ ] OPML export produces valid XML and OPML import adds feeds.
- [ ] Untrusted article HTML cannot execute scripts or event handlers.
- [ ] Mobile width switches between list and reading views and the sidebar drawer opens/closes.
- [ ] The browser console and extension service-worker console show no new errors.

If your change affects parsing, include a small RSS/Atom/OPML sample in the pull request description or as a test fixture. Do not commit private feed data or credentials.

## Git and pull requests

### Branch naming

Use a descriptive branch name, for example:

- `fix/feed-link-parsing`
- `feat/popup-search`
- `docs/improve-install-guide`
- `style/reader-typography`

### Commit messages

Clear commit messages are appreciated. Conventional Commit prefixes are optional but useful:

- `feat:` for new features
- `fix:` for bug fixes
- `docs:` for documentation
- `style:` for visual changes
- `refactor:` for code restructuring without behavior changes
- `test:` for test-only changes
- `chore:` for maintenance

### Pull request description

Please include:

1. What changed and why.
2. Screenshots or short screen recordings for UI changes.
3. How you tested it.
4. Any breaking changes or follow-up work.
5. The checklist above, trimmed to the relevant items.

Keep pull requests focused. Large unrelated changes are harder to review and more likely to need changes.

## Reporting bugs

Use the bug-report issue template when possible. Include:

- Reader Mini version or commit SHA,
- browser and version,
- operating system,
- reproduction steps,
- expected and actual behavior,
- relevant feed URL if it is public,
- console errors from the page, popup, reader, or service worker.

Do not include private feed URLs, tokens, cookies, or personal data in public issues.

## Feature requests

Describe the problem you are trying to solve, not only the proposed solution. Include examples from other readers or workflows if helpful. Accessibility, performance, privacy, and simplicity are all important considerations.

## Questions and discussion

If something in this guide is unclear, open a documentation issue or ask in a pull request. Improvements to this guide are always welcome.

Thank you for helping make Reader Mini better!
