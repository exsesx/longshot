// Run after a build with node tests/layout-shift.js before (or after).
// Serve only packaged preview assets on loopback so CDP can throttle them.
// Simulate the worker and native I/O, including a delayed clipboard response.
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const label = process.argv[2];
if (!/^[\w-]+$/.test(label ?? "")) throw new Error("Provide a run label");

const root = `out/layout-shift/${label}`;
await mkdir(root, { recursive: true });

const server = createServer(async (req, res) => {
  const name = req.url.split("?")[0];
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" };

  if (!/^\/((preview|notice)\.(html|css|js)|png\.js|icons\/\d+\.png)$/.test(name)) {
    res.writeHead(404).end();

    return;
  }

  res.setHeader("Content-Type", types[extname(name)]);
  res.setHeader("Cache-Control", "no-store");
  res.end(await readFile("dist" + name));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

function observe({ variant, sample }) {
  window.shifts = [];
  window.phase = "load";

  function selector(node) {
    const path = [];

    for (let element = node; element && path.length < 3; element = element.parentElement) {
      if (!element.tagName) continue;

      const id = element.id ? "#" + element.id : "";
      const classes = [...element.classList].slice(0, 3).map(name => "." + name).join("");
      path.unshift(element.tagName.toLowerCase() + id + classes);
    }

    return path.join(" > ");
  }

  function flash({ x, y, width, height }) {
    if (!width || !height) return;

    const box = document.createElement("div");
    box.style.cssText = `position:fixed;pointer-events:none;z-index:9999;outline:3px solid red;left:${x}px;top:${y}px;width:${width}px;height:${height}px`;
    document.body.append(box);
    box.animate([{ opacity: 1 }, { opacity: 0 }], 1000).finished.then(() => box.remove());
  }

  new PerformanceObserver(list => {
    for (const e of list.getEntries()) {
      window.shifts.push({
        phase: window.phase,
        t: Math.round(e.startTime),
        value: e.value,
        afterInput: e.hadRecentInput,
        sources: e.sources.map(s => ({
          node: selector(s.node),
          interactive: !!s.node?.closest?.("a, button, input, label, [role=button]"),
          from: s.previousRect.toJSON(),
          to: s.currentRect.toJSON(),
        })),
      });

      for (const source of e.sources) flash(source.currentRect);
    }
  }).observe({ type: "layout-shift", buffered: true });

  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const png = new Blob([Uint8Array.fromBase64(sample)], { type: "image/png" });
  window.chrome.runtime = {
    async sendMessage(message) {
      await pause(850);

      if (message !== "preview") return message.choice.access ? "denied" : false;
      if (variant === "expired") return;

      if (variant === "panels" || variant === "artifact") {
        const choices = [0, 320].map(x => ({ target: { box: { x, y: 0, width: 320, height: 450 } } }));
        if (variant === "artifact") choices[1].access = "www.claudeusercontent.com";
        const visible = { reason: "Capture a panel in full or keep this view.", choices };

        return { png, width: 640, height: 1823, tiles: [], visible };
      }

      if (variant === "large") {
        const bitmap = await createImageBitmap(png);
        const canvas = new OffscreenCanvas(1280, 3646);
        canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        const original = await canvas.convertToBlob();

        return { png, width: canvas.width, height: canvas.height, tiles: [{ png: original, y: 0, start: 0 }] };
      }

      return { png, width: 640, height: 1823, tiles: [] };
    },
  };
  window.chrome.tabs = { create: () => pause(150) };
  navigator.canShare = () => variant === "large" || variant === "artifact";
  navigator.share = () => pause(250);
  HTMLAnchorElement.prototype.click = () => {};
  let copies = 0;
  navigator.clipboard.write = async () => {
    await pause(650);

    if (copies++ === 1) throw new DOMException("Denied", "NotAllowedError");
  };
}

async function record(browser, width, variant, sample) {
  const mobile = width === 390;
  const viewport = { width, height: mobile ? 844 : 900 };
  const id = `${variant}-${width}`;
  const context = await browser.newContext({
    viewport, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 1,
    recordVideo: { dir: root, size: viewport },
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false, latency: 562.5, downloadThroughput: 180000, uploadThroughput: 84375,
  });
  if (mobile) await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

  await page.addInitScript(observe, { variant, sample });
  await page.goto(`http://127.0.0.1:${server.address().port}/preview.html?${variant}`);
  const settle = async () => {
    await page.waitForLoadState("networkidle");
    await delay(3000);
  };
  await settle();

  if (variant !== "expired") {
    await page.locator("#shot").waitFor({ state: "visible", timeout: 5000 });
    await page.evaluate(() => { window.phase = "flow"; });

    if (variant === "panels" || variant === "artifact") {
      await page.keyboard.press("2");
      await page.locator(".notice").waitFor({ timeout: 3000 });
      await page.keyboard.press("Escape");
    }

    for (const action of ["copy", "copy", "save", "open", "share", "fit", "shot", "close", "close"]) {
      const control = page.locator("#" + action);
      if (!await control.isVisible() || !await control.isEnabled()) continue;

      if (!mobile) await control.hover();
      if (mobile) await control.tap();
      else await control.click();

      await delay(action === "copy" ? 1300 : 550);
    }

    await page.locator("main").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await settle();
  }

  const shifts = await page.evaluate(() => window.shifts);
  const video = page.video();
  await context.close();
  await video.saveAs(`${root}/${id}.webm`);
  await video.delete();
  await writeFile(`${root}/${id}.json`, JSON.stringify(shifts, null, 2));

  return { id, shifts };
}

function cls(events) {
  let first = -Infinity;
  let previous = -Infinity;
  let score = 0;
  let max = 0;

  for (const event of events) {
    if (event.afterInput || event.phase !== "load") continue;

    if (event.t - previous >= 1000 || event.t - first > 5000) {
      first = event.t;
      score = 0;
    }

    score += event.value;
    max = Math.max(max, score);
    previous = event.t;
  }

  return max.toFixed(5);
}

function report(runs) {
  const lines = [
    "# Longshot preview · " + label, "",
    "Cold cache, Slow 4G, mobile touch at 4× CPU slowdown. The loopback harness delays the worker reply and clipboard results. Large uses a reduced preview and Share. Standard has no Share. Expired has no capture.",
    "", "| State and width | Load CLS | Load shifts | Flow shifts | Interactive | Recent input |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  const rect = r => [r.x, r.y, r.width, r.height].map(Math.round).join(", ");

  for (const { id, shifts } of runs) {
    const flow = shifts.filter(e => e.phase === "flow").length;
    const interactive = shifts.filter(e => e.sources.some(s => s.interactive)).length;
    const recent = shifts.filter(e => e.afterInput).length;
    lines.push(`| [${id}](${id}.webm) | ${cls(shifts)} | ${shifts.length - flow} | ${flow} | ${interactive} | ${recent} |`);
  }

  for (const { id, shifts } of runs) {
    lines.push("", "## " + id, "");

    for (const { phase, t, value, afterInput, sources } of shifts) {
      lines.push(`- ${phase} · ${t} ms · ${value.toFixed(5)}${afterInput ? " · recent input" : ""}`);

      for (const source of sources) {
        lines.push(`  - \`${source.node}\` (${rect(source.from)}) → (${rect(source.to)})`);
      }
    }

    if (!shifts.length) lines.push("No shifts recorded.");
  }

  return lines.join("\n") + "\n";
}

const browser = await chromium.launch({ channel: "chromium" });
try {
  const sample = await browser.newPage({ viewport: { width: 640, height: 450 } });
  await sample.goto(new URL("./fixture.html", import.meta.url).href);
  const png = (await sample.screenshot({ fullPage: true, animations: "disabled" })).toString("base64");
  await sample.close();

  const runs = [];

  for (const variant of ["standard", "large", "panels", "artifact", "expired"]) {
    runs.push(...await Promise.all([390, 1440].map(width => record(browser, width, variant, png))));
  }

  await writeFile(`${root}/report.md`, report(runs));
  console.log(report(runs).split("\n").slice(4, 6 + runs.length).join("\n"));
} finally {
  await browser.close();
  server.close();
}
