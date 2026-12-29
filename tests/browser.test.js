import "../scripts/build.js";
import { setDefaultTimeout, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { chromium } from "playwright-core";

setDefaultTimeout(60000);

const helium = "/Applications/Helium.app/Contents/MacOS/Helium";
const executablePath = Bun.env.CHROMIUM_PATH ?? (await Bun.file(helium).exists() ? helium : chromium.executablePath());
const extension = Bun.fileURLToPath(new URL("../dist", import.meta.url));

function browserTest(name, run) {
  test(name, async () => {
    await using cleanup = new AsyncDisposableStack();
    await run(cleanup);
  });
}

async function launch(cleanup, {
  dpr = 1, viewport = { width: 640, height: 450 }, profile = "", documents = new Map(),
} = {}) {
  const received = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      received.push([request.method, pathname + search]);

      if (pathname === "/slow.svg") await Bun.sleep(800);

      if (pathname === "/slow.svg" || pathname === "/lazy.svg") {
        return new Response(Bun.file("tests/lazy.svg"));
      }

      return new Response(Bun.file(pathname === "/chat" ? "tests/chat.html" : "tests/fixture.html"));
    },
  });
  cleanup.defer(() => server.stop(true));
  const { origin } = server.url;

  const context = await chromium.launchPersistentContext(profile, {
    executablePath,
    headless: true,
    viewport,
    deviceScaleFactor: viewport ? dpr : undefined,
    args: [
      "--enable-unsafe-extension-debugging",
      "--use-mock-clipboard",
      "--window-size=1100,850",
      "--force-device-scale-factor=" + dpr,
      "--load-extension=" + extension,
      "--disable-extensions-except=" + extension,
    ],
  });
  cleanup.defer(() => context.close());
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });

  const page = context.pages()[0];
  const fixtures = new Set([origin + "/lazy.svg", origin + "/slow.svg"]);
  const network = [];
  const sockets = [];

  if (documents.size) {
    // Keep multi-origin fixtures entirely local, including unexpected requests.
    await context.route(/^https?:/, route => {
      const body = documents.get(route.request().url());

      if (!body) return route.abort();

      return route.fulfill({ contentType: "text/html", body });
    });
  }

  context.on("request", request => {
    if (/^https?:/.test(request.url())) network.push(request);
  });
  await context.routeWebSocket(/.*/, socket => {
    sockets.push(socket.url());

    return socket.close();
  });

  cleanup.defer(() => {
    const unexpected = network.filter(request => {
      if (request.method() !== "GET" || request.serviceWorker()) return true;
      if (documents.has(request.url())) return request.resourceType() !== "document";

      return !fixtures.has(request.url()) || request.frame() !== page.mainFrame();
    });
    assert.deepEqual(unexpected.map(request => [request.method(), request.resourceType(), request.url()]), []);
    assert.deepEqual(sockets, []);
  });

  const isLongshot = worker => worker.url().endsWith("/background.js");
  const worker = context.serviceWorkers().find(isLongshot) ??
    await context.waitForEvent("serviceworker", { predicate: isLongshot, timeout: 8000 });
  const id = new URL(worker.url()).host;
  assert.equal(await worker.evaluate(() => chrome.action.onClicked.hasListeners()), true);
  const browser = await context.browser().newBrowserCDPSession();

  // A fresh Helium profile can reload its initial tab during first-run setup.
  if (executablePath === helium) await Bun.sleep(2300);

  async function open(scenario, path = "/") {
    const url = origin + path + "?" + scenario;
    fixtures.add(url);
    await page.goto(url);
    await page.bringToFront();
  }

  async function trigger() {
    const { targetInfos } = await browser.send("Target.getTargets", {
      filter: [{ type: "tab" }, { exclude: true }],
    });
    const { targetId } = targetInfos.find(target => target.url === page.url());
    await browser.send("Extensions.triggerAction", { id, targetId });
  }

  async function status() {
    return worker.evaluate(async () => ({
      badge: await chrome.action.getBadgeText({}),
      title: await chrome.action.getTitle({}),
    }));
  }

  async function waitForBadge(badges = ["✓", "!"], timeout = 10000) {
    const deadline = Date.now() + timeout;
    const previewURL = "chrome-extension://" + id + "/preview.html#";

    while (Date.now() < deadline) {
      const result = await status();

      // The previous capture's checkmark can outlive its tab by three seconds.
      if (badges.includes(result.badge)) {
        if (result.badge !== "✓") return result;

        const tab = context.pages().find(page => page.url().startsWith(previewURL));
        if (tab) return { ...result, tab };
      }

      await Bun.sleep(50);
    }

    assert.fail("Timed out waiting for badge " + JSON.stringify(await status()));
  }

  async function preview(timeout = 10000) {
    const { badge, title, tab } = await waitForBadge(["✓", "!"], timeout);
    assert.equal(badge, "✓", title);
    await tab.locator("#shot").waitFor({ state: "visible", timeout: 6000 });

    return tab;
  }

  async function copy(timeout) {
    const tab = await preview(timeout);
    await tab.keyboard.press("c");
    await tab.locator('#copy[data-state="success"]').waitFor({ timeout: 6000 });
    await tab.close();
    await page.bringToFront();
  }

  return { context, page, worker, open, trigger, waitForBadge, network, received, preview, copy };
}

async function checkStyles(page) {
  const changes = await page.locator("header[style],footer[style],aside[style],html[style]").evaluateAll(
    elements => elements.map(element => [element.tagName, element.getAttribute("style")])
  );

  assert.deepEqual(changes, []);
}

async function readPNGFile(download) {
  return Buffer.from(await Bun.file(await download.path()).arrayBuffer());
}

async function readPNG(page, rulerX = 10) {
  return page.evaluate(async rulerX => {
    const [item] = await navigator.clipboard.read();
    const blob = await item.getType("image/png");
    const bitmap = await createImageBitmap(blob);
    const { width, height } = bitmap;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const column = x => Array.from({ length: height }, (_, y) => {
      const i = 4 * (y * width + x);

      return pixels[i] * 65536 + pixels[i + 1] * 256 + pixels[i + 2];
    });

    return {
      type: blob.type, width, height,
      ruler: column(rulerX),
      markers: column(width - 10),
      images: column(Math.round(width / 8)),
      jump: column(Math.round(width * 0.625)),
      center: column(Math.round(width / 2 + 5)),
    };
  }, rulerX);
}

// Helium adds a little noise to canvas readback. Adjacent test stripes
// differ by at least 47 in a channel, so a single missing row still fails.
function near(pixel, color) {
  return [0, 8, 16].every(shift => Math.abs(((pixel >> shift) & 255) - ((color >> shift) & 255)) <= 5);
}

for (const [scenario, dpr] of [["long", 1], ["shadow", 2], ["fractional", 1.25], ["overlap", 1]]) {
  browserTest(`copy ${scenario} at ${dpr}x`, async cleanup => {
    const { page, open, trigger, copy } = await launch(cleanup, { dpr });
    await open(scenario);
    const before = await page.evaluate(() => {
      scrollTo({ top: 301, behavior: "instant" });
      document.querySelector("section").scrollTop = 161;

      return {
        y: scrollY,
        panel: document.querySelector("section").scrollTop,
        height: document.scrollingElement.scrollHeight,
      };
    });

    await trigger();
    await copy();
    const png = await readPNG(page);
    assert.equal(png.type, "image/png");
    assert.equal(png.width, Math.round(640 * dpr));
    assert.equal(png.height, Math.round(before.height * dpr));
    assert.equal(await page.evaluate(() => scrollY), before.y);
    assert.equal(await page.evaluate(() => document.querySelector("section").scrollTop), before.panel);
    await checkStyles(page);
    assert.equal(await page.evaluate(() => document.getAnimations()[0].playState), "running");

    const colors = [0xfe140a, 0x0c46f0, 0x12cc44, 0x712be3];
    const runs = colors.map(color => png.markers.filter(pixel => near(pixel, color)).length);
    const mismatch = [];

    for (let i = 0; i < png.ruler.length; i++) {
      const y = Math.ceil((i + 0.5) / dpr) - 1;
      const color = (y * 73 % 251) * 65536 + (y * 89 % 197) * 256 + (y * 47 % 149);

      if (!near(png.ruler[i], color)) mismatch.push([i, y, png.ruler[i].toString(16), color.toString(16)]);
    }

    assert.equal(mismatch.length, 0, JSON.stringify(mismatch.slice(0, 5)));
    assert.deepEqual(runs, [32 * dpr, 32 * dpr, Math.round(27 * dpr), scenario === "shadow" ? 20 * dpr : 0]);
    if (scenario !== "overlap") assert.ok(near(png.images[Math.round(1470 * dpr)], 0xe811a4));
  });
}

browserTest("short page, shortcut, transient badge and privacy boundary", async cleanup => {
  const { worker, page, open, trigger, waitForBadge, copy } = await launch(cleanup);
  await open("short");
  const details = await worker.evaluate(async () => ({
    commands: await chrome.commands.getAll(),
    manifest: chrome.runtime.getManifest(),
    databases: await indexedDB.databases(),
    cacheNames: await caches.keys(),
  }));
  assert.equal(details.commands[0].name, "_execute_action");
  assert.ok(details.commands[0].shortcut);
  assert.deepEqual(details.manifest.permissions.sort(), ["activeTab", "scripting"]);
  assert.equal(details.manifest.host_permissions, undefined);
  assert.deepEqual(details.manifest.optional_host_permissions.sort(), [
    "https://*.claudeusercontent.com/*", "https://*.googleusercontent.com/*",
  ]);
  assert.deepEqual(await worker.evaluate(async () => (await chrome.permissions.getAll()).origins), []);
  assert.equal(details.manifest.optional_permissions, undefined);
  assert.equal(details.manifest.content_scripts, undefined);
  assert.equal(details.manifest.web_accessible_resources, undefined);
  assert.match(details.manifest.content_security_policy.extension_pages, /connect-src 'none'/);
  assert.deepEqual(details.databases, []);
  assert.deepEqual(details.cacheNames, []);

  await trigger();
  await copy();
  const png = await readPNG(page);
  assert.equal(png.width, 640);
  assert.equal(png.height, 450);
  assert.equal((await waitForBadge([""])).title, "Capture full page");
  assert.deepEqual(await worker.evaluate(async () => [
    await indexedDB.databases(), await caches.keys(), performance.getEntriesByType("resource").map(e => e.initiatorType),
  ]), [[], [], []]);
});

