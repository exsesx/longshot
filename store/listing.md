# Longshot · Chrome Web Store

**Category** Productivity / Tools

**Language** English

**Name and summary** Use the values from the packaged manifest.

## Description

Capture a whole page as one PNG or a continuous PDF. Click the camera or press Alt + Shift + S (Option + Shift + S on Mac). Keep the tab active while Longshot scrolls. A preview opens in a new tab.

In a chat, Longshot expands the conversation and keeps the surrounding interface once. When several panels scroll, pick one with a number key or keep the visible area. To choose a panel manually, assign a shortcut in your browser's extension settings.

Preview shortcuts

- Press R and drag to crop. Enter applies the selection, Esc cancels it and Reset restores the full image.
- Press C or Y to copy the image.
- Press S to save a full-resolution PNG or P to save a single-page PDF.
- Press O to open the image in its own tab.
- Drag the image into another app, or press H to share where supported.
- Press F to switch between the whole page and a closer view.
- Press A to turn Close after action on or off.

Longshot remembers your fit and close preferences. For very large captures, the preview and clipboard use a smaller image. Save and PDF keep the original resolution. If an app struggles to paste a large image, try Copy smaller.

Longshot processes screenshots on your device. It checks the current page address to stop if you navigate away. It keeps no browsing history and sends no screenshots or usage data to the developer. Check the preview for private details before sharing.

Google Apps Script apps and Claude artifacts sometimes scroll inside an embedded page. If you choose Allow & capture, Longshot asks for access to that specific host and releases it after the attempt. You can decline and still save the visible area.

Longshot can only capture content the site renders. Load older messages first. On supported feeds, Longshot keeps the rows loaded when you start and leaves out new rows. Browser settings pages and some sites that continuously replace content can't be captured in full.

## Privacy practices

**Single purpose**

Capture the active page or a selected scrolling panel for preview and export as PNG or PDF.

**activeTab**

The toolbar action or capture shortcut grants temporary access to the selected tab. Longshot captures the visible frames and checks the tab address to prevent combining pages if the user navigates away.

**scripting**

A bundled script measures the selected page, finds scrolling panels, scrolls the target and restores its position and styles when capture ends.

**Host permissions**

Google Apps Script and Claude can embed a scrolling document on a different host. The manifest lists optional HTTPS patterns for `*.googleusercontent.com` and `*.claudeusercontent.com` because the host varies. Longshot only offers the Apps Script flow on script.google.com and the artifact flow on claude.ai. On Allow & capture it requests the exact embedded host for the selected panel, then removes the permission when the attempt ends. Denying access leaves the visible image available.

**Remote code**

No. All executable code is packaged with the extension.

**Data use for review**

Disclose website content, including any communications visible in screenshots, and the current tab URL used during capture. These are processed locally. Longshot doesn't track visits or send data to the developer. Only the two display and action preferences persist. Exports go to the destination the user selects. Review the dashboard's [data categories and Limited Use declarations](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy) against the [privacy policy](../PRIVACY.md) before certifying.

## Reviewer instructions

1. Open a long article on a regular HTTPS site. Click the camera and stay on the tab until the preview opens. No Longshot account is required.
2. Press F to zoom. Press R, drag a rectangle and press Enter. Press Y or C and paste into an image editor. Press S to download the PNG and P to download the PDF. Verify that each export includes only the selected rectangle. Click Reset to restore the original.
3. On a page with two equally sized scrolling panels, start capture with neither panel focused. Choose a numbered panel from the preview and verify that only that panel expands.
4. For optional access, open a Google Apps Script web app or a Claude artifact with a scrolling cross-origin embed. Start capture. Inspect Site access, then choose Allow & capture. Decline to keep the visible area. Repeat and allow access to capture the embedded document. Inspect the extension's site access after capture.

## Artwork

Use the following images in order from `release/`. The extension icon is `src/icons/128.png`.

| File | Placement |
| --- | --- |
| `store-screenshot-1280x800.png` | Full-page capture |
| `store-full-page-1280x800.png` | Default preview with the entire page visible |
| `store-preview-1280x800.png` | Preview at fit width |
| `store-copy-1280x800.png` | Copy shortcuts |
| `store-panels-1280x800.png` | Panel selection |
| `store-tile-440x280.png` | Small promo tile |
| `store-marquee-1400x560.png` | Marquee |

To regenerate the images, use the project's Playwright Chromium, ImageMagick 7 and the Geist font. Run these commands from the repository root. The capture script serves the illustrated example inside a disposable browser profile with external requests blocked.

```sh
bun run package
bun store/capture.js
bun store/render.js
```

## Release checklist

- Run `bun install --frozen-lockfile --ignore-scripts`, `bun run test` and `bun run package`. Verify the SHA-256 checksum in `release/`. Load the extracted ZIP and check the physical capture shortcut, native permission dialog, paste and drag on desktop.
- Make the privacy policy publicly readable and link it from the project homepage. Enter its public URL in the dashboard and verify the support contact.
- For the first release, [create the item](https://developer.chrome.com/docs/webstore/publish) with the versioned extension ZIP only. Add the listing, images and disclosures separately. Review the saved draft before submission.
- For updates, configure the `chrome-web-store` GitHub environment, `CWS_EXTENSION_ID`, `CWS_PUBLISHER_ID` and the `CWS_SERVICE_ACCOUNT_JSON` secret. The manual workflow defaults to a status check. Use `status_only=false` and `publish=false` for a draft upload. An optional tag must match the packaged version with a leading `v`.
