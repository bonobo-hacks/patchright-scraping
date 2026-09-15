const { chromium } = require("patchright");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const TARGET_URL = "https://www.example.com"; // <change-this>
const OUTPUT_DIR = "./captured-scripts";
const PAGES_DIR = path.join(OUTPUT_DIR, "pages"); // raw HTML responses + DOM snapshots
const MANUAL_INTERACTION_MS = 5 * 60 * 1000; // how long to let you click around manually
const SNAPSHOT_INTERVAL_MS = 15 * 1000; // re-snapshot the DOM this often during manual interaction
const HASH_LEN = 6; // short hash suffix used across all output filenames

if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
if (!fs.existsSync(PAGES_DIR)) fs.mkdirSync(PAGES_DIR, { recursive: true });

function shortHash(input) {
    return crypto
        .createHash("md5")
        .update(input)
        .digest("hex")
        .slice(0, HASH_LEN);
}

// Hash now sits right before the extension: name_abc123.js (previously hash-first).
function safeFilename(url) {
    const parsed = new URL(url);
    let name = path.basename(parsed.pathname) || "script";
    if (!name.endsWith(".js")) name += ".js";
    const ext = path.extname(name);
    const base = name.slice(0, -ext.length);
    return `${base}_${shortHash(url)}${ext}`;
}

function labelForUrl(url) {
    const parsed = new URL(url);
    const base =
        (parsed.pathname.replace(/\W+/g, "_") || "root") +
        (parsed.search ? "_q" : "");
    return `${base}_${shortHash(url)}`;
}

