# Full-page capture decision

Reviewed December 29, 2026. Longshot targets Chromium 157+ and uses visible-tab capture, a service worker and an in-memory canvas.

## Capture APIs

| Approach | Tradeoff |
| --- | --- |
| [tabs.captureVisibleTab](https://developer.chrome.com/docs/extensions/reference/api/tabs) | Temporary access on invocation. Preserves browser rendering at the current viewport width. Scrolling is visible, and each tile costs a PNG encode and decode. |
| [chrome.debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger) with [Page.captureScreenshot](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-captureScreenshot) | One capture beyond the viewport avoids scroll seams. Requires broad debugging access and a warning bar. Unloaded or virtualized content can still be missing. |
| [tabCapture](https://developer.chrome.com/docs/extensions/reference/api/tabCapture) and [desktopCapture](https://developer.chrome.com/docs/extensions/reference/api/desktopCapture) | These provide media streams. Desktop capture also requires a picker. Neither captures an entire scroll range directly. |
| [Offscreen document](https://developer.chrome.com/docs/extensions/reference/api/offscreen) | A hidden DOM context can help older browsers copy images, at the cost of another permission, document lifecycle and messaging. |

The current [Chromium tabs schema](https://raw.githubusercontent.com/chromium/chromium/main/chrome/common/extensions/api/tabs.json) and capture API references expose no ordinary extension method for native full-page capture. Chromium's [tabs implementation](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/chrome/browser/extensions/api/tabs/tabs_api.cc) enforces two visible captures per second. Longshot spaces calls across successive jobs, verifies the active tab and targets the original document ID.

Chromium's [Page handler](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/content/browser/devtools/protocol/page_handler.cc) computes full-page bounds for beyond-viewport surface captures, temporarily adjusts rendering parameters and checks size limits. The DevTools command uses this privileged path. See [DeviceModeView](https://raw.githubusercontent.com/ChromeDevTools/devtools-frontend/main/front_end/panels/emulation/DeviceModeView.ts), [DeviceModeModel](https://raw.githubusercontent.com/ChromeDevTools/devtools-frontend/main/front_end/models/emulation/DeviceModeModel.ts) and [ScreenCaptureModel](https://raw.githubusercontent.com/ChromeDevTools/devtools-frontend/main/front_end/core/sdk/ScreenCaptureModel.ts) in the [BSD-licensed frontend](https://raw.githubusercontent.com/ChromeDevTools/devtools-frontend/main/LICENSE).

## Nested scrolling

The browser gives the extension one rendered viewport. Even Chromium’s [GetFullPageSize](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/frame/local_frame_mojo_handler.cc#L1272) measures the main frame’s scrollable area. An app can keep that frame one screen tall while a child panel contains a much longer thread. Expanding the DOM to fit can change the layout and the app’s scroll behavior.

[FullPage Capture](https://fullpagecapture.net/help/) documents keeping the first viewport and unrolling the main pane. [Screencap](https://screencap.app/blog/full-page-capture/) offers explicit element selection when detection is wrong. Longshot picks one dominant panel, uses focus to break ties and offers a choice on an immediately usable viewport preview when the evidence is inconclusive.

The worker takes the top of the interface from the first frame and the bottom from the last. This keeps the right content behind translucent controls. Beside the selected panel, the worker extends a quiet row of the first frame. It excludes the header and footer from the search and tolerates small channel differences on Helium. Requiring exact equality could extend the header color all the way down the page. Every assembled strip has the same width, so large PNGs use the existing streaming encoder.

The browser tests check each row against a color pattern, count one sidebar marker and verify the header and composer at opposite ends. A changed panel must produce a labeled, restored viewport. A change of tab or document cancels the capture. A fixed height alone cannot prove that a virtualized conversation has loaded every message.

The optional **Choose a scroll panel to capture** command also lists smaller panels on scrolling documents. It has no default binding. The toolbar keeps its existing behavior. An isolated-world identifier lets the retry reject a replacement element even if it occupies the same rectangle.

## Pages that grow during capture

Longshot fixes the output height before the first tile. On a top-level document with a vertical stack at its bottom, it checks that new rows follow the last original row, that the original row boxes stay in place and that the added rows account for the change in height. A larger spacer, a resized image or a prepend can also increase scroll height. Those changes must stop the capture. Ordinary text updates outside an identified feed can continue when the height stays the same.

On YouTube watch pages, the recommendations column can grow first, below its own loading indicator and inside the original screenshot height. Longshot recognizes the two columns, checks their existing rows and temporarily clips each list at its own loading indicator. Both clips are removed during restoration. If the markup differs or the initial batch is still changing, capture can stop. Other sites and layouts get no YouTube-specific handling.

The [feed fixture](tests/feed.html) uses a distinct color for each original row and tests reflow, recycling, replacement, shrinkage and overlap. The [watch fixture](tests/watch.html) also exercises growth confined to the shorter column. Fixed-height virtualization, paint-only changes and closed shadow roots can still evade detection.

## Embedded documents

A Google Apps Script [HTML Service app runs in a sandboxed frame](https://developers.google.com/apps-script/guides/html/restrictions). Its top document can be one screen tall even when the app is long. Longshot checks the visible frame's bounds before changing the wrapper, then matches its window index path to a browser document ID. [Script results can arrive out of order](https://developer.chrome.com/docs/extensions/reference/api/scripting#handle-the-results). Only the selected document installs scroll handlers.

[Anthropic documents a separate viewer host](https://code.claude.com/docs/en/artifacts#allowlist-the-viewer-domain). In one public artifact we tested, the main page had no scroll range. A frame on `www.claudeusercontent.com` started 46.5 CSS pixels below the top. Its nested document was 16,354 CSS pixels tall in a 973 px viewport. A full-window test would have missed the outer frame.

Longshot adds each frame's client offset to the selected document's scroll area. It checks the bounds against the original frame path before and after each screenshot. For inset documents the parent supplies the frame edges, which can fall between whole CSS pixels. The child supplies the scroll position. Inset frames use 32 CSS pixels of overlap to keep joins away from rounded corners. Ordinary pages keep the 8 px overlap.

Some documentation sites update the URL fragment as headings enter view. Chromium can report a loading event during this update. Longshot verifies the original document ID and compares the URL without its fragment. A replacement document or a change to the path or query stops the capture.

The [activeTab grant](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) covers the top origin. Longshot offers extra access only for a matching Apps Script frame on `script.google.com` or artifact frame on `claude.ai`. The user chooses one host in the preview. Host access covers other paths on that host. The worker uses [permissions.remove](https://developer.chrome.com/docs/extensions/reference/api/permissions#method-remove) after the capture attempt, including failures and cancellations.

### Choices in the preview

The preview explains site access in an inline sidebar. It keeps the explanation next to **Allow & capture full page** and preserves the preview height on desktop. We also tried a toast and a banner. The toast timed out and covered part of the screenshot. The banner used space above the screenshot, especially in short windows.

The same sidebar holds panel choices, blocked frame explanations and the resolution of oversized exports. The site details button shows the exact host and scope of access. Opening it never requests a permission. The numbered shortcuts activate the same 44 px buttons as a click. Copy and Save remain available for the visible area.

## Privacy and image handling

[activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) and [scripting](https://developer.chrome.com/docs/extensions/reference/api/scripting) allow a temporary [isolated-world](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts) function to measure and scroll the document. It returns geometry, frame indices, status and, for supported viewers, the embedded hostname. The embedded URL path and query stay on the page. Scrolling can trigger the site's own requests.

Chrome 157 added [service worker clipboard writes](https://developer.chrome.com/docs/extensions/develop/migrate/to-service-workers) with `clipboardWrite`. The preview moves Copy to a focused document with a user gesture, so the extension no longer needs that permission. [Structured clone messaging](https://developer.chrome.com/blog/structured-clone-messaging) passes the PNG blobs directly to the new extension tab. The tab receives a single response and holds the blobs in memory.

Opening downloaded files in a desktop app through [downloads.open](https://developer.chrome.com/docs/extensions/reference/api/downloads#method-open) would require both `downloads` and `downloads.open`. Longshot opens a local image URL in the browser and offers [Web Share](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/canShare) when the system accepts PNG files.

The worker decodes Base64 directly so [extension CSP](https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy) can prohibit connections. It draws one tile at a time, closes bitmaps and releases the canvas on exit. Chromium's [canvas host](https://raw.githubusercontent.com/chromium/chromium/main/third_party/blink/renderer/core/html/canvas/canvas_rendering_context_host.cc) checks a 65,535 pixel side and 268,435,456 pixel area ceiling. Allocation can fail much earlier. Longshot limits the preview to 32,767 pixels per side and 64 million pixels overall. For larger captures it retains compressed tiles and constructs a [PNG](https://www.w3.org/TR/png-3/) from their non-overlapping scanlines on Save. A 1,440 × 10,000 CSS page at 2× already needs about 230 MB for one RGBA raster, before encoding and clipboard copies.

### Cropping and PDF

Crop coordinates refer to the full-resolution image. The preview isolates selected pixels before resizing so interpolation cannot pull in a neighboring row or column. The PNG and PDF encoders share the same tile boundaries. PDF embeds only the selected RGB samples: a clipping path alone would leave the rest of the capture recoverable.

[GoFullPage](https://gofullpage.com/faq) and [FireShot](https://getfireshot.com/sup/save-screenshot-to-multipage-pdf/1560) offer printing across multiple pages. Longshot starts with one continuous page for on-screen reading. Paginating a screenshot without splitting lines of text would require content-aware page breaks. The PDF contains an image, with no text layer or links.

Longshot scales the page to fit [Adobe's page size limits](https://developer.adobe.com/acrobat-pdfl-sdk/guides/pdfmark/pdfmark-basic) while retaining the original samples. It compresses strips of up to two million pixels with lossless Flate compression. Image-heavy files can still be large, and [viewers may limit rendering resolution](https://github.com/mozilla/pdf.js/blob/master/web/pdf_page_view.js).

### Clipboard size

[Chromium decodes clipboard PNGs to bitmaps](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/modules/clipboard/clipboard_writer.cc). The [bitmap reader](https://chromium.googlesource.com/chromium/src/+/main/skia/public/mojom/bitmap_skbitmap_mojom_traits.cc) rejects dimensions above 65,536 px. A successful write still tells us nothing about the app that will receive the paste. For example, [Figma scales large imports](https://help.figma.com/hc/en-us/articles/360040028034-Add-images-and-videos-to-designs) and the [Google Slides API](https://developers.google.com/workspace/slides/api/reference/rest/v1/presentations/request#CreateImageRequest) limits both file size and pixel count.

**Copy smaller** offers a 4,096 px long edge, chosen to fit Figma's import dimensions. The preview shows the resulting size before you copy. Automatic retries could replace a sharp image with unreadable text, so Longshot only scales down further on request.

## Reference implementations

- The [public mrcoles project](https://github.com/mrcoles/full-page-screen-capture-chrome-extension) describes a separate private store branch. Its [scroll loop](https://raw.githubusercontent.com/mrcoles/full-page-screen-capture-chrome-extension/master/page.js) reports actual scroll offsets and its [stitcher](https://raw.githubusercontent.com/mrcoles/full-page-screen-capture-chrome-extension/master/api.js) checks image scale. Longshot uses measured scroll offsets, validates decoded size against device scale and saves oversized captures as a single file. [MIT license](https://raw.githubusercontent.com/mrcoles/full-page-screen-capture-chrome-extension/master/LICENSE).
- Playwright's [screenshotter](https://raw.githubusercontent.com/microsoft/playwright/main/packages/playwright-core/src/server/screenshotter.ts) handles fonts, animations, shadow roots and restoration. Its [Chromium delegate](https://raw.githubusercontent.com/microsoft/playwright/main/packages/playwright-core/src/server/chromium/crPage.ts) uses CDP layout metrics and a document clip. [Apache 2.0 license](https://github.com/microsoft/playwright/blob/main/LICENSE).

These projects informed the design. Longshot ships independently written code. See the [README](README.md) for browser tests and limits.
