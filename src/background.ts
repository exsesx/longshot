import { framePath, preparePage, type Command, type Reply, type Target, type View } from "./page.js";
import { panelFrame } from "./panel.js";

export type Tile = { png: Blob; y: number; start: number };
type Step = { documentId: string; target: Target };
export type Choice = Step & { tabId: number; parents: Step[]; access?: string };
type VisibleArea = { reason: string; choices?: Choice[] };
export type Shot = { png: Blob; width: number; height: number; tiles: Tile[]; visible?: VisibleArea };

const interval = 1000 / chrome.tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND + 20;
const maxPixels = 64_000_000;
const maxSide = 32_767;
const maxDuration = 150_000;
const maxTileBytes = 192 * 1024 * 1024;
const accessLost = "Longshot lost access to the page. Reload it and try again.";
const pageChanged = "The original page changed. Capture it again.";
const imageTooLarge = "The image won’t fit in memory. Zoom out and try again.";

let nextCapture = 0;
let busy = false;
let clearBadge: ReturnType<typeof setTimeout> | undefined;

// Only our own messages are safe to put in a tooltip. Browser errors can include URLs.
class CaptureError extends Error {}
class PanelChanged extends CaptureError {}

function unpack(result?: Reply): View {
  if (!result) throw new CaptureError(accessLost);

  if ("error" in result) {
    if (result.changed) throw new PanelChanged(result.error);

    throw new CaptureError(result.error);
  }

  return result;
}

async function screenshot(windowId: number) {
  nextCapture = performance.now() + interval;
  const url = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
  const bytes = Uint8Array.fromBase64(url.slice(url.indexOf(",") + 1));

  // Read the PNG's IHDR dimensions without decoding single-screen captures.
  const header = new DataView(bytes.buffer);

  return {
    png: new Blob([bytes], { type: "image/png" }),
    width: header.getUint32(16),
    height: header.getUint32(20),
  };
}

function previewCanvas(width: number, height: number) {
  const scale = Math.min(
    1,
    maxSide / Math.max(width, height),
    Math.sqrt(maxPixels / (width * height)),
  );

  return new OffscreenCanvas(Math.floor(width * scale), Math.floor(height * scale));
}

function drawRows(
  canvas: OffscreenCanvas,
  bitmap: ImageBitmap | OffscreenCanvas,
  { start, end, y, outputHeight }: { start: number; end: number; y: number; outputHeight: number },
) {
  const context = canvas.getContext("2d", { alpha: false });

  if (!context || context.isContextLost()) {
    throw new CaptureError(imageTooLarge);
  }

  // Round absolute coordinates so scaled tiles share the same pixel boundary.
  const firstRow = Math.round(start * canvas.height / outputHeight);
  const lastRow = Math.round(end * canvas.height / outputHeight);
  context.drawImage(
    bitmap,
    0, start - y, bitmap.width, end - start,
    0, firstRow, canvas.width, lastRow - firstRow,
  );
}

// The recipient takes ownership once. No screenshot bytes in URLs or storage.
async function preview(shot: Shot, source: chrome.tabs.Tab) {
  const url = chrome.runtime.getURL("preview.html#" + crypto.randomUUID());
  const ready = Promise.withResolvers<void>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function deliver(message: unknown, sender: chrome.runtime.MessageSender, reply: (shot: Shot) => void) {
    if (message !== "preview" || sender.url !== url) return;

    reply(shot);
    ready.resolve();
  }

  chrome.runtime.onMessage.addListener(deliver);

  try {
    const position = source.pinned ? { openerTabId: source.id } : { index: source.index };
    await chrome.tabs.create({ url, windowId: source.windowId, ...position, active: true });
    timer = setTimeout(() => ready.reject(new CaptureError("The preview didn’t open. Capture the page again.")), 10000);
    await ready.promise;
  } finally {
    clearTimeout(timer);
    chrome.runtime.onMessage.removeListener(deliver);
  }
}

function frameAccess(host: string) {
  const script = /^(?:[a-z0-9-]+-)?script\.googleusercontent\.com$/.test(host);
  const artifact = /^(?:[a-z0-9-]+\.)+claudeusercontent\.com$/.test(host);
  if (!script && !artifact) return;

  return { origins: [`https://${host}/*`] };
}

