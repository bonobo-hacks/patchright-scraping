# Patchright capture

Patchright-based tool for capturing a site's JS bundles, inline scripts, and page HTML — a faster alternative to manually "Save As" per page.

Patchright is a wrapper on playright for undetected scraping.

## Setup

```bash
npm init -y
npm install patchright
npx patchright install chromium
```

## Usage

1. Open `capture-scripts.js` and set `TARGET_URL` to the site you want to capture.
2. Run it:
    ```bash
    node capture-scripts.js
    ```
3. A visible Chromium window opens. Click through nav menus, tabs, modals, "load more" buttons, etc. to trigger route-based code splitting and lazy-loaded content.
4. Close the browser window when done, or let it time out on its own (default: 5 minutes — see `MANUAL_INTERACTION_MS`).

## Output structure

Everything is written to `./captured-scripts/`:

```
captured-scripts/
├── manifest_playwright.json      # index of every file captured, with source URL/type/size
├── <name>_<hash>.js               # network-loaded JS bundles (script src + dynamic imports)
├── <name>_<hash>.js.map           # source maps, where referenced and available
└── pages/
    ├── raw_<path>_<hash>.html         # server HTML response, before JS runs
    ├── dom_<path>_<hash>.html         # live DOM snapshot (post-hydration), taken on load,
    │                                  # after autoscroll, and every 15s during manual clicking
    └── <path>_<hash>_inline.js        # ALL inline <script> blocks found for that page, one
                                        # file per page (not per snapshot) — see below
```

Hashes are short (6 hex chars) and placed at the end of the filename, right before the extension.

| What                | Where                                            | Notes                                                           |
| ------------------- | ------------------------------------------------ | --------------------------------------------------------------- |
| External JS bundles | `captured-scripts/*.js`                          | Deduped by URL                                                  |
| Source maps         | `captured-scripts/*.js.map`                      | Only saved if referenced in a bundle                            |
| Raw server HTML     | `captured-scripts/pages/raw_*.html`              | Pre-JS, as sent by the server                                   |
| Rendered DOM HTML   | `captured-scripts/pages/dom_*.html`              | Post-JS, re-snapshotted periodically to catch SPA route changes |
| Inline scripts      | `captured-scripts/pages/<path>_<hash>_inline.js` | One file per page — see below                                   |
| Full manifest       | `captured-scripts/manifest_playwright.json`      | One entry per saved file                                        |

### Inline scripts (one file per page)

Inline scripts are keyed by page URL, not by snapshot. Every raw HTML response and every DOM
snapshot for a given page is scanned for inline `<script>` blocks, and any block whose content
hasn't already been seen _for that page_ is appended to a single `<path>_<hash>_inline.js` file.
Each entry is header-commented with which snapshot it was first seen in and when:

```js
// ============================================================
// Inline script #0 (hash a1b2c3)
// First seen in: raw_products_4f9c21_a1b2c3.html
// Captured: 2026-09-15T10:23:45.123Z
// ============================================================

<script content>
```

This means:

- Reloading the page, or the periodic DOM re-snapshot during manual interaction, won't create a
  new inline-script file or duplicate an already-captured block — it just adds anything new to
  the existing file for that page.
- You get a single, readable "here's everything inline on this page" file instead of dozens of
  near-identical `_inline0.js`, `_inline1.js` fragments scattered across snapshots.

### Deduping HTML snapshots

Raw and DOM HTML snapshots are deduped by content hash: an exact reload (byte-identical HTML)
is skipped rather than saved again. Note this is content-based, not URL-based — if a page has
dynamic bits (CSRF tokens, ad slots, timestamps) a reload can still produce a slightly different
hash and get saved as a new snapshot. Inline-script dedup (above) is unaffected by this, since
it dedupes each script individually rather than the whole page.

## Known limitation

Code executed via `eval()` or `new Function()` (rather than a `<script>` tag) won't be captured — it never appears in the DOM or a network response. Catching that would require hooking the JS engine directly (e.g. Chrome DevTools Protocol's `Runtime`/`Debugger` domains).

## Future Improvements

1. **Manual + Automated Scraping** - mostly automated scraping, with manual inputs for features that require authentication.
2. Resolve known limitation.