browserTest("the preview and worker enforce connect-src even for an active local site", async cleanup => {
  const { worker, page, open, trigger, preview, received } = await launch(cleanup);
  await open("short");
  await trigger();
  const tab = await preview();
  const probe = new URL("/connection-check", page.url()).href;

  // Only test code attempts this connection. The loopback server must never receive it.
  async function checkPolicy(url) {
    const violation = new Promise(resolve => {
      addEventListener("securitypolicyviolation", event => {
        resolve([event.effectiveDirective, event.disposition]);
      }, { once: true });
    });

    try {
      await fetch(url, { mode: "no-cors" });

      return "connected";
    } catch {
      const timeout = new Promise(resolve => setTimeout(() => resolve("no policy event"), 2000));

      return Promise.race([violation, timeout]);
    }
  }

  const results = await Promise.all([tab.evaluate(checkPolicy, probe), worker.evaluate(checkPolicy, probe)]);
  assert.deepEqual(results, [["connect-src", "enforce"], ["connect-src", "enforce"]]);
  assert.ok(received.some(([, path]) => path === "/?short"));
  assert.ok(!received.some(([, path]) => path === "/connection-check"));
});

browserTest("offline capture keeps the source private and exports only the PNG", async cleanup => {
  const { context, page, open, trigger, preview, network, received } = await launch(cleanup, { viewport: null });
  await open("short");
  await page.evaluate(() => {
    document.title = "private-fixture-title";
    history.replaceState(null, "", "/private-fixture-url?key=private-fixture-token");
    document.body.style.height = "1800px";
  });

  // Exercise the file handoff without invoking an operating system share destination.
  await context.addInitScript(() => {
    if (location.protocol !== "chrome-extension:") return;

    navigator.canShare = () => true;
    navigator.share = async data => {
      window.shared = {
        keys: Object.keys(data),
        files: data.files.map(({ name, type, size }) => ({ name, type, size })),
      };
    };
  });
  await context.setOffline(true);
  assert.equal(await page.evaluate(() => navigator.onLine), false);
  const requests = network.length;
  const hits = received.length;

  await trigger();
  const tab = await preview();
  const imageURL = await tab.locator("#shot").getAttribute("src");
  assert.match(tab.url(), /^chrome-extension:\/\/[a-p]{32}\/preview\.html#[\da-f-]{36}$/);
  assert.match(imageURL, /^blob:chrome-extension:\/\/[a-p]{32}\/[\da-f-]{36}$/);
  assert.doesNotMatch(await tab.title(), /private-fixture/);
  assert.equal(await tab.evaluate(() => window.shared), undefined);

  await tab.keyboard.press("y");
  await tab.locator('#copy[data-state="success"]').waitFor({ timeout: 6000 });
  const download = tab.waitForEvent("download", { timeout: 5000 });
  await tab.keyboard.press("s");
  const file = await download;
  const png = await readPNGFile(file);
  assert.match(file.suggestedFilename(), /^Longshot-[\dT-]+\.png$/);
  assert.equal(png.readUInt32BE(20), 1800);
  assert.equal(png.includes("private-fixture"), false);

  for (let i = 8; i < png.length; i += png.readUInt32BE(i) + 12) {
    assert.doesNotMatch(png.toString("ascii", i + 4, i + 8), /^(tEXt|iTXt|zTXt|eXIf)$/);
  }

  await tab.keyboard.press("h");
  assert.deepEqual(await tab.evaluate(() => window.shared), {
    keys: ["files"],
    files: [{ name: file.suggestedFilename(), type: "image/png", size: png.length }],
  });

  const opened = context.waitForEvent("page", { timeout: 5000 });
  await tab.keyboard.press("o");
  const raw = await opened;
  await raw.waitForLoadState();
  assert.equal(raw.url(), imageURL);
  assert.equal(await raw.evaluate(() => document.images[0]?.naturalHeight), 1800);
  assert.deepEqual(await tab.evaluate(async () => [
    localStorage.length, sessionStorage.length, await indexedDB.databases(), await caches.keys(),
  ]), [0, 0, [], []]);

  await raw.close();
  await tab.close();
  await page.bringToFront();
  assert.deepEqual(await page.evaluate(async () => (await navigator.clipboard.read()).map(item => item.types)), [["image/png"]]);
  assert.equal((await readPNG(page)).height, 1800);
  assert.equal(network.length, requests);
  assert.equal(received.length, hits);
});

async function chatState(page) {
  return page.evaluate(() => {
    const root = document.querySelector("main").shadowRoot ?? document;
    const styles = [...new Set([...document.querySelectorAll("[style]"), ...root.querySelectorAll("[style]")])];

    return {
      y: scrollY,
      nav: document.querySelector("nav").scrollTop,
      area: root.querySelector("section").scrollTop,
      draft: root.querySelector("textarea").value,
      styles: styles.map(el => [el.tagName, el.style.cssText]),
    };
  });
}

async function previewPixel(tab, x, y) {
  return tab.locator("#shot").evaluate((image, [x, y]) => {
    const ctx = new OffscreenCanvas(1, 1).getContext("2d");
    ctx.drawImage(image, -x, -y);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;

    return r * 65536 + g * 256 + b;
  }, [x, y]);
}

for (const [mode, dpr] of [
  ["chat", 1], ["chat", 1.25], ["sticky", 2], ["overlay", 1], ["divider", 1],
  ["pinned", 1], ["locked-panel", 1], ["reverse", 1], ["open-shadow", 1],
]) {
  browserTest(`captures the conversation with one interface in the ${mode} layout at ${dpr}x`, async cleanup => {
    const { page, open, trigger, copy, network } = await launch(cleanup, { dpr, viewport: { width: 960, height: 660 } });
    await open(mode, "/chat");
    const before = await chatState(page);

    await trigger();
    await copy(15000);
    const png = await readPNG(page, 224 * dpr + 10);
    const height = mode === "pinned" ? 2341 : 2285;

    assert.equal(png.width, 960 * dpr);
    assert.equal(png.height, Math.round(height * dpr));
    assert.deepEqual(await chatState(page), before);
    assert.equal(network.length, 1);

    for (let row = 0; row < Math.round(2173 * dpr); row++) {
      const y = Math.floor((row + 0.5) / dpr);
      const expected = (y * 73 % 251) * 65536 + (y * 89 % 197) * 256 + y * 47 % 149;
      assert.ok(near(png.ruler[48 * dpr + row], expected), "conversation row " + row);
    }

    assert.equal(png.images.filter(color => near(color, 0xfe140a)).length, 28 * dpr);
    assert.ok(png.images.slice(660 * dpr).every(color => near(color, 0x272727)));
    assert.ok(png.markers.slice(0, 48 * dpr).every(color => near(color, 0x12cc44)));
    assert.ok(png.markers.slice(48 * dpr, -64 * dpr).every(color => near(color, 0x191919)));
    assert.ok(png.markers.slice(-64 * dpr).every(color => near(color, 0x12cc44)));
    assert.ok(png.jump.every(color => !near(color, 0xfe140a)));
    assert.ok(png.center.every(color => !near(color, 0xfe140a)));
  });
}

browserTest("a growing panel falls back to the restored viewport with a persistent label", async cleanup => {
  const { page, open, trigger, preview } = await launch(cleanup);
  await open("chat", "/chat");
  const before = await chatState(page);
  await page.evaluate(async () => {
    const area = document.querySelector("section");
    area.addEventListener("scroll", () => {
      if (area.scrollTop > 0 && area.scrollTop < 800) {
        document.querySelector("#messages").classList.add("longer");
      }
    });
    document.styleSheets[0].insertRule("#messages.longer { height: 2450px; }");
    await navigator.clipboard.writeText("sentinel");
  });

  await trigger();
  const tab = await preview();

  assert.match(await tab.locator("#guidance").innerText(), /panel moved or changed size/);
  assert.equal(await tab.locator(".notice").isVisible(), false);
  assert.match(await tab.locator("#format").textContent(), /Visible area only/);
  assert.equal(await tab.locator("#dimensions").textContent(), "640 × 450");
  assert.equal(await tab.locator("#panels").isVisible(), false);
  const y = before.area;
  assert.ok(near(await previewPixel(tab, 234, 48), (y * 73 % 251) * 65536 + (y * 89 % 197) * 256 + y * 47 % 149));

  const download = tab.waitForEvent("download");
  await tab.keyboard.press("s");
  assert.match((await download).suggestedFilename(), /^Longshot-visible-/);

  await tab.close();
  await page.bringToFront();
  assert.deepEqual(await chatState(page), before);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "sentinel");
});

browserTest("a full-window scroll panel is captured from top to bottom", async cleanup => {
  const { page, open, trigger, copy } = await launch(cleanup);
  await open("panel");
  await trigger();
  await copy();

  const png = await readPNG(page);
  assert.equal(png.height, 1400);
  assert.equal(png.width, 640);
  assert.equal(await page.locator("section").evaluate(el => el.scrollTop), 0);
});

browserTest("panel framing rounds the total height once at fractional browser zoom", async cleanup => {
  const { page, worker, open, trigger, preview } = await launch(cleanup, { viewport: null });
  await open("chat", "/chat");
  const width = (await page.screenshot()).readUInt32BE(16);

  for (const zoom of [1.1, 1.5]) {
    await worker.evaluate(factor => chrome.tabs.setZoom(factor), zoom);
    await page.waitForFunction(factor => Math.abs(devicePixelRatio - factor) < 0.001, zoom);
    const before = await chatState(page);

    await trigger();
    const tab = await preview(15000);

    assert.equal(await tab.locator("#dimensions").textContent(), `${width} × ${Math.round(2285 * zoom)}`);
    assert.deepEqual(await chatState(page), before);
    await tab.close();
    await page.bringToFront();
  }
});

browserTest("switching tabs during a panel capture restores the draft without a fallback capture", async cleanup => {
  const { context, page, open, trigger, waitForBadge } = await launch(cleanup, { viewport: null });
  await open("sticky", "/chat");
  const before = await chatState(page);

  await trigger();
  await page.waitForFunction(() => document.querySelector("section").scrollTop === 0);
  const other = await context.newPage();
  await other.bringToFront();

  assert.equal((await waitForBadge()).badge, "!");
  assert.equal(context.pages().some(tab => tab.url().includes("/preview.html#")), false);
  await page.bringToFront();
  assert.deepEqual(await chatState(page), before);
});

