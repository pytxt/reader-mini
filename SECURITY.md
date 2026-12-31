# Security Policy

## Supported versions

Security fixes are provided for the latest `1.x` release on the main branch. Older unpacked copies should be updated to the latest commit or release.

| Version | Supported |
| --- | --- |
| `1.x` | Yes |
| Older | Best effort only |

## Reporting a vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Use GitHub's private vulnerability reporting flow:

1. Open the repository's **Security** tab.
2. Click **Report a vulnerability**.
3. Provide the details requested below.

If private vulnerability reporting is unavailable, contact the maintainer through the GitHub account [@pytxt](https://github.com/pytxt) without posting exploit details publicly.

### What to include

- A clear description of the issue and its impact.
- Steps to reproduce the problem.
- A minimal feed, OPML file, HTML snippet, or extension state needed to reproduce it.
- The Reader Mini version/commit, browser, and browser version.
- Any relevant console errors.
- A suggested fix, if you have one.

Please avoid including private feed URLs, cookies, tokens, or personal data in the report. Redact secrets before sharing logs.

## Response process

The maintainer will try to:

1. Acknowledge the report within a reasonable time.
2. Reproduce and assess the issue.
3. Prepare and test a fix.
4. Publish the fix and release notes.
5. Credit the reporter when appropriate and desired.

Disclosure timing may be coordinated so users have time to update before technical details are published.

## Security model

Reader Mini handles untrusted data from remote feeds and web pages. The main protections are:

- **No remote code loading.** The extension does not load JavaScript from feeds, remote servers, or CDNs.
- **Service-worker XML parsing without a DOM.** `background.js` uses a constrained custom parser for RSS, Atom, and OPML rather than executing feed content as HTML.
- **Sanitized article rendering.** Reader and popup views convert article content to safe DOM nodes or plain text. Dangerous tags such as scripts, frames, objects, forms, SVG/script content, and embedded content are removed; event-handler attributes and unsafe URL schemes are stripped.
- **Safe links and images.** Links are restricted to safe web/mail schemes where applicable, external links use `noopener`/`noreferrer`, and image sources are restricted to HTTP(S) or safe image data URLs.
- **Local storage.** Subscriptions, articles, and settings are stored in `chrome.storage.local`; Reader Mini does not operate an account or analytics service.
- **Minimal permissions.** Permissions are used for local storage, scheduled refresh, active-tab feed detection, and fetching feeds/websites.

## Scope

Security reports are especially welcome for:

- Script execution or HTML injection in the reader or popup.
- Unsafe handling of feed URLs, OPML URLs, or YouTube metadata.
- Cross-site request issues involving extension messages.
- Permission misuse or leakage of browsing/feed data.
- Denial of service through malformed feeds or OPML files.
- Issues in the custom XML/OPML parser.

The following are generally out of scope unless they demonstrate a concrete security impact:

- Missing security headers on third-party feed servers.
- Vulnerabilities in the browser itself.
- Social engineering.
- Reports from automated scanners without a demonstrated exploit.

Thank you for helping keep Reader Mini and its users safe.
