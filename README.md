# Longshot

[Install Longshot from the Chrome Web Store](https://chromewebstore.google.com/detail/longshot/pklphjnbgbehcnfhinjkopchobhjfbno) to capture a full page on your device. Crop, PDF, Copy smaller and the optional panel shortcut require version 1.1.0 or later.

Click the camera and keep the tab active while Longshot scrolls. A new tab opens with the screenshot. Press **C** or **Y** to copy it, **S** to save a PNG or **P** to save a PDF.

The capture shortcut is **Option + Shift + S** on macOS (**Alt + Shift + S** elsewhere) starting in 1.0.1. Version 1.0.0 uses **P** instead of **S**. If the shortcut is missing or conflicts with another command, set it at `chrome://extensions/shortcuts`.

## Install from source

Use Helium or another Chromium 157+ browser and Bun 1.5.0.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
```

Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select `dist/`. Pin the extension to see its badge.

The camera shows **…** during capture and **✓** when the preview opens. If you see **!**, the toolbar popup explains what happened. Hover over the camera to read the error again if you missed the popup.

## Chats and scrolling panels

Longshot scrolls the conversation and includes the surrounding interface once. The header stays at the top and the message box follows the last message. If you plan to share the image, check the sidebar and any unsent draft first.

When several panels scroll, the sidebar can show **Choose a panel**. Click a panel name or press its number to expand it. The numbers follow the panels from left to right or top to bottom. You can also keep the **Visible area only** screenshot and use the usual export shortcuts. If two ordinary panels are equally prominent, focusing one before capture selects it automatically.

If Longshot picks the wrong panel, assign a key to **Choose a scroll panel to capture** at `chrome://extensions/shortcuts`. Bring the panel fully into view on the original tab and use that key. The preview lists eligible panels, including narrow sidebars. Choose one to capture it or press **Esc** to cancel. The camera button still uses automatic selection.

If a panel moves or changes height, Longshot restores your scroll position and captures the visible area. The sidebar explains what happened and the filename includes `visible`. Wait for the page to finish loading before you retry.

## Pages that load more as you scroll

Load the rows you want and wait for the page to settle before starting. On supported feeds, Longshot stops at the original end. If more rows load while it scrolls, the preview says **Initially loaded content**. On a two-column YouTube watch page, the comments and recommendations can each have a different cutoff.

Longshot stops if it detects that earlier rows moved or were replaced, or if it can't tell where the new rows begin. It doesn't load an entire feed on demand. A site that reuses the same elements can still produce gaps or duplicates. Check the image before sharing.

## Claude artifacts and Google Apps Script

Some apps display another document inside the tab. Longshot can follow that document through nested frames. If Claude shows a chat and an artifact side by side, you can capture either panel. Capturing the chat leaves the artifact at its visible position and needs no extra access.

An artifact on `claude.ai` or an app on `script.google.com` can load from another host. Open **Site access** with the info button in the sidebar to see the exact hostname. Viewing these details requests no access.

Click **Allow & capture** or press the number shown on that button. Longshot requests access to that HTTPS host, then returns to the source tab. If you decline or the retry fails, you can still copy or save the visible area.

Longshot releases access when the capture finishes, fails or stops. You choose whether to grant access on each capture. [Chrome may remember your approval](https://developer.chrome.com/docs/extensions/reference/api/permissions#method-remove) and skip its own repeat prompt.

## Preview shortcuts

| Key | Action |
| --- | --- |
| C or Y | Copy the PNG to the clipboard. Y works like yank in Neovim. |
| R | Start or adjust a crop. Enter applies it. Esc cancels the edit. |
| S | Save the PNG at full resolution using the browser's download settings. |
| P | Save a continuous, single-page PDF. |
| O | Open the PNG by itself in a browser tab. |
| H | Open the system share sheet. Share appears only when the browser can share the PNG. |
| F | Toggle **Fit page** (default) and **Fit width**. Clicking the image also works. |
| A | Toggle **Close after action**. Off by default. |
| 1, 2, 3… | Choose the numbered panel. Only buttons labeled **Allow & capture** request site access. |
| Esc | Close site details or dismiss the current notice. When both are closed, close the preview. |

You can drag the PNG into another app or onto your desktop. Dragging leaves the preview open. The receiving app chooses the final filename.

## Crop before sharing

Press **R** and drag a rectangle over the part you want to keep. Drag inside it to move it, or drag an edge or corner to resize it. For precise changes, use **Tab** to focus a handle, then the arrow keys to move it one original pixel at a time. Hold **Shift** for 10 pixels. Press **F** to zoom in or out without changing the selection.

Press **Enter** to apply the crop. All exports now use that rectangle. Press **R** again to adjust it against the original, **Esc** to cancel an edit, or **Reset** to restore the full image. The original stays in memory until you close or reload the preview.

## Preview preferences

Longshot remembers your fit mode and **Close after action** across tabs and browser restarts. One checkbox covers Copy, Copy smaller, Save, PDF, Open and Share.

You can start another action while a copy or save runs. With auto-close on, the preview waits for all actions to succeed. A failed action or canceled share keeps it open. Save counts as successful when the browser starts the download.

Clicks and shortcuts give the same feedback. Quick actions skip the spinner. Notices stay for nine seconds of reading time. Hover, press, keyboard focus or switching away pauses the countdown.

## Large screenshots

Use **Save** for the full-resolution PNG. Above 64 million pixels or 32,767 pixels on either side, Longshot makes a smaller preview for Copy, Open, Share and drag. Some image viewers cannot open the full-size file.

**PDF** keeps the original pixels on one continuous page. Zoom in to read small text. Longshot scales the page to fit PDF viewer limits and leaves the image resolution intact. Text in the image isn't selectable, and there are no automatic paper breaks.

If a paste fails or the receiving app shrinks the image, try **Copy smaller**. It appears when the preview exceeds 4,096 pixels on either side and shows the dimensions you'll get. It scales the longer side to 4,096 pixels. Regular Copy and Save keep their usual sizes. For long pages with small text, crop to the section you need first.

## How it works

- [page.ts](src/page.ts) starts in the top frame's isolated world and follows visible app frames by their position in the frame tree. It measures and scrolls the selected document, pauses running animations, lays out deferred content, handles fixed and sticky elements and waits for fonts and visible images. It restores scroll position, styles and playback on completion or failure.
- [background.ts](src/background.ts) captures at most twice per second. It stitches overlapping tiles using actual scroll offsets without resizing the viewport. A short page retains the viewport height.
- [panel.ts](src/panel.ts) keeps the original window width, inserts the scrolling rows between the first and last frames, and extends the sidebar background below the visible controls. On supported chat layouts that pull the page back to the latest message, Longshot temporarily shifts the rendered conversation column instead of changing the scroll position.
- [preview.ts](src/preview.ts) receives the capture once. [crop.ts](src/crop.ts) tracks the rectangle in original pixels. [png.ts](src/png.ts) and [pdf.ts](src/pdf.ts) read the selected rows from the original capture, one tile at a time for oversized images. See [capture research](RESEARCH.md).

## Privacy

The [privacy policy](PRIVACY.md) covers what Longshot reads, what it keeps and where exported images go.

| Permission | Purpose |
| --- | --- |
| `activeTab` | Temporary access to capture the tab you invoke Longshot on. |
| `scripting` | Measure, scroll and restore that document. |
| `https://*.googleusercontent.com/*` (optional) | Apps Script uses generated subdomains. The preview requests one exact HTTPS host matching the Apps Script naming pattern, only when you choose to retry. |
| `https://*.claudeusercontent.com/*` (optional) | Only an artifact frame on `claude.ai` can offer this choice. The preview requests the one host of the selected frame. |

Longshot processes screenshots on your device. It has no server, runtime dependencies, analytics or remote code. It requires no host access at install time and requests no clipboard or downloads permissions. Its [content security policy](src/manifest.json) blocks network connections from the background worker and preview.

Longshot samples a 64 × 64 copy of the screenshot to color the preview background. Grayscale images keep a gray background. Reduced motion stops the drift. The background stays out of the PNG.

The worker passes the PNG directly to one preview. The preview URL contains a random ID. Longshot never adds the source URL or page title to filenames or export metadata. Anything visible on the page can appear in the pixels. Reloading the preview discards the capture. Only the fit mode and **Close after action** are saved locally.

Two things can still cause network activity outside Longshot.

- A website can observe scrolling, load images or run analytics during capture.
- Copy writes to the system clipboard. Save and PDF use the browser's download location. Share and drag pass the PNG to the destination you choose. Those destinations and clipboard managers can sync or upload the image. Open stays in the browser using a local blob URL.

## Limits

- Longshot expands one vertical scroll area. In an ordinary scrolling document it follows the document. In a fixed app layout it looks for a large visible panel or frame, preferring the main content and excluding navigation and editors. A frame needs to fit inside the window at its original scale. Smaller embeds stay at their visible positions. Inaccessible app frames get a **Visible area only** preview.
- Longshot can only capture messages the site renders. Load older messages first if the site fetches them on demand. A site can replace rows without changing the total height, so inspect the first and last messages before sharing. Textured sidebar backgrounds may have a visible seam where the image extends.
- Fixed elements are kept at the top or bottom once. Sticky elements retain their normal flow position. Dynamic overlays, virtualized lists, closed shadow roots, video and scroll-driven effects can still change between tiles. Wait for the page to settle.
- Navigation to another document or route, a tab switch, unexpected height or viewport changes, unresponsive pages and restricted browser pages can stop a capture. In-page heading changes can continue.
- Capture stops after 150 seconds or 192 MiB of retained compressed tiles. Browser memory and clipboard limits can be lower. Try reducing browser zoom or increasing the window height.

## Development

`bun run build` type-checks with `bun check` and uses Bun’s transpiler to emit browser modules. `bun run dev` watches `src/` and rebuilds the unminified extension. Reload it in `chrome://extensions` after changes. The SVG is the editable icon source. Only PNG icons ship.

`bun run lint` rejects code comments in JavaScript, TypeScript, CSS, HTML, SVG, JSON and YAML. It checks tracked files and new files at the root or under `.github/`, `scripts/`, `src/`, `store/` and `tests/`. The baseline is zero. Record non-obvious decisions in local Beads and file issues for workarounds.

`bun run test` runs lint, builds the extension and runs two browser tests at a time in disposable headless profiles. Use `bun test` for a sequential run without lint.

The browser tests and layout audit use the same Chrome for Testing build as CI. Run `bun x --bun --no-install playwright-core install --no-shell chromium` once and again after upgrading `playwright-core`. Playwright reuses its shared cache across checkouts and skips the separate headless shell. For a compatibility run, set `CHROMIUM_PATH` to a specific executable, for example `CHROMIUM_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun run test`.

The [document fixture](tests/fixture.html) and [chat fixture](tests/chat.html) exercise pixel alignment, scaling, sticky and fixed content, animation, lazy images, open shadow DOM, nested and reversed scrolling, bottom-locked threads, growth and oversized pages. The test harness uses browser automation to invoke the real toolbar action and grants clipboard read access only to the loopback fixture. It checks the resulting PNG, cleanup, cancellation, network requests and worker storage. The extension has no automation or clipboard-read permission.

To run just the privacy checks, use `bun test -t 'privacy boundary|connect-src|offline capture|page-initiated' tests/browser.test.js`. The tests use a local server, verify that both extension contexts reject a test connection, and exercise capture and export offline. Share uses a simulated receiver. The fixture also loads an image on scroll to verify the request monitor can identify traffic from the page.

The suite covers 1×, 1.25× and 2× scaling and browser zoom from 80% to 200%. It checks shortcut registration, invokes the toolbar action through automation and reads the headless browser clipboard. The Apps Script and Claude tests intercept all fixture requests locally and simulate the permission decision. Test the native permission dialog, physical keystrokes, desktop paste and the system share sheet separately.

To audit the preview, run `bun tests/layout-shift.js before` and `bun tests/layout-shift.js after` against the corresponding builds. The Chromium setup above also installs Playwright's FFmpeg. The harness serves the built preview on loopback with delayed test data, records the 390 px and 1440 px layouts and writes reports and videos under `out/layout-shift/`.

After building, run `bun tests/preview-lab.js` and open `out/layout-shift/motion/lab.html` to try delayed actions, failures, retries, grayscale and expired captures. The lab uses generated images and simulates exports. It stays outside the extension package.

## Packaging

See the [store listing and release checklist](store/listing.md) for the artwork, permission disclosures and first upload.

`bun run package` uses the system `zip` command to write a versioned archive and SHA-256 checksum under `release/`. The [manual store workflow](.github/workflows/chrome-web-store.yml) uses the same [upload action](https://github.com/exsesx/chrome-web-store-action) as Alternate Tab and Helium New Tab. It defaults to status only. It reads the `CWS_EXTENSION_ID` and `CWS_PUBLISHER_ID` variables and the `CWS_SERVICE_ACCOUNT_JSON` secret from the `chrome-web-store` environment. Building and testing locally require none of these.

[MIT license](LICENSE)