async function splitPanels(page, stacked = false) {
  await page.evaluate(stacked => {
    document.body.replaceChildren();
    document.body.style.height = "100vh";

    for (const [offset, height] of [[0, 1400], [50, 1877]]) {
      const pane = document.createElement("section");
      pane.style.cssText = stacked
        ? "position:fixed;left:0;width:100%;height:50%;top:" + offset + "%"
        : "position:fixed;top:0;width:50%;height:100%;left:" + offset + "%";

      const content = document.createElement("div");
      content.style.height = height + "px";
      content.style.background = offset ? "#444" : "#aaa";
      pane.append(content);
      document.body.append(pane);
      pane.scrollTop = 201;
    }
  }, stacked);
}

browserTest("ambiguous panels offer an immediate visible screenshot and a keyboard choice", async cleanup => {
  // Helium restores the native capture surface when switching back from the preview.
  const { page, open, trigger, preview } = await launch(cleanup, { viewport: null });
  await open("split");
  await splitPanels(page);
  const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);
  await page.evaluate(() => navigator.clipboard.writeText("sentinel"));

  await trigger();
  const tab = await preview();

  assert.equal(await tab.locator("#dimensions").textContent(), `${width} × ${height}`);
  assert.equal(await tab.locator("#copy").isEnabled(), true);
  assert.ok(near(await previewPixel(tab, 80, 40), 0xaaaaaa));
  assert.ok(near(await previewPixel(tab, width - 80, 40), 0x444444));
  assert.equal(await tab.locator("#guidance-title").innerText(), "Choose a panel");
  assert.equal(await tab.locator(".notice").isVisible(), false);
  assert.equal(await tab.locator("#site-info").isVisible(), false);
  assert.deepEqual(await tab.locator("#panels kbd").allTextContents(), ["1", "2"]);
  assert.equal(await tab.getByRole("button", { name: "Capture left" }).isVisible(), true);
  assert.equal(await tab.getByRole("button", { name: "Capture right" }).isVisible(), true);
  assert.equal(await tab.locator('[aria-keyshortcuts="1"]').count(), 1);

  const closed = tab.waitForEvent("close", { timeout: 10000 });
  await tab.keyboard.press("2");
  await closed;
  const full = await preview();

  assert.equal(await full.locator("#dimensions").textContent(), `${width} × 1877`);
  assert.equal(await full.locator("#panels").isVisible(), false);
  assert.doesNotMatch(await full.locator("#format").textContent(), /Visible area/);
  await full.close();
  await page.bringToFront();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "sentinel");
  assert.deepEqual(await page.locator("section").evaluateAll(elements => elements.map(el => el.scrollTop)), [201, 201]);
});

browserTest("three panels follow screen order and keep the third shortcut", async cleanup => {
  const { page, open, trigger, preview } = await launch(cleanup, { viewport: null });
  await open("short");
  await page.evaluate(() => {
    document.body.style.cssText = "height:100vh; display:flex; flex-direction:row-reverse";

    for (const height of [1790, 1650, 1540]) {
      const pane = document.createElement("section");
      pane.style.cssText = "flex:1; height:100%";
      const content = document.createElement("div");
      content.style.height = height + "px";
      pane.append(content);
      document.body.append(pane);
    }

    document.querySelector("canvas").remove();
  });

  await trigger();
  const tab = await preview();

  assert.deepEqual(await tab.locator("#panels .ready").allTextContents(), ["Left", "Middle", "Right"]);
  assert.deepEqual(await tab.locator("#panels kbd").allTextContents(), ["1", "2", "3"]);

  const closed = tab.waitForEvent("close", { timeout: 10000 });
  await tab.keyboard.press("3");
  await closed;
  const full = await preview();

  assert.match(await full.locator("#dimensions").textContent(), / × 1790$/);
});

browserTest("choosing a panel inside an inset frame keeps both sets of margins", async cleanup => {
  const { page, open, trigger, preview } = await launch(cleanup, { viewport: null });
  await open("short");
  await page.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;left:120px;top:32px;width:calc(100% - 120px);height:calc(100% - 52px);border:0";
    frame.srcdoc = `<!doctype html><style>
      body { display:flex; margin:0; padding:24px 0 16px; background:#454482 }
      section { flex:1; height:calc(100vh - 40px); overflow:auto }
      div { height:1410px; background:#25879a }
      section:last-child div { height:1800px; background:#df9808 }
    </style>
    <section><div></div></section><section><div></div></section>`;
    const ready = new Promise(resolve => frame.onload = () => resolve());
    document.body.replaceChildren(frame);

    return ready;
  });
  const inner = page.mainFrame().childFrames()[0];
  await inner.locator("section").last().evaluate(pane => { pane.scrollTop = 90; });
  const width = await page.evaluate(() => innerWidth);

  await trigger();
  const tab = await preview();
  const closed = tab.waitForEvent("close", { timeout: 15000 });
  await tab.keyboard.press("2");
  await closed;
  const full = await preview();

  assert.equal(await full.locator("#dimensions").innerText(), `${width} × 1892`);
  assert.ok(near(await previewPixel(full, width - 18, 55), 0x454482));
  assert.ok(near(await previewPixel(full, width - 18, 56), 0xdf9808));
  assert.ok(near(await previewPixel(full, width - 18, 1855), 0xdf9808));
  assert.ok(near(await previewPixel(full, width - 18, 1856), 0x454482));
  assert.equal(await inner.locator("section").last().evaluate(pane => pane.scrollTop), 90);
});

browserTest("the focused pane breaks a tie without prompting", async cleanup => {
  const { page, open, trigger, preview } = await launch(cleanup);
  await open("split");
  await splitPanels(page);
  await page.locator("section").first().focus();

  await trigger();
  const full = await preview();

  assert.equal(await full.locator("#dimensions").textContent(), "640 × 1400");
  assert.equal(await full.locator("#panels").isVisible(), false);
});

browserTest("choosing a stacked panel keeps its neighbor once and the controls steady", async cleanup => {
  const { page, open, trigger, preview } = await launch(cleanup, { viewport: null });
  await open("split");
  await splitPanels(page, true);
  const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);

  await trigger();
  const tab = await preview();
  const bounds = await tab.locator("fieldset").boundingBox();
  const lower = tab.getByRole("button", { name: "Capture lower panel" });
  assert.equal(await tab.getByRole("button", { name: "Capture upper panel" }).getAttribute("aria-keyshortcuts"), "1");
  assert.equal(await lower.getAttribute("aria-keyshortcuts"), "2");
  await tab.keyboard.press("c");
  await tab.locator('#copy[data-state="success"]').waitFor();

  assert.equal(await tab.locator("#guidance").isVisible(), true);
  assert.deepEqual(await tab.locator("fieldset").boundingBox(), bounds);

  const closed = tab.waitForEvent("close", { timeout: 10000 });
  await lower.click();
  await closed;
  const full = await preview();
  const boundary = Math.round(height / 2);

  assert.equal(await full.locator("#dimensions").textContent(), `${width} × ${1877 + boundary}`);
  assert.ok(near(await previewPixel(full, 80, boundary - 1), 0xaaaaaa));
  assert.ok(near(await previewPixel(full, 80, boundary), 0x444444));
  assert.ok(near(await previewPixel(full, 80, boundary + 1876), 0x444444));
});

browserTest("growing documents report a capture error without overwriting the clipboard", async cleanup => {
  const { worker, page, open, trigger, waitForBadge } = await launch(cleanup);

  await open("growth");
  await page.evaluate(() => navigator.clipboard.writeText("sentinel"));
  await trigger();

  const result = await waitForBadge();
  assert.equal(result.badge, "!");
  assert.match(result.title, /changed size/);
  const notice = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const popups = await chrome.runtime.getContexts({ contextTypes: ["POPUP"] });

    return {
      urls: popups.map(view => view.documentUrl),
      nextClick: await chrome.action.getPopup({ tabId: tab.id }),
    };
  });

  assert.deepEqual(notice.urls, [new URL("notice.html", worker.url()).href]);
  assert.equal(notice.nextClick, "");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "sentinel");
  assert.equal(await page.evaluate(() => scrollY), 0);
  await checkStyles(page);
});

browserTest("heading updates keep the capture running, changing the page stops it", async cleanup => {
  const { page, open, trigger, preview, waitForBadge } = await launch(cleanup, { viewport: null });
  await open("long");
  const width = await page.evaluate(() => innerWidth);

  await page.evaluate(() => {
    addEventListener("scroll", () => history.replaceState(null, "", "#row-" + scrollY));
  });

  await trigger();
  const full = await preview();

  assert.equal(await full.locator("#dimensions").innerText(), `${width} × 1823`);
  assert.match(page.url(), /#row-/);
  await full.close();
  await page.bringToFront();

  await page.evaluate(() => {
    addEventListener("scroll", () => history.pushState(null, "", "/another-page"), { once: true });
  });
  await trigger();
  await page.waitForURL("**/another-page*", { timeout: 5000 });

  assert.equal((await waitForBadge()).badge, "!");
  assert.equal(await page.evaluate(() => scrollY), 0);
});

browserTest("duplicate invocation, switching tabs, navigation, closure and retry", async cleanup => {
  const { context, page, worker, open, trigger, waitForBadge, copy } = await launch(cleanup, { viewport: null });
  await open("long");
  await page.evaluate(() => scrollTo({ top: 270, behavior: "instant" }));
  await page.evaluate(() => navigator.clipboard.writeText("sentinel"));
  await trigger();
  await page.waitForFunction(() => scrollY > 300, null, { timeout: 5000 });
  await trigger();
  const other = await context.newPage();
  await other.bringToFront();

  assert.equal((await waitForBadge()).badge, "!");
  await page.bringToFront();
  assert.equal(await page.evaluate(() => scrollY), 270);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "sentinel");
  assert.equal(await page.locator("[style]").count(), 0);

  await trigger();
  await page.waitForFunction(() => scrollY > 300, null, { timeout: 5000 });
  await open("short");

  assert.equal((await waitForBadge()).badge, "!");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "sentinel");

  await trigger();
  await copy();

  await open("long");
  await trigger();
  await page.waitForFunction(() => scrollY > 300, null, { timeout: 5000 });
  await page.close();

  assert.equal((await waitForBadge()).badge, "!");
  assert.equal(await worker.evaluate(() => chrome.tabs.onActivated.hasListeners()), false);
});

