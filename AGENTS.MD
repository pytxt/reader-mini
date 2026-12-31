# Project Rules
- Build a Chrome/Edge/Brave Manifest V3 browser extension using plain HTML, CSS, and vanilla JavaScript.
- Do not use React, TypeScript, Vite, Webpack, npm packages, or multi-file build pipelines.
- Keep the file set minimal: `manifest.json`, `background.js`, `content.js`, `reader.html`, `reader.css`, `reader.js`, and `icons/` (optional simple SVG/PNG placeholders).
- Include `"storage"`, `"unlimitedStorage"`, and `"alarms"` permissions, plus `"host_permissions": ["https://*/*", "http://*/*"]`.
- Remember MV3 service workers (`background.js`) do not have `DOMParser`; do XML parsing inside `reader.js` or use a safe tag-extraction helper in `background.js` and never use `innerHTML` on raw untrusted XML without sanitization.
- On Windows PowerShell, run commands separately (never chain with `&&`).
- Verify `manifest.json` with a quick JSON parse check after edits.