// Pulls out <script> blocks that have no src (i.e. inline code), skipping
// JSON-only blocks like application/ld+json which aren't executable JS.
function extractInlineScripts(html) {
    const results = [];
    const re = /<script((?:(?!<\/script>)[\s\S])*?)>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = re.exec(html)) !== null) {
        const attrs = match[1];
        const content = match[2].trim();
        if (!content) continue;
        if (/\bsrc\s*=/i.test(attrs)) continue; // external, already captured via network
        const typeMatch = attrs.match(/type\s*=\s*["']?([^"'>\s]+)/i);
        const type = typeMatch ? typeMatch[1].toLowerCase() : "text/javascript";
        if (type.includes("json") || type.includes("ld+json")) continue;
        results.push(content);
    }
    return results;
}

// One inline-scripts file per page, keyed by URL (not by snapshot content),
// so reloads and repeated DOM snapshots of the same page accumulate into a
// single growing file instead of spawning a new file every time. Scripts
// are deduped by content hash *within that page*, so the same inline block
// found in the raw HTML, a later DOM snapshot, or after a reload is only
// ever recorded once.
const inlinePages = new Map(); // pageLabel -> { filename, seenHashes: Set, entries: [] }

function recordInlineScripts(pageLabel, sourceLabel, html, manifest) {
    const scripts = extractInlineScripts(html);
    if (!scripts.length) return;

    let entry = inlinePages.get(pageLabel);
    if (!entry) {
        entry = {
            filename: `${pageLabel}_inline.js`,
            seenHashes: new Set(),
            entries: [],
        };
        inlinePages.set(pageLabel, entry);
    }

    let addedAny = false;
    for (const code of scripts) {
        const hash = shortHash(code);
        if (entry.seenHashes.has(hash)) continue; // already captured for this page
        entry.seenHashes.add(hash);
        entry.entries.push({
            hash,
            code,
            source: sourceLabel,
            capturedAt: new Date().toISOString(),
        });
        addedAny = true;
    }
    if (!addedAny) return; // nothing new, don't rewrite the file for no reason

    const body = entry.entries
        .map(
            (e, i) =>
                `// ${"=".repeat(60)}\n` +
                `// Inline script #${i} (hash ${e.hash})\n` +
                `// First seen in: ${e.source}\n` +
                `// Captured: ${e.capturedAt}\n` +
                `// ${"=".repeat(60)}\n\n${e.code}`,
        )
        .join("\n\n\n");

    fs.writeFileSync(path.join(PAGES_DIR, entry.filename), body);

    const manifestEntry = manifest.find(
        (m) => m.type === "inline-scripts" && m.filename === entry.filename,
    );
    if (manifestEntry) {
        manifestEntry.script_count = entry.entries.length;
    } else {
        manifest.push({
            type: "inline-scripts",
            page: pageLabel,
            filename: entry.filename,
            script_count: entry.entries.length,
        });
    }
    console.log(
        `[inline scripts] ${entry.filename} now has ${entry.entries.length} script(s)`,
    );
}

// Saves the raw/rendered HTML — deduped by content hash, so a reload that
// produces byte-identical HTML is skipped rather than saved again. (A
// reload that changes even slightly, e.g. a CSRF token or timestamp, will
// still count as "new" content and get its own file; that's an inherent
// limit of hash-based dedup.) Inline scripts are extracted and handed off
// to recordInlineScripts regardless of whether the HTML itself was new.
function saveSnapshot(pageLabel, prefix, html, seenSnapshots, manifest) {
    const snapHash = shortHash(html);
    const label = `${prefix}_${pageLabel}`;
    const snapKey = `${label}_${snapHash}`;

    recordInlineScripts(pageLabel, `${label}_${snapHash}.html`, html, manifest);

    if (seenSnapshots.has(snapKey)) return; // identical content already saved
    seenSnapshots.add(snapKey);

    const htmlFilename = `${label}_${snapHash}.html`;
    fs.writeFileSync(path.join(PAGES_DIR, htmlFilename), html);
    console.log(`[html saved] ${htmlFilename}`);
}

(async () => {
    // headless: false so the Chromium window actually opens and you can click things
    const browser = await chromium.launch({ headless: false });
    const context = await browser.newContext();
    const page = await context.newPage();

    const seen = new Set();
    const seenSnapshots = new Set();
    const manifest = [];

    // Raw HTML exactly as the server sent it, before JS runs. Inline scripts
    // present at this stage will be in here, but anything injected later by
    // client-side JS won't be — that's what the DOM snapshots below are for.
    page.on("response", async (response) => {
        const request = response.request();
        if (request.resourceType() === "document") {
            try {
                const html = await response.text();
                saveSnapshot(
                    labelForUrl(response.url()),
                    "raw",
                    html,
                    seenSnapshots,
                    manifest,
                );
            } catch (err) {
                console.warn(`[html-skip] ${response.url()} (${err.message})`);
            }
            return;
        }
        if (request.resourceType() !== "script") return;

        const url = response.url();
        if (seen.has(url)) return;
        seen.add(url);

        let body;
        try {
            body = await response.body(); // fetch once, reuse below
        } catch (err) {
            console.warn(`[skip] ${url} (${err.message})`);
            return;
        }

        try {
            const filename = safeFilename(url);
            fs.writeFileSync(path.join(OUTPUT_DIR, filename), body);
            manifest.push({
                url,
                filename,
                status: response.status(),
                size: body.length,
            });
            console.log(`[saved] ${url} -> ${filename}`);
        } catch (err) {
            console.warn(`[write-fail] ${url} (${err.message})`);
        }

        // Capture source map if referenced, using the body we already have
        try {
            const text = body.toString("utf-8");
            const mapMatch = text.match(/\/\/# sourceMappingURL=(.+)/);
            if (mapMatch) {
                const mapUrl = new URL(mapMatch[1].trim(), url).toString();
                if (!seen.has(mapUrl)) {
                    seen.add(mapUrl);
                    try {
                        const mapResp = await page.request.get(mapUrl);
                        if (mapResp.ok()) {
                            const mapBody = await mapResp.body();
                            fs.writeFileSync(
                                path.join(OUTPUT_DIR, safeFilename(mapUrl)),
                                mapBody,
                            );
                            console.log(`[map found] ${mapUrl}`);
                        }
                    } catch (_) {}
                }
            }
        } catch (_) {}
    });

    // Also catch requests that fail outright (blocked, aborted, CORS, etc.)
    page.on("requestfailed", (request) => {
        if (request.resourceType() === "script") {
            console.warn(
                `[failed] ${request.url()} - ${request.failure()?.errorText}`,
            );
        }
    });

    // Follow popups / new tabs opened by clicks, so their scripts get captured too
    context.on("page", (newPage) => {
        console.log(`[new tab] ${newPage.url()}`);
        newPage.on("response", async (response) => {
            const request = response.request();
            if (request.resourceType() !== "script") return;
            const url = response.url();
            if (seen.has(url)) return;
            seen.add(url);
            try {
                const body = await response.body();
                const filename = safeFilename(url);
                fs.writeFileSync(path.join(OUTPUT_DIR, filename), body);
                manifest.push({
                    url,
                    filename,
                    status: response.status(),
                    size: body.length,
                });
                console.log(`[saved] ${url} -> ${filename}`);
            } catch (err) {
                console.warn(`[skip] ${url} (${err.message})`);
            }
        });
    });

    console.log(`Navigating to ${TARGET_URL}...`);
    await page.goto(TARGET_URL, { waitUntil: "networkidle", timeout: 60000 });

    // Live DOM snapshot right after load — catches inline scripts/elements
    // that client-side JS added, which the raw HTML response won't show.
    await saveSnapshot(
        labelForUrl(page.url()),
        "dom",
        await page.content(),
        seenSnapshots,
        manifest,
    );

    // Trigger lazy-loaded content via scroll
    await autoScroll(page);
    await page.waitForTimeout(3000);
    await saveSnapshot(
        labelForUrl(page.url()),
        "dom",
        await page.content(),
        seenSnapshots,
        manifest,
    );

    // --- Manual interaction window ---
    // The browser window is now open and focused. Click through nav menus,
    // tabs, modals, "load more" buttons, etc. yourself to trigger route-based
    // code splitting. Every script response during this window is captured
    // automatically by the listener above — no selector needed.
    console.log(
        `\nBrowser is open. Click around the site for up to ${MANUAL_INTERACTION_MS / 1000}s.`,
    );
    console.log("Close the browser window early if you're done sooner.\n");

    // SPA route changes via pushState/history don't fire a new "document"
    // response and often don't fire "framenavigated" either, so the only
    // reliable way to catch them is to keep re-snapshotting the live DOM.
    // Identical snapshots are deduped by content hash in saveSnapshot, so
    // this is cheap when nothing's changed. A manual full-page reload will
    // fire the "document" response listener above immediately (no need to
    // wait for this timer), and will be deduped there if the HTML matches
    // a previous capture exactly.
    const snapshotTimer = setInterval(async () => {
        try {
            if (page.isClosed()) return;
            await saveSnapshot(
                labelForUrl(page.url()),
                "dom",
                await page.content(),
                seenSnapshots,
                manifest,
            );
        } catch (_) {
            // page may be mid-navigation; skip this tick
        }
    }, SNAPSHOT_INTERVAL_MS);

    try {
        // Resolves early if you close the window yourself; otherwise times out.
        await page.waitForEvent("close", { timeout: MANUAL_INTERACTION_MS });
    } catch (_) {
        // timeout hit — that's expected, just move on
    } finally {
        clearInterval(snapshotTimer);
    }

    // One final snapshot in case the last periodic tick missed something.
    try {
        if (!page.isClosed()) {
            await saveSnapshot(
                labelForUrl(page.url()),
                "dom",
                await page.content(),
                seenSnapshots,
                manifest,
            );
        }
    } catch (_) {}

    fs.writeFileSync(
        path.join(OUTPUT_DIR, "manifest_playwright.json"),
        JSON.stringify(manifest, null, 2),
    );

    console.log(
        `\nDone. Captured ${manifest.length} scripts to ${OUTPUT_DIR}/`,
    );

    if (browser.isConnected()) await browser.close();
})();

async function autoScroll(page) {
    await page.evaluate(async () => {
        await new Promise((resolve) => {
            let totalHeight = 0;
            const distance = 400;
            const timer = setInterval(() => {
                window.scrollBy(0, distance);
                totalHeight += distance;
                if (
                    totalHeight >=
                    document.body.scrollHeight - window.innerHeight
                ) {
                    clearInterval(timer);
                    resolve();
                }
            }, 200);
        });
    });
}