for (const scale of [1, 2]) {
  browserTest(`browser zoom on a native ${scale}x viewport`, async cleanup => {
    const { page, worker, open, trigger, copy } = await launch(cleanup, { viewport: null, dpr: scale });
    await open("long");

    // The physical viewport stays the same even when innerWidth is rounded in CSS pixels.
    const nativeWidth = (await page.screenshot()).readUInt32BE(16);

    for (const zoom of [0.8, 1.1, 1.25, 1.5, 2]) {
      await worker.evaluate(factor => chrome.tabs.setZoom(factor), zoom);
      await page.waitForFunction(factor => Math.abs(devicePixelRatio - factor) < 0.001, scale * zoom, { timeout: 3000 });
      const [pageHeight, dpr] = await page.evaluate(() =>
        [document.scrollingElement.scrollHeight, devicePixelRatio]
      );

      await trigger();
      await copy(35000);

      const png = await readPNG(page);
      assert.equal(png.width, nativeWidth, zoom + "x width");
      assert.equal(png.height, Math.round(pageHeight * dpr));
    }
  });
}

browserTest("follows nested full-window frames, keeps every row and restores the inner scroll", async cleanup => {
  const { page, open, trigger, copy } = await launch(cleanup, { dpr: 2 });
  await open("short");
  const content = (await Bun.file("tests/fixture.html").text()).replace(/<img [^>]+>/, "");

  await page.evaluate(async html => {
    const wrapper = '<style>html,body,iframe{border:0;margin:0;width:100%;height:100%;overflow:hidden;display:block}</style>';
    document.body.removeAttribute("style");
    document.body.innerHTML = wrapper + '<iframe hidden style="display:none"></iframe><iframe></iframe>';
    const outer = document.querySelector("iframe:last-child");
    const loaded = new Promise(resolve => outer.onload = resolve);
    outer.srcdoc = wrapper + '<iframe></iframe>';
    await loaded;

    const inner = outer.contentDocument.querySelector("iframe");
    const ready = new Promise(resolve => inner.onload = resolve);
    inner.srcdoc = html;
    await ready;
    inner.contentWindow.scrollTo({ top: 283, behavior: "instant" });
  }, content);

  const inner = page.mainFrame().childFrames().at(-1).childFrames()[0];
  assert.deepEqual(await inner.evaluate(() => [innerWidth, innerHeight, scrollY]), [640, 450, 283]);

  await trigger();
  await copy();

  const png = await readPNG(page);
  assert.equal(png.width, 1280);
  assert.equal(png.height, 3646);
  assert.equal(png.markers.filter(color => near(color, 0xfe140a)).length, 64);
  assert.equal(png.markers.filter(color => near(color, 0x0c46f0)).length, 64);

  for (const [row, pixel] of png.ruler.entries()) {
    const y = Math.floor(row / 2);
    const color = (y * 73 % 251) * 65536 + (y * 89 % 197) * 256 + y * 47 % 149;

    assert.ok(near(pixel, color), "inner row " + row);
  }

  assert.equal(await inner.evaluate(() => scrollY), 283);
  await checkStyles(inner);
  await checkStyles(page);
});

browserTest("full-window frames survive fractional viewport and end-of-page rounding", async cleanup => {
  const { page, worker, open, trigger, preview } = await launch(cleanup, { viewport: null });
  await open("short");
  await page.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0";
    frame.srcdoc = `<!doctype html><style>body{margin:0}main{height:1573px}footer{height:22px;background:#248356}</style>
      <main></main><footer></footer>`;
    const ready = new Promise(resolve => frame.onload = () => resolve());
    document.body.replaceChildren(frame);

    return ready;
  });
  const width = (await page.screenshot()).readUInt32BE(16);

  for (const zoom of [1.1, 2]) {
    await worker.evaluate(value => chrome.tabs.setZoom(value), zoom);
    await page.waitForFunction(value => Math.abs(devicePixelRatio - value) < .001, zoom);
    const height = await page.evaluate(() => Math.round(1595 * devicePixelRatio));

    await trigger();
    const tab = await preview(20000);

    assert.equal(await tab.locator("#dimensions").textContent(), `${width} × ${height}`);
    assert.ok(near(await previewPixel(tab, 40, height - 1), 0x248356));
    await tab.close();
    await page.bringToFront();
  }
});

browserTest("a nested artifact keeps half-pixel frame insets and every row at 2x", async cleanup => {
  const { page, open, trigger, copy } = await launch(cleanup, { dpr: 2 });
  await open("short");
  const content = (await Bun.file("tests/fixture.html").text()).replace(/<img [^>]+>/, "");

  // The public viewer has a fractional top bar and a second, full-size srcdoc frame.
  await page.evaluate(async html => {
    document.body.style.cssText = "height:100vh; background:#169765";
    document.body.innerHTML = '<iframe style="position:fixed;left:9px;top:46.5px;width:calc(100% - 18px);height:calc(100% - 55.5px);border:0;border-radius:12px"></iframe>';
    const outer = document.querySelector("iframe");
    const loaded = new Promise(resolve => outer.onload = resolve);
    outer.srcdoc = '<style>body{margin:0}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style><iframe></iframe>';
    await loaded;

    const inner = outer.contentDocument.querySelector("iframe");
    const ready = new Promise(resolve => inner.onload = resolve);
    inner.srcdoc = html;
    await ready;
    inner.contentWindow.scrollTo({ top: 283, behavior: "instant" });
  }, content);

  await trigger();
  await copy();
  const png = await readPNG(page, 50);
  const edge = await readPNG(page, 20);

  assert.equal(png.width, 1280);
  assert.equal(png.height, 93 + 3646 + 18);
  assert.ok(png.ruler.slice(0, 93).every(color => near(color, 0x169765)));
  assert.ok(png.ruler.slice(-18).every(color => near(color, 0x169765)));

  for (const [row, pixel] of png.ruler.slice(93, -18).entries()) {
    const y = Math.floor(row / 2);
    const color = (y * 73 % 251) * 65536 + (y * 89 % 197) * 256 + y * 47 % 149;

    assert.ok(near(pixel, color), "artifact row " + row);

    if (row >= 24 && row < 3646 - 24) {
      assert.ok(near(edge.ruler[93 + row], color), "rounded frame edge at row " + row);
    }
  }

  const inner = page.mainFrame().childFrames()[0].childFrames()[0];
  assert.equal(await inner.evaluate(() => scrollY), 283);
});

browserTest("Apps Script asks on demand, keeps the preview on denial and releases the host after retry", async cleanup => {
  const app = "https://script.google.com/macros/s/fixture/exec";
  const origin = "https://n-longshot-temporary-website-fixture-multiple-lines-0lu-script.googleusercontent.com";
  const frame = origin + "/userCodeAppPanel?private=fixture";
  const wrapper = src => `<!doctype html>
    <style>body,html,iframe { margin:0; border:0; width:100%; height:100%; display:block; overflow:hidden }</style>
    <iframe sandbox="allow-same-origin allow-scripts" src="${src}"></iframe>`;
  const documents = new Map([
    [app, wrapper(frame)],
    [frame, wrapper(origin + "/blank")],
    [origin + "/blank", "<!doctype html><main style='height:3473px'>Inner document</main>"],
  ]);
  const { page, worker, trigger, preview } = await launch(cleanup, { documents, viewport: null });
  await page.goto(app);
  await page.bringToFront();
  const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);

  await worker.evaluate(() => {
    self.requests = [];

    chrome.permissions.request = async access => {
      self.requests.push(access);

      if (self.requests.length > 1) return true;

      return new Promise(resolve => { self.decline = () => resolve(false); });
    };

    chrome.permissions.remove = async access => {
      self.released = access;

      return true;
    };
  });

  await trigger();
  const tab = await preview();
  const allow = tab.getByRole("button", { name: "Allow & capture full page" });
  const info = tab.getByRole("button", { name: "View site access details" });

  assert.deepEqual(await worker.evaluate(() => self.requests), []);
  assert.match(await tab.locator("#format").textContent(), /Visible area only/);
  assert.equal(await allow.isVisible(), true);
  assert.equal(await tab.locator(".notice").isVisible(), false);

  await info.focus();
  await tab.keyboard.press("Enter");
  await tab.locator("#site:popover-open").waitFor();

  assert.equal(await tab.locator("#host").textContent(), new URL(origin).hostname);
  assert.deepEqual(await worker.evaluate(() => self.requests), []);

  await tab.keyboard.press("Tab");
  await tab.keyboard.press("Escape");

  assert.equal(await tab.locator("#site").isVisible(), false);
  assert.equal(await info.evaluate(button => button === document.activeElement), true);
  assert.equal(await tab.locator("#guidance").isVisible(), true);

  await tab.keyboard.press("1");
  await tab.locator('#panels button[aria-busy="true"]').waitFor();
  assert.equal(await tab.getByText("Starting capture…").isVisible(), true);

  await tab.keyboard.press("1");
  await allow.evaluate(button => button.click());

  assert.equal(await tab.locator("#copy").isEnabled(), true);
  assert.equal(await tab.locator("#save").isEnabled(), true);

  await worker.evaluate(() => self.decline());
  await tab.getByText("Access wasn’t granted").waitFor();

  assert.equal(await allow.getAttribute("aria-busy"), null);
  assert.equal(await allow.isEnabled(), true);
  assert.equal(await tab.locator("#guidance").isVisible(), true);

  const access = { origins: [origin + "/*"] };
  assert.deepEqual(await worker.evaluate(() => self.requests), [access]);
  assert.deepEqual(await worker.evaluate(async () => (await chrome.permissions.getAll()).origins), []);
  assert.equal(await tab.locator("#copy").isEnabled(), true);
  assert.equal(await tab.locator("#save").isEnabled(), true);
  assert.equal(await tab.locator("#dimensions").textContent(), `${width} × ${height}`);

  // Headless tests simulate consent. Give the retry an accessible document at
  // the same frame index to exercise rediscovery, capture and permission cleanup.
  await page.locator("iframe").evaluate((frame, html) => {
    const ready = new Promise(resolve => frame.addEventListener("load", () => resolve(), { once: true }));
    frame.srcdoc = html;

    return ready;
  }, "<!doctype html><body style='margin:0;height:3473px'>Inner document</body>");

  const closed = tab.waitForEvent("close", { timeout: 20000 });
  await tab.getByRole("button", { name: "Allow & capture full page" }).click();
  await closed;
  const full = await preview();

  assert.deepEqual(await worker.evaluate(() => self.requests), [access, access]);
  assert.deepEqual(await worker.evaluate(() => self.released), access);
  assert.equal(await full.locator("#dimensions").textContent(), `${width} × 3473`);
  assert.doesNotMatch(await full.locator("#format").textContent(), /Visible area/);
});