async function capture(tabId: number, windowId: number, choice?: Choice) {
  const deadline = performance.now() + maxDuration;
  let cancelled = false;
  let rootDocumentId: string | undefined;
  let sourceURL: string | undefined;
  let checkDocument = false;
  let canvas: OffscreenCanvas | undefined;
  const tiles: Tile[] = [];

  function activated(info: chrome.tabs.OnActivatedInfo) {
    if (info.windowId === windowId && info.tabId !== tabId) cancelled = true;
  }

  function updated(id: number, change: chrome.tabs.OnUpdatedInfo) {
    if (id === tabId && (change.status === "loading" || change.url)) checkDocument = true;
  }

  function removed(id: number) {
    if (id === tabId) cancelled = true;
  }

  async function checkTab() {
    const tab = await chrome.tabs.get(tabId);

    if (cancelled || !tab.active || tab.windowId !== windowId) {
      throw new CaptureError("Keep the original tab active until the preview opens.");
    }

    // A heading change can report loading. A new route or document must stop the capture.
    const url = tab.url?.split("#", 1)[0];
    sourceURL ??= url;
    if (url !== sourceURL) throw new CaptureError(pageChanged);

    if (checkDocument && rootDocumentId) {
      checkDocument = false;
      const [current] = await chrome.scripting.executeScript({
        target: { tabId, documentIds: [rootDocumentId] },
        func: () => !document.hidden,
      }).catch(() => []);

      if (!current?.result) throw new CaptureError(pageChanged);
    }

    if (performance.now() > deadline) {
      throw new CaptureError(`Capture stopped after ${maxDuration / 1000} seconds. Zoom out and try again.`);
    }

    return tab;
  }

  async function waitForCapture() {
    const wait = nextCapture - performance.now();

    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));

    await checkTab();
  }

  async function visibleArea(visible: VisibleArea) {
    await waitForCapture();
    const { width, height, png } = await screenshot(windowId);

    return { width, height, image: png, visible };
  }

  async function prepare(documentId?: string, selection?: Target) {
    const [frame] = await chrome.scripting.executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
      func: preparePage,
      args: [selection ?? null],
    }).catch(() => {
      if (choice) throw new CaptureError(pageChanged);

      throw new CaptureError("The browser blocks access to this page. Try a regular web tab.");
    });

    if (!frame) throw new CaptureError(accessLost);

    return frame;
  }

  async function collect(): Promise<{ width: number; height: number; image: Blob | OffscreenCanvas; visible?: VisibleArea }> {
    await checkTab();
    const route = choice ? [...choice.parents, choice] : [];
    const parents: Step[] = [];
    let frame = await prepare(route[0]?.documentId, route[0]?.target);
    rootDocumentId = frame.documentId;

    const viewport = frame.result;
    let documents: chrome.scripting.InjectionResult<string>[] | undefined;
    let path = "";
    let offsetX = 0;
    let offsetY = 0;

    async function option(target: Target): Promise<Choice> {
      const result: Choice = { tabId, documentId: frame.documentId, target, parents };
      const access = target.host && frameAccess(target.host);

      if (target.host && access && !await chrome.permissions.contains(access)) {
        result.access = target.host;
      } else if (choice?.access) {
        // A second choice inside a frame outlives the grant for this attempt.
        result.access = choice.access;
      }

      return result;
    }

    while (frame.result && "next" in frame.result) {
      const { next } = frame.result;
      documents ??= await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: framePath,
      });

      path += "/" + next.child;
      const child = documents.find(item => item.result === path);

      if (!child) {
        const retry = await option(next);

        if (!choice && retry.access) {
          return visibleArea({
            reason: "This page loads content from another site. Access ends after capture.",
            choices: [retry],
          });
        }

        return visibleArea({ reason: "Longshot can’t scroll the embedded page. You can still copy or save this view." });
      }

      parents.push({ documentId: frame.documentId, target: next });
      offsetX += next.box.x;
      offsetY += next.box.y;

      const step = route[parents.length];
      if (step && step.documentId !== child.documentId) throw new CaptureError(accessLost);

      frame = await prepare(child.documentId, step?.target);
    }

    const selection = unpack(frame.result);
    if (!viewport || !("width" in viewport)) throw new CaptureError(accessLost);

    if (selection.choices) {
      return visibleArea({
        reason: "Capture a panel in full or keep this view.",
        choices: await Promise.all(selection.choices.map(option)),
      });
    }

    // The browser captures the entire tab. The selected frame measures its
    // own viewport, and its scroller can be inset again inside that viewport.
    const { width, height, dpr } = viewport;
    const { pageHeight } = selection;
    const inset = offsetX !== 0 || offsetY !== 0 || selection.width !== width || selection.height !== height;

    // The parent sees the frame's fractional CSS size. innerHeight in the child is rounded.
    const box = parents.at(-1)?.target.box ?? selection;
    const local = selection.crop ?? { x: 0, y: 0, width: box.width, height: box.height };
    const crop = inset || selection.crop ? { ...local, x: offsetX + local.x, y: offsetY + local.y } : undefined;
    const framedDocument = inset && !selection.crop;
    const target = { documentId: frame.documentId };

    async function send(command: Command) {
      if (inset && command === "check") {
        for (const parent of parents) {
          const { result } = await prepare(parent.documentId, parent.target);
          if (!result || !("next" in result)) throw new PanelChanged("The frame moved. Capture the page again.");
        }
      }

      return unpack(await chrome.tabs.sendMessage(tabId, command, target));
    }

    try {
      const pixels = (value: number) => Math.round(value * dpr);
      // Join inset frames at least 16 CSS pixels from their rounded corners.
      const overlap = inset ? 32 : 8;
      const step = Math.max(1, (crop?.height ?? height) - overlap);
      let panel: ReturnType<typeof panelFrame> | undefined;
      let outputHeight = pixels(pageHeight);
      let tileBytes = 0;
      let covered = 0;
      let widthPx = 0;

      for (let top = 0; top < pageHeight; top += step) {
        const view = await send(top);
        await waitForCapture();
        await send("check");
        const tile = await screenshot(windowId);
        await send("check");

        if (Math.abs(tile.width - pixels(width)) > 2 || Math.abs(tile.height - pixels(height)) > 2) {
          throw new CaptureError("The window size or zoom changed. Keep both steady and try again.");
        }

        if (!view.crop && pageHeight === view.height) return { width: tile.width, height: tile.height, image: tile.png };

        const bitmap = await createImageBitmap(tile.png);

        try {
          widthPx ||= bitmap.width;

          if (crop && !panel) {
            panel = panelFrame(bitmap, crop, dpr);

            // A frame has its own document height. Keep the parent pixels outside
            // it exactly. For a panel in one document, round the combined height once.
            if (framedDocument) {
              outputHeight = pixels(pageHeight) + bitmap.height - (panel.bottom - panel.top);
            } else {
              const outside = Math.round(bitmap.height / dpr - crop.height);
              outputHeight = pixels(pageHeight + outside);
            }
          }

          // Keep the header only on the first frame and the footer only on the last.
          // At fractional zoom the browser can clamp the last scroll a pixel early.
          const last = top + (crop?.height ?? height) >= pageHeight;
          let y = pixels(view.y);

          if (last && Math.abs(y + bitmap.height - outputHeight) <= 1) {
            y = outputHeight - bitmap.height;
          }

          const first = y + (panel && top > 0 ? panel.top : 0);
          const end = Math.min(outputHeight, y + (panel && !last ? panel.bottom : bitmap.height));

          if (bitmap.width !== widthPx || first > covered || end <= covered) {
            if (panel) throw new PanelChanged("The panel stopped scrolling. Try again when the page settles.");

            throw new CaptureError("The page stopped scrolling. Wait for it to finish loading and try again.");
          }

          canvas ??= previewCanvas(widthPx, outputHeight);

          // Split overlaps at the midpoint, including a clamped final scroll.
          const start = Math.floor((covered + first) / 2);
          const source = panel?.compose(bitmap, y) ?? bitmap;
          drawRows(canvas, source, { start, end, y, outputHeight });

          if (canvas.height !== outputHeight || canvas.width !== widthPx) {
            const png = source instanceof OffscreenCanvas ? await source.convertToBlob() : tile.png;
            tileBytes += png.size;

            if (tileBytes > maxTileBytes) throw new CaptureError(imageTooLarge);

            tiles.push({ png, y, start });
          }

          covered = end;

          if (covered === outputHeight) return { width: widthPx, height: outputHeight, image: canvas };
        } finally {
          bitmap.close();
        }
      }

      if (panel) throw new PanelChanged("Longshot couldn’t reach the end of the panel. Try again when it settles.");

      throw new CaptureError("Longshot couldn’t reach the bottom of the page.");
    } finally {
      await send("restore");
    }
  }

  chrome.tabs.onActivated.addListener(activated);
  chrome.tabs.onUpdated.addListener(updated);
  chrome.tabs.onRemoved.addListener(removed);

  try {
    const { image, width, height, visible } = await collect().catch(error => {
      if (!(error instanceof PanelChanged)) throw error;

      // collect() has restored the source. Never present a broken stitch as complete.
      tiles.length = 0;

      return visibleArea({ reason: error.message });
    });

    const png = image instanceof Blob ? image : await image.convertToBlob({ type: "image/png" });

    const source = await checkTab();
    await preview({ png, width, height, tiles, visible }, source);

    return !!visible;
  } finally {
    if (canvas) canvas.width = 0;

    chrome.tabs.onActivated.removeListener(activated);
    chrome.tabs.onUpdated.removeListener(updated);
    chrome.tabs.onRemoved.removeListener(removed);
  }
}