browserTest("Claude asks for just the selected artifact, never for the chat or the visible image", async cleanup => {
  const app = "https://claude.ai/chat/fixture";
  const host = "www.claudeusercontent.com";
  const viewer = `https://${host}/viewer?private=fixture`;
  const artifact = `<!doctype html>
    <style>body { margin:0 } main { height:1960px; background:#344576 } footer { height:25px; background:#82ead8 }</style>
    <main></main><footer></footer>`;
  const documents = new Map([
    [app, `<!doctype html><style>
      body { margin:0; height:100vh; display:grid; grid-template:48px 1fr 24px / 36% 1fr }
      header, footer { grid-column:1 / -1; background:#eeb896 }
      main { overflow:auto; background:#111827 }
      section { height:1520px; border-top:20px solid #fe140a }
      iframe { box-sizing:border-box; width:100%; height:100%; border:2px solid #335544 }
    </style>
    <header></header><main><section></section></main>
    <iframe src="${viewer}" sandbox="allow-scripts allow-same-origin"></iframe><footer></footer>`],
    [viewer, artifact],
  ]);
  const { page, worker, trigger, preview } = await launch(cleanup, { documents, viewport: null });
  await page.goto(app);
  await page.bringToFront();
  const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);
  const access = { origins: [`https://${host}/*`] };

  await worker.evaluate(() => {
    self.permissionsLog = [];

    chrome.permissions.request = async access => {
      self.permissionsLog.push(["request", access]);

      return self.permissionsLog.length > 1;
    };

    chrome.permissions.remove = async access => {
      self.permissionsLog.push(["remove", access]);

      return true;
    };
  });

  await trigger();
  const first = await preview();
  const choice = first.getByRole("button", { name: "Allow & capture artifact" });

  assert.equal(await first.locator("#guidance-title").innerText(), "Choose a panel");
  assert.equal(await first.getByRole("button", { name: "Capture left panel" }).getAttribute("aria-keyshortcuts"), "1");
  assert.equal(await choice.getAttribute("aria-keyshortcuts"), "2");
  await first.locator("#site-info").click();
  assert.equal(await first.locator("#host").innerText(), host);
  assert.doesNotMatch(await first.locator("body").innerText(), /private|fixture/);
  await first.keyboard.press("Escape");
  assert.deepEqual(await worker.evaluate(() => self.permissionsLog), []);

  const firstClosed = first.waitForEvent("close", { timeout: 15000 });
  await first.keyboard.press("1");
  await firstClosed;
  const chat = await preview();

  assert.equal(await chat.locator("#dimensions").innerText(), `${width} × 1612`);
  assert.deepEqual(await worker.evaluate(() => self.permissionsLog), []);
  await chat.close();
  await page.bringToFront();

  await trigger();
  const tab = await preview();
  await tab.keyboard.press("2");
  await tab.getByText("Access wasn’t granted").waitFor({ timeout: 4000 });

  assert.equal(await tab.locator("#dimensions").innerText(), `${width} × ${height}`);
  assert.equal(await tab.locator("#save").isEnabled(), true);
  assert.equal(await tab.locator("#panels button:enabled").count(), 2);
  assert.deepEqual(await worker.evaluate(() => self.permissionsLog), [["request", access]]);

  // Supply an accessible document at the same frame index for simulated consent.
  await page.locator("iframe").evaluate((frame, html) => {
    const ready = new Promise(resolve => frame.addEventListener("load", () => resolve(), { once: true }));
    frame.srcdoc = html;

    return ready;
  }, artifact);
  const inner = page.mainFrame().childFrames()[0];
  await inner.evaluate(() => scrollTo(0, 153));

  const closed = tab.waitForEvent("close", { timeout: 15000 });
  await tab.getByRole("button", { name: "Allow & capture artifact" }).click();
  await closed;
  const full = await preview();

  assert.deepEqual(await worker.evaluate(() => self.permissionsLog), [
    ["request", access], ["request", access], ["remove", access],
  ]);
  assert.equal(await full.locator("#dimensions").innerText(), `${width} × 2061`);
  assert.equal(await full.locator("#guidance").isVisible(), false);
  assert.equal(await inner.evaluate(() => scrollY), 153);
  assert.ok(near(await previewPixel(full, 18, 54), 0xfe140a));
  assert.ok(near(await previewPixel(full, 18, height - 1), 0x111827));
  assert.ok(near(await previewPixel(full, 18, height + 54), 0x111827));
  assert.ok(near(await previewPixel(full, 18, 2036), 0x111827));
  assert.ok(near(await previewPixel(full, 18, 2037), 0xeeb896));
  assert.ok(near(await previewPixel(full, width - 18, 49), 0x335544));
  assert.ok(near(await previewPixel(full, width - 18, 50), 0x344576));
  assert.ok(near(await previewPixel(full, width - 18, 2034), 0x82ead8));
  assert.ok(near(await previewPixel(full, width - 18, 2035), 0x335544));
  assert.ok(near(await previewPixel(full, width - 18, 2037), 0xeeb896));
});

browserTest("unrelated apps and frame hosts never offer temporary access", async cleanup => {
  const pairs = [
    ["https://script.google.com/macros/s/fixture/exec", "https://unrelated.googleusercontent.com/embed"],
    ["https://claude.ai/public/artifacts/fixture", "https://www.claudeusercontent.com.example/embed"],
    ["https://other.example/reader", "https://www.claudeusercontent.com/fixture"],
  ];
  const documents = new Map();

  for (const [app, frame] of pairs) {
    documents.set(app, `<!doctype html><iframe style="position:fixed;inset:0;width:100%;height:100%;border:0" src="${frame}"></iframe>`);
    documents.set(frame, "<!doctype html><main style='height:1400px'>Other embed</main>");
  }

  const { page, trigger, preview } = await launch(cleanup, { documents });

  for (const [app] of pairs) {
    await page.goto(app);
    await page.bringToFront();
    await trigger();
    const tab = await preview();

    assert.match(await tab.locator("#format").textContent(), /Visible area only/);
    assert.equal(await tab.locator("#panels button").count(), 0);
    assert.equal(await tab.locator("#site-info").isVisible(), false);
    assert.match(await tab.locator("#reason").innerText(), /can’t scroll/);
    assert.equal(await tab.locator('[aria-keyshortcuts="1"]').count(), 0);
    await tab.close();
  }
});

browserTest("waits for a page-initiated image request and captures rendered iframe content", async cleanup => {
  const { page, open, trigger, copy, network } = await launch(cleanup);
  await open("long");
  await page.evaluate(() => {
    for (const [top, color, sandbox] of [[480, "#43b8fe", false], [560, "#106833", true]]) {
      const frame = document.createElement("iframe");
      if (sandbox) frame.setAttribute("sandbox", "");

      frame.style.cssText = `position:absolute;left:64px;top:${top}px;width:80px;height:45px;border:0`;
      frame.srcdoc = `<body style="background:${color}">`;
      document.body.append(frame);
    }

    addEventListener("scroll", () => {
      const image = new Image(80, 55);
      image.style.cssText = "position:absolute;left:64px;top:740px";
      image.src = "/slow.svg";
      document.body.append(image);
    }, { once: true });
  });

  await trigger();
  await copy();

  const png = await readPNG(page);
  assert.ok(near(png.images[510], 0x43b8fe));
  assert.ok(near(png.images[575], 0x106833));
  assert.ok(near(png.images[755], 0xe811a4));
  assert.equal(network.find(req => req.url().endsWith("/slow.svg")).frame(), page.mainFrame());
});

browserTest("mid-capture failure restores the page and keeps error details private", async cleanup => {
  const { worker, page, open, trigger, waitForBadge } = await launch(cleanup);
  await open("long");
  await page.evaluate(async () => {
    scrollTo({ top: 313, behavior: "instant" });
    await navigator.clipboard.writeText("sentinel");
  });

  await worker.evaluate(() => {
    const capture = chrome.tabs.captureVisibleTab;
    let calls = 0;

    chrome.tabs.captureVisibleTab = (...args) => {
      calls++;

      if (calls === 2) {
        chrome.tabs.captureVisibleTab = capture;
        throw new Error("sensitive details");
      }

      return capture(...args);
    };
  });

  await trigger();
  const result = await waitForBadge();

  assert.equal(result.badge, "!");
  assert.doesNotMatch(result.title, /sensitive/);
  assert.equal(await page.evaluate(() => scrollY), 313);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "sentinel");
  assert.equal(await page.evaluate(() => document.getAnimations()[0].playState), "running");
  await checkStyles(page);
});

browserTest("preview defaults to Fit page and remembers fit and auto-close for the next capture", async cleanup => {
  const { context, page, open, trigger, preview } = await launch(cleanup, { viewport: null });
  await open("short");
  const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);
  await page.evaluate(() => navigator.clipboard.writeText("sentinel"));
  await trigger();
  const tab = await preview();
  assert.equal(await tab.locator("#dimensions").textContent(), `${width} × ${height}`);
  assert.equal(await tab.locator("#close").isChecked(), false);
  assert.equal(await tab.evaluate(() => localStorage.length), 0);
  assert.equal(await tab.locator("main.fit").count(), 1);
  assert.equal(await tab.locator("#fit").getAttribute("title"), "Fit width (F)");

  await tab.keyboard.press("f");
  assert.equal(await tab.locator("main.fit").count(), 0);
  assert.equal(await tab.locator("#fit").getAttribute("title"), "Fit page (F)");

  const download = tab.waitForEvent("download", { timeout: 5000 });
  await tab.keyboard.press("s");
  const file = await download;
  assert.match(file.suggestedFilename(), /^Longshot-.*\.png$/);
  const data = await readPNGFile(file);
  assert.equal(data.readUInt32BE(16), width);
  assert.equal(data.readUInt32BE(20), height);
  assert.equal(tab.isClosed(), false);

  await tab.keyboard.press("a");
  assert.equal(await tab.locator("#close").isChecked(), true);
  const opened = context.waitForEvent("page", { timeout: 5000 });
  const closed = tab.waitForEvent("close", { timeout: 5000 });
  await tab.keyboard.press("o");
  const raw = await opened;
  await closed;
  await raw.waitForLoadState();
  assert.equal(await raw.evaluate(async () => (await chrome.tabs.getCurrent()).active), true);
  assert.ok(raw.url().startsWith("blob:chrome-extension://"), raw.url());
  assert.equal(await raw.evaluate(() => document.images[0]?.naturalHeight), height);

  await raw.close();
  await page.bringToFront();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "sentinel");
  await trigger();
  const second = await preview();
  assert.equal(await second.locator("#close").isChecked(), true);
  assert.equal(await second.locator("main.fit").count(), 0);
  assert.deepEqual(await second.evaluate(() => ({ ...localStorage })), { closeAfterAction: "true", fitPage: "false" });
  await second.locator("#fit").click();

  const copied = second.waitForEvent("close", { timeout: 5000 });
  await second.keyboard.press("c");
  await copied;
  await page.bringToFront();
  assert.equal((await readPNG(page)).height, height);

  await trigger();
  const third = await preview();
  assert.equal(await third.locator("main.fit").count(), 1);
  const downloadOnClose = third.waitForEvent("download", { timeout: 5000 });
  const saved = third.waitForEvent("close", { timeout: 5000 });
  await third.keyboard.press("s");
  const savedFile = await downloadOnClose;
  await saved;
  assert.equal((await readPNGFile(savedFile)).readUInt32BE(20), height);
});

browserTest("closing the preview after copy returns to the captured tab", async cleanup => {
  const { worker, open, trigger, preview } = await launch(cleanup, { viewport: null });
  await open("short");

  const activeTab = () => worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    return tab.id;
  });
  const source = await activeTab();
  await worker.evaluate(() => chrome.tabs.create({ active: false, url: "about:blank" }));

  await trigger();
  const first = await preview();
  await first.keyboard.press("c");
  await first.locator('#copy[data-state="success"]').waitFor({ timeout: 5000 });
  await first.close();
  assert.equal(await activeTab(), source);

  await worker.evaluate(openerTabId => chrome.tabs.create({
    active: false, url: "about:blank", openerTabId,
  }), source);

  for (const pinned of [false, true]) {
    if (pinned) await worker.evaluate(id => chrome.tabs.update(id, { pinned: true }), source);

    await trigger();
    const tab = await preview();
    await tab.locator("#close").check();

    const closed = tab.waitForEvent("close", { timeout: 5000 });
    await tab.keyboard.press("c");
    await closed;

    assert.equal(await activeTab(), source, `auto-close with pinned=${pinned}`);
  }
});

// Measure the settled button without waiting for the spinning child or the export.
async function waitForPress(button) {
  await button.evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished));
  });
}

browserTest("pending actions lock only themselves and retain focus, contrast and layout", async cleanup => {
  const { open, trigger, preview } = await launch(cleanup, { viewport: { width: 1100, height: 760 } });
  await open("short");
  await trigger();
  const tab = await preview();
  const copy = tab.locator("#copy");
  const buttons = tab.locator("fieldset button");
  const appearance = () => buttons.evaluateAll(elements => elements.map(button => {
    const { backgroundColor, color } = getComputedStyle(button);
    const { x, y, width, height } = button.getBoundingClientRect();

    return [button.id, backgroundColor, color, x, y, width, height];
  }));
  await tab.evaluate(() => {
    window.writes = 0;
    navigator.clipboard.write = () => {
      window.writes++;

      return new Promise((resolve, reject) => {
        window.finishCopy = resolve;
        window.failCopy = () => reject(new DOMException("Denied", "NotAllowedError"));
      });
    };
  });

  await copy.focus();
  const initial = await appearance();
  const shareEnabled = await tab.locator("#share").isEnabled();

  for (const key of ["Control+y", "Meta+y", "Shift+y", "Alt+y"]) {
    await tab.keyboard.press(key);
  }

  assert.equal(await tab.evaluate(() => window.writes), 0);

  await tab.keyboard.press("c");
  await tab.keyboard.press("y");
  await tab.keyboard.press("c");
  await tab.keyboard.press("Enter");
  await tab.locator('#copy[data-state="pending"]').waitFor({ timeout: 3000 });

  assert.equal(await tab.evaluate(() => window.writes), 1);
  assert.equal(await copy.getAttribute("aria-busy"), "true");
  assert.equal(await copy.isDisabled(), true);
  assert.equal(await tab.evaluate(() => document.activeElement.id), "copy");
  assert.equal(await tab.locator("#save").isEnabled(), true);
  assert.equal(await tab.locator("#open").isEnabled(), true);
  assert.equal(await tab.locator("#share").isEnabled(), shareEnabled);
  await waitForPress(copy);
  assert.deepEqual(await appearance(), initial);

  await tab.keyboard.press("a");
  const download = tab.waitForEvent("download", { timeout: 5000 });
  await tab.keyboard.press("s");
  await download;
  await Bun.sleep(450);
  assert.equal(tab.isClosed(), false);
  assert.equal(await tab.locator("#save").getAttribute("data-state"), "success");
  assert.equal(await copy.getAttribute("data-state"), "pending");

  await tab.evaluate(() => window.failCopy());
  await tab.locator('#copy[data-state="error"]').waitFor({ timeout: 3000 });
  await Bun.sleep(450);
  assert.equal(tab.isClosed(), false);
  assert.equal(await copy.isEnabled(), true);
  assert.equal(await copy.getAttribute("aria-label"), "Retry copy");
  assert.deepEqual(await appearance(), initial);

  await tab.keyboard.press("c");
  await tab.evaluate(() => window.finishCopy());
  await tab.locator('#copy[data-state="success"]').waitFor({ timeout: 3000 });
  assert.equal(await copy.isEnabled(), true);
  assert.equal(await tab.getByRole("button", { name: "Copied" }).count(), 1);

  // Starting another action during the close delay keeps the preview alive.
  await tab.keyboard.press("c");
  await Bun.sleep(450);
  assert.equal(await tab.evaluate(() => window.writes), 3);
  assert.equal(await copy.getAttribute("data-state"), "pending");
  const closed = tab.waitForEvent("close", { timeout: 3000 });
  await tab.evaluate(() => window.finishCopy());
  await closed;
});

browserTest("the icon and label change together and a shortcut during success skips idle", async cleanup => {
  const { open, trigger, preview } = await launch(cleanup, { viewport: { width: 1100, height: 760 } });
  await open("short");
  await trigger();
  const tab = await preview();
  const copy = tab.locator("#copy");
  const bounds = () => copy.locator(".feedback, kbd").evaluateAll(items =>
    items.map(item => item.getBoundingClientRect().toJSON())
  );
  await tab.emulateMedia({ reducedMotion: "no-preference" });
  await tab.evaluate(() => {
    navigator.clipboard.write = () => new Promise(resolve => { window.complete = resolve; });
  });
  const initial = await bounds();

  await copy.click();
  await tab.locator('#copy[data-state="pending"]').waitFor();
  assert.equal(await tab.getByRole("button", { name: "Copying" }).count(), 1);
  assert.equal(await copy.locator(".ring").evaluate(el => getComputedStyle(el).animationPlayState), "running");
  await waitForPress(copy);
  assert.deepEqual(await bounds(), initial);

  // Let the spinner finish its minimum reading time before sampling the handoff.
  await Bun.sleep(310);
  const motion = await copy.evaluate(async button => {
    const transitions = () => button.getAnimations({ subtree: true }).filter(a => a instanceof CSSTransition);
    for (const animation of transitions()) animation.finish();

    window.complete();
    await Promise.resolve();
    const animations = transitions();

    for (const animation of animations) {
      animation.pause();
      animation.currentTime = 25;
    }

    const layers = animations.filter(a => a.transitionProperty === "opacity").map(a => {
      const layer = a.effect.target;

      return {
        label: layer.textContent.trim(),
        icon: !!layer.querySelector("svg"),
        opacity: Number(getComputedStyle(layer).opacity),
        duration: a.effect.getTiming().duration
      };
    });

    for (const animation of animations) animation.finish();

    return layers;
  });
  assert.deepEqual(motion.map(layer => layer.label), ["Copying", "Copied"]);
  assert.ok(motion.every(layer => layer.icon && layer.duration === 160 && layer.opacity > 0 && layer.opacity < 1));
  assert.ok(Math.abs(motion[0].opacity + motion[1].opacity - 1) < .01);
  assert.equal(await tab.getByRole("button", { name: "Copied" }).count(), 1);
  assert.deepEqual(await bounds(), initial);

  await tab.keyboard.press("c");
  assert.equal(await copy.getAttribute("data-state"), "success");

  await tab.mouse.move(0, 0);
  await tab.locator("main").focus();
  await copy.evaluate(button => {
    window.returned = {};
    button.addEventListener("transitionend", event => {
      if (button.dataset.state === "idle" && event.propertyName === "opacity") {
        window.returned[event.target.className] = event.elapsedTime;
      }
    });
    window.complete();
  });
  await tab.waitForFunction(() => window.returned.idle && window.returned.success, null, { timeout: 5000 });
  assert.deepEqual(await tab.evaluate(() => window.returned), { idle: .1, success: .1 });
  assert.deepEqual(await bounds(), initial);
});