async function feedback(text: string, title = "Capture full page") {
  await Promise.all([
    chrome.action.setBadgeText({ text }),
    chrome.action.setTitle({ title }),
    chrome.action.setBadgeTextColor({ color: "#FFFFFF" }),
    chrome.action.setBadgeBackgroundColor({ color: text === "!" ? "#101010" : "#444444" }),
  ]);
}

async function showCaptureError(tabId: number, windowId: number) {
  const [active] = await chrome.tabs.query({ windowId, active: true });
  if (active?.id !== tabId) return;

  // A browser-owned popup also works on pages that prohibit injection.
  await chrome.action.setPopup({ tabId, popup: "notice.html" });

  try {
    await chrome.action.openPopup({ windowId });
  } finally {
    // A configured popup would consume the next camera click.
    await chrome.action.setPopup({ tabId, popup: "" });
  }
}

async function startCapture(tabId: number, windowId: number, choice?: Choice) {
  if (busy) return false;

  busy = true;
  clearTimeout(clearBadge);

  try {
    await feedback("…", "Capturing full page…");

    if (choice) await chrome.tabs.update(tabId, { active: true });

    const visible = await capture(tabId, windowId, choice);
    await feedback("✓", visible ? "Visible area only" : "Preview ready");

    return true;
  } catch (error) {
    const message = error instanceof CaptureError ? error.message : "Keep the tab active and try again.";
    await chrome.action.setTitle({ title: message });

    // Signal completion only once the camera is back in capture mode.
    await showCaptureError(tabId, windowId).catch(() => {});
    await feedback("!", message);

    return false;
  } finally {
    busy = false;
    clearBadge = setTimeout(() => feedback(""), 3000);
  }
}

chrome.action.onClicked.addListener(tab => {
  if (tab.id !== undefined) return startCapture(tab.id, tab.windowId);
});

async function captureEmbedded(choice: Choice, windowId: number) {
  const access = choice.access && frameAccess(choice.access);

  if (!access || !await chrome.permissions.request(access)) return "denied";

  try {
    return await startCapture(choice.tabId, windowId, choice);
  } finally {
    await chrome.permissions.remove(access);
  }
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.action !== "capture-panel" || !sender.tab || !sender.url?.startsWith(chrome.runtime.getURL("preview.html#"))) return;

  const choice: Choice = message.choice;

  if (choice.access) return captureEmbedded(choice, sender.tab.windowId);

  return startCapture(choice.tabId, sender.tab.windowId, choice);
});