browserTest("fast exports give clicks and shortcuts the same press, box and check", async cleanup => {
  const { open, trigger, preview, context } = await launch(cleanup, { viewport: { width: 1100, height: 760 } });
  await open("short");
  await context.addInitScript(() => { navigator.canShare = () => true; });
  await trigger();
  const tab = await preview();
  await tab.emulateMedia({ reducedMotion: "no-preference" });

  // Resolve immediately, including Save, Open and Share, without leaving the preview.
  await tab.evaluate(() => {
    navigator.clipboard.write = async () => {};
    navigator.share = async () => {};
    chrome.tabs.create = async () => ({});
    HTMLAnchorElement.prototype.click = () => {};

    window.samples = {};
    const observer = new MutationObserver(records => {
      for (const { target: button } of records) {
        const samples = window.samples[button.id] ??= [];
        const state = button.dataset.state;
        if (state !== "success") {
          samples.push(state);
          continue;
        }

        const press = button.getAnimations().find(animation => animation.id === "press");
        const result = button.querySelector(".success");
        const fade = result.getAnimations().find(a => a.transitionProperty === "opacity");
        const tick = result.querySelector("path").getAnimations()[0];
        const frames = [];

        for (const ms of [0, 40, 100, 160, 190]) {
          for (const animation of [press, fade, tick]) {
            animation.pause();
            animation.currentTime = ms;
          }

          frames.push({
            scale: new DOMMatrixReadOnly(getComputedStyle(button).transform).a,
            opacity: Number(getComputedStyle(result).opacity),
            clip: getComputedStyle(result.querySelector("path")).clipPath
          });
        }

        for (const animation of [press, fade, tick]) animation.finish();
        samples.push(frames);
      }
    });
    observer.observe(document.querySelector("fieldset"), { subtree: true, attributeFilter: ["data-state"] });
  });

  const actions = { copy: "c", save: "s", open: "o", share: "h" };
  for (const key of Object.values(actions)) await tab.keyboard.press(key);

  await tab.waitForFunction(() =>
    [...document.querySelectorAll("fieldset button")].every(button =>
      button.dataset.state === "idle" && getComputedStyle(button.querySelector(".idle")).opacity === "1"
    ), null, { timeout: 5000 }
  );
  for (const id of Object.keys(actions)) await tab.locator("#" + id).click();

  const samples = await tab.evaluate(() => window.samples);
  const expected = samples.copy[0];
  for (const id of Object.keys(actions)) {
    assert.deepEqual(samples[id], [expected, "idle", expected], id);
  }

  const [start, box, drawing, settled, end] = expected;
  assert.equal(start.opacity, 0);
  assert.ok(box.opacity > .5 && box.scale < 1);
  assert.equal(box.clip, start.clip);
  assert.notEqual(drawing.clip, box.clip);
  assert.notEqual(drawing.clip, "none");
  assert.ok(drawing.scale > 1 && drawing.scale < 1.005);
  assert.equal(settled.scale, 1);
  assert.equal(settled.opacity, 1);
  assert.notEqual(settled.clip, drawing.clip);
  assert.notEqual(settled.clip, "none");
  assert.deepEqual(end, { scale: 1, opacity: 1, clip: "none" });
});

browserTest("a brief copy releases the button before the spinner finishes and the next press wins", async cleanup => {
  const { open, trigger, preview } = await launch(cleanup);
  await open("short");
  await trigger();
  const tab = await preview();
  const copy = tab.locator("#copy");
  const state = () => copy.getAttribute("data-state");
  const start = Date.now();
  await tab.clock.install({ time: start });
  await tab.clock.pauseAt(start + 1000);
  await tab.evaluate(() => {
    navigator.clipboard.write = () => new Promise(resolve => setTimeout(resolve, 175));
  });

  await tab.keyboard.press("c");
  await tab.clock.fastForward(159);
  assert.equal(await state(), "idle");
  await tab.clock.fastForward(1);
  assert.equal(await state(), "pending");
  await tab.clock.fastForward(15);
  assert.equal(await copy.isEnabled(), true);
  await tab.clock.fastForward(284);
  assert.equal(await state(), "pending");
  await tab.clock.fastForward(1);
  assert.equal(await state(), "success");

  await tab.keyboard.press("c");
  await tab.clock.fastForward(160);
  await tab.clock.fastForward(15);
  await tab.evaluate(() => {
    navigator.clipboard.write = async () => { throw new DOMException("Denied", "NotAllowedError"); };
  });
  await tab.keyboard.press("c");
  await tab.clock.fastForward(300);
  assert.equal(await state(), "error");
});

browserTest("notices keep their remaining time across hover and focus, and Escape leaves the image open", async cleanup => {
  const { open, trigger, preview } = await launch(cleanup);
  await open("short");
  await trigger();
  const tab = await preview();
  const notice = tab.locator(".notice");
  const start = Date.now();
  await tab.clock.install({ time: start });
  await tab.clock.pauseAt(start + 1000);
  await tab.evaluate(() => {
    navigator.clipboard.write = async () => { throw new DOMException("Denied", "NotAllowedError"); };
  });

  await tab.keyboard.press("c");
  await tab.clock.fastForward(7800);
  const box = await notice.boundingBox();
  await tab.mouse.move(box.x + 20, box.y + 25);
  await tab.clock.fastForward(10000);
  assert.ok(await notice.isVisible());

  await tab.keyboard.press("Tab");
  await notice.locator("button").focus();
  await tab.mouse.move(0, 0);
  await tab.clock.fastForward(5000);
  assert.ok(await notice.isVisible());

  await tab.locator("main").focus();
  await tab.clock.fastForward(1199);
  assert.ok(await notice.isVisible());
  await tab.clock.fastForward(1);
  assert.equal(await notice.isVisible(), false);

  await tab.keyboard.press("c");
  await tab.keyboard.press("Escape");
  assert.equal(await notice.isVisible(), false);
  assert.ok(await tab.locator("#shot").isVisible());
});

browserTest("slow keyboard actions spin and reduced motion keeps only the fade for both inputs", async cleanup => {
  const { open, trigger, preview } = await launch(cleanup, { viewport: { width: 1100, height: 760 } });
  await open("short");
  await trigger();
  const tab = await preview();
  const copy = tab.locator("#copy");
  await tab.emulateMedia({ reducedMotion: "no-preference" });
  await tab.evaluate(() => {
    navigator.clipboard.write = () => new Promise(resolve => { window.complete = resolve; });
  });

  await tab.keyboard.press("c");
  await tab.locator('#copy[data-state="pending"]').waitFor();
  assert.equal(await copy.locator(".ring").evaluate(el => getComputedStyle(el).animationPlayState), "running");

  await tab.evaluate(() => window.complete());
  await tab.locator('#copy[data-state="success"]').waitFor();

  await tab.emulateMedia({ reducedMotion: "reduce" });
  await tab.keyboard.press("c");
  await tab.locator('#copy[data-state="pending"]').waitFor();
  assert.equal(await copy.locator(".ring").isVisible(), false);
  // The dots are horizontal strokes whose SVG bounding box has zero height.
  assert.notEqual(await copy.locator(".dots").evaluate(el => getComputedStyle(el).display), "none");
  await tab.evaluate(() => window.complete());
  await tab.locator('#copy[data-state="success"]').waitFor();
  assert.equal(await copy.evaluate(el => el.getAnimations({ subtree: true }).every(a => a.transitionProperty === "opacity")), true);

  const download = tab.waitForEvent("download");
  await tab.locator("#save").click();
  await download;
  assert.equal(await tab.getByRole("button", { name: "Started" }).count(), 1);
  const result = await tab.locator("#save .success").evaluate(el => {
    const { transform, filter, transitionProperty } = getComputedStyle(el);

    return { transform, filter, transitionProperty };
  });
  assert.deepEqual(result, { transform: "none", filter: "none", transitionProperty: "opacity" });
  assert.equal(await tab.evaluate(() => document.getAnimations().every(a => a.transitionProperty === "opacity")), true);

  for (const colorScheme of ["light", "dark"]) {
    await tab.emulateMedia({ forcedColors: "active", colorScheme, reducedMotion: "reduce" });
    const matchesText = await tab.locator("fieldset .success svg").evaluateAll(icons =>
      icons.every(icon => getComputedStyle(icon).stroke === getComputedStyle(icon.closest("button")).color)
    );
    assert.equal(matchesText, true, colorScheme);
  }
});

browserTest("backdrop follows the captured colors, respects reduced motion and stays out of exports", async cleanup => {
  const { page, open, trigger, preview, worker } = await launch(cleanup, { viewport: null });
  await open("short");
  await page.evaluate(() => {
    document.getElementById("ruler").remove();
    document.body.style.cssText = "height:1800px;background:linear-gradient(to right,red 60%,blue 60%)";
  });
  await trigger();
  const tab = await preview();
  const wash = tab.locator("#wash");
  const shot = tab.locator("#shot");

  await tab.emulateMedia({ reducedMotion: "no-preference" });
  const colors = await wash.evaluate(element => ["--first", "--second"].map(key => element.style.getPropertyValue(key)));
  assert.deepEqual(colors, ["hsl(0 72% 54%)", "hsl(240 68% 48%)"]);
  const bounds = await shot.boundingBox();
  const initial = await wash.evaluate(element => getComputedStyle(element).transform);
  await tab.waitForFunction(value => getComputedStyle(document.getElementById("wash")).transform !== value, initial, { timeout: 3000 });
  assert.deepEqual(await shot.boundingBox(), bounds);
  assert.equal(await tab.evaluate(() => localStorage.length), 0);

  const loop = await wash.evaluate(async element => {
    const drift = element.getAnimations().find(animation => animation.animationName === "drift");
    drift.pause();
    await drift.ready;
    const { duration } = drift.effect.getTiming();
    const stage = element.parentElement.getBoundingClientRect();
    const points = [];
    let margin = Infinity;

    for (let i = 0; i <= 60; i++) {
      drift.currentTime = duration * i / 60;
      const box = element.getBoundingClientRect();
      margin = Math.min(margin, stage.left - box.left, stage.top - box.top, box.right - stage.right, box.bottom - stage.bottom);
      points.push([box.x, box.y]);
    }

    const steps = points.slice(1).map(([x, y], i) => Math.hypot(x - points[i][0], y - points[i][1]));

    return { margin, start: points[0], end: points.at(-1), min: Math.min(...steps), max: Math.max(...steps) };
  });
  assert.deepEqual(loop.start, loop.end);
  assert.ok(loop.margin > 0);
  assert.ok(loop.min > 0 && loop.min / loop.max > 0.95);

  await tab.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await wash.evaluate(element => element.getAnimations().length), 0);
  assert.equal(await tab.locator("aside").evaluate(element => getComputedStyle(element).backgroundColor), "rgb(33, 33, 33)");

  await worker.evaluate(() => chrome.tabs.setZoom(2));
  await tab.waitForFunction(() => devicePixelRatio === 2, null, { timeout: 3000 });
  assert.equal(await tab.locator("aside").evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await tab.locator("main.fit").evaluate(el => el.scrollHeight <= el.clientHeight), true);

  await tab.keyboard.press("c");
  await tab.locator('#copy[data-state="success"]').waitFor({ timeout: 6000 });
  await tab.close();
  await page.bringToFront();
  const png = await readPNG(page);
  assert.equal(png.height, 1800);
  assert.ok(near(png.ruler[900], 0xff0000));
  assert.ok(near(png.markers[900], 0x0000ff));
});

async function checkOriginal(tab, width, height, rulerX = 10, rulerY = 0) {
  const dimensions = width + " × " + height;
  assert.equal(await tab.locator("#dimensions").textContent(), dimensions);
  assert.equal(await tab.locator("#shot").evaluate(image => image.naturalHeight), 32767);
  assert.ok((await tab.locator("#guidance").innerText()).includes("Save keeps all " + dimensions + " pixels"));

  const download = tab.waitForEvent("download", { timeout: 15000 });
  await tab.keyboard.press("s");
  const data = await readPNGFile(await download);
  assert.equal(await tab.locator(".notice").isVisible(), false);
  assert.equal(data.readUInt32BE(16), width);
  assert.equal(data.readUInt32BE(20), height);

  const chunks = [];

  for (let i = 8; i < data.length;) {
    const length = data.readUInt32BE(i);
    const end = i + 8 + length;
    assert.equal(data.readUInt32BE(end), Bun.hash.crc32(data.subarray(i + 4, end)));

    if (data.toString("ascii", i + 4, i + 8) === "IDAT") chunks.push(data.subarray(i + 8, end));

    i = end + 4;
  }

  const pixels = Buffer.from(Bun.inflateSync(Buffer.concat(chunks), { windowBits: 15 }).buffer);
  const stride = width * 4 + 1;
  assert.equal(pixels.length, stride * height);
  const pixel = (x, y) => pixels.readUIntBE(y * stride + 1 + x * 4, 3);

  for (let y = 0; y < 3000; y++) {
    const expected = (y * 73 % 251) * 65536 + (y * 89 % 197) * 256 + (y * 47 % 149);
    assert.ok(near(pixel(rulerX, rulerY + y), expected), "row " + y);
  }

  return pixel;
}

browserTest("oversized document keeps every row in one original PNG", async cleanup => {
  const { page, open, trigger, preview } = await launch(cleanup, { viewport: { width: 480, height: 2000 } });
  await open("tall");
  await trigger();
  const tab = await preview(40000);
  const pixel = await checkOriginal(tab, 480, 40000);

  assert.equal(await page.evaluate(() => scrollY), 0);
  assert.ok(near(pixel(420, 39999), 0x0c46f0));
});

browserTest("oversized conversation saves a single interface at full resolution", async cleanup => {
  const { page, open, trigger, preview } = await launch(cleanup, { viewport: { width: 640, height: 2000 } });
  await open("bigchat", "/chat");
  const before = await chatState(page);

  await trigger();
  const tab = await preview(40000);
  const pixel = await checkOriginal(tab, 640, 34112, 234, 48);

  assert.deepEqual(await chatState(page), before);

  for (let y = 0; y < 34000; y++) {
    assert.ok(near(pixel(630, 48 + y), 0x191919), "background row " + y);
  }

  assert.ok(near(pixel(630, 0), 0x12cc44));
  assert.ok(near(pixel(630, 34111), 0x12cc44));
  assert.ok(near(pixel(10, 34111), 0x272727));
});

browserTest("failed copy, canceled share and expired preview never export or auto-close", async cleanup => {
  const { page, open, trigger, preview } = await launch(cleanup);
  await open("short");
  await page.evaluate(() => navigator.clipboard.writeText("sentinel"));
  await trigger();
  const tab = await preview();

  await tab.evaluate(() => {
    // Keep system dialogs out of automation.
    navigator.clipboard.write = async () => { throw new DOMException("Denied", "NotAllowedError"); };
    navigator.share = async ({ files }) => {
      window.sharedTypes = files.map(file => file.type);

      throw new DOMException("Canceled", "AbortError");
    };
  });
  await tab.locator("#close").check();
  await tab.locator("#copy").click();
  const alert = tab.locator(".notice [role=alert]");
  await alert.getByText("Couldn’t copy the PNG").waitFor({ timeout: 3000 });
  await tab.getByRole("button", { name: "Dismiss notice" }).click();
  assert.equal(await alert.isVisible(), false);

  if (await tab.locator("#share").isEnabled()) {
    await tab.keyboard.press("h");
    assert.deepEqual(await tab.evaluate(() => window.sharedTypes), ["image/png"]);
    assert.equal(await tab.locator("#status").textContent(), "");
    assert.equal(await alert.isVisible(), false);
  }

  await tab.reload();
  await tab.getByRole("heading", { name: "Preview expired" }).waitFor({ timeout: 3000 });
  assert.match(await tab.getByRole("alert").innerText(), /Reloading clears the screenshot/);
  assert.equal(await tab.getByRole("button", { name: "Close preview" }).isVisible(), true);
  assert.equal(await tab.locator("aside").isVisible(), false);
  assert.equal(await tab.locator("#copy").isDisabled(), true);
  assert.equal(await tab.locator("#shot").getAttribute("src"), null);

  const closed = tab.waitForEvent("close", { timeout: 3000 });

  // Escape closes the preview on keydown, before Playwright can send keyup.
  // On a slow runner the tab can close before the keydown itself is acknowledged.
  await tab.keyboard.down("Escape").catch(error => {
    if (!tab.isClosed()) throw error;
  });
  await closed;
  await page.bringToFront();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "sentinel");
});

browserTest("preview preferences sync across tabs and survive a restart", async cleanup => {
  const profile = await mkdtemp(`${tmpdir()}/longshot-preference-`);
  cleanup.defer(() => rm(profile, { recursive: true, force: true }));

  // After a tab switch, Helium can capture the native window at a different
  // size than Playwright's emulated viewport. Use the real size throughout.
  const options = { profile, viewport: null };
  const app = await launch(cleanup, options);
  await app.open("short");
  await app.trigger();
  const first = await app.preview();

  // A preview URL can only receive its PNG once. Open a second live capture.
  await app.page.bringToFront();
  const opened = app.context.waitForEvent("page", { timeout: 10000 });
  await app.trigger();
  const second = await opened;
  await second.locator("#shot").waitFor({ state: "visible", timeout: 6000 });
  assert.notEqual(second.url(), first.url());

  await second.locator("#close").check();
  await first.waitForFunction(() => document.getElementById("close").checked, null, { timeout: 3000 });
  await first.bringToFront();
  await first.locator("#shot").click();
  await second.locator("main:not(.fit)").waitFor({ timeout: 3000 });
  await app.context.close();

  const reopened = await launch(cleanup, options);
  await reopened.open("short");
  await reopened.trigger();
  const tab = await reopened.preview();

  assert.equal(await tab.locator("#close").isChecked(), true);
  assert.equal(await tab.locator("main.fit").count(), 0);
  assert.deepEqual(await tab.evaluate(() => ({ ...localStorage })), { closeAfterAction: "true", fitPage: "false" });

  await reopened.context.close();
});

browserTest("dragging offers one PNG, preserves the preview and leaves click-to-fit working", async cleanup => {
  const { context, open, trigger, preview } = await launch(cleanup, { viewport: null });
  await open("short");
  await trigger();
  const tab = await preview();

  await tab.evaluate(() => {
    document.addEventListener("dragstart", event => {
      window.suggestion = event.dataTransfer.getData("DownloadURL");
      window.count = event.dataTransfer.files.length;
    });
    document.addEventListener("dragover", event => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    });
    document.addEventListener("drop", async event => {
      event.preventDefault();
      const [file] = event.dataTransfer.files;
      const image = await createImageBitmap(file);
      window.received = [file.type, image.width, image.height];
      image.close();
    });
  });

  // Send native mouse events. Playwright's drag interception serializes only string items.
  const session = await context.newCDPSession(tab);
  const shot = tab.locator("#shot");
  const box = await shot.boundingBox();
  const start = box.x + 120;
  const dispatch = (type, x, button, buttons) =>
    session.send("Input.dispatchMouseEvent", { type, x, y: box.y + 100, button, buttons, clickCount: 1 });

  await dispatch("mouseMoved", start, "none", 0);
  await dispatch("mousePressed", start, "left", 1);

  for (const x of [start - 20, start - 60, 200, 150, 100]) {
    await dispatch("mouseMoved", x, "left", 1);
  }

  await dispatch("mouseReleased", 100, "left", 0);
  await tab.waitForFunction(() => window.received, null, { timeout: 4000 });

  assert.equal(await tab.evaluate(() => window.count), 1);
  assert.match(await tab.evaluate(() => window.suggestion), /^image\/png:Longshot-.*\.png:blob:chrome-extension:\/\//);
  const dimensions = await shot.evaluate(img => [img.naturalWidth, img.naturalHeight]);
  assert.deepEqual(await tab.evaluate(() => window.received), ["image/png", ...dimensions]);
  assert.equal(await tab.locator("main.fit").count(), 1);

  await shot.click();
  assert.equal(await tab.locator("main.fit").count(), 0);
  assert.equal(await tab.evaluate(() => localStorage.getItem("fitPage")), "false");
});

browserTest("uses real card heights for content-visibility auto and restores their styles", async cleanup => {
  const { page, open, trigger, preview } = await launch(cleanup);
  await open("short");
  await page.evaluate(() => {
    document.body.style.height = "auto";

    for (let i = 0; i < 30; i++) {
      const row = document.createElement("article");
      row.style.cssText = "content-visibility: auto; contain-intrinsic-size: auto 60px";
      row.innerHTML = '<div style="height: 100px"></div>';
      document.body.append(row);
    }
  });

  await trigger();
  const tab = await preview();

  assert.equal(await tab.locator("#shot").evaluate(img => img.naturalHeight), 3000);
  assert.equal(await page.locator("article").count(), 30);
  assert.ok(await page.locator("article").evaluateAll(rows =>
    rows.every(row => row.style.contentVisibility === "auto" && !row.style.getPropertyPriority("content-visibility"))
  ));
  assert.equal(await page.evaluate(() => scrollY), 0);
});
