// Run from the Longshot root after npm run build.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const extension = resolve("dist");
const url = "https://aerial.test/";
mkdirSync("release/artwork", { recursive: true });

async function screenshot(tab, name) {
  const input = await tab.screenshot();
  const file = "release/store-" + name + "-1280x800.png";
  execFileSync("magick", ["png:-", "-resize", "1280x800", "-strip", "PNG24:" + file], { input });
}

const context = await chromium.launchPersistentContext("", {
  executablePath: process.env.CHROMIUM_PATH ?? chromium.executablePath(),
  headless: true,
  viewport: { width: 1000, height: 700 },
  deviceScaleFactor: 2,
  args: [
    "--enable-unsafe-extension-debugging",
    "--use-mock-clipboard",
    "--force-device-scale-factor=2",
    "--force-color-profile=srgb",
    "--disable-extensions-except=" + extension,
    "--load-extension=" + extension,
    "--host-resolver-rules=MAP * ~NOTFOUND",
  ],
});

try {
  const page = context.pages()[0];
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).hostname;
  const browser = await context.browser().newBrowserCDPSession();

  await context.route(/^https?:/, route => {
    if (route.request().url() !== url) return route.abort();

    return route.fulfill({
      contentType: "text/html",
      body: readFileSync("store/atlas.html"),
    });
  });
  await page.goto(url);
  await page.evaluate(() => document.fonts.ready);
  await context.setOffline(true);

  const expected = await page.evaluate(() => [innerWidth, document.scrollingElement.scrollHeight].map(n => n * devicePixelRatio));
  const { targetInfos } = await browser.send("Target.getTargets", {
    filter: [{ type: "tab" }, { exclude: true }],
  });
  const { targetId } = targetInfos.find(tab => tab.url === url);
  async function capture() {
    const opened = context.waitForEvent("page", { timeout: 25000 });
    await browser.send("Extensions.triggerAction", { id, targetId });

    const tab = await opened;
    await tab.locator("#shot").waitFor();
    await tab.setViewportSize({ width: 1280, height: 800 });

    return tab;
  }

  const tab = await capture();
  assert.deepEqual(await tab.locator("#shot").evaluate(img => [img.naturalWidth, img.naturalHeight]), expected);
  console.log("Captured", expected, "on", context.browser().version());
  assert.equal(await tab.locator("header img").evaluate(img => getComputedStyle(img).objectViewBox), "inset(12.5%)");

  const downloaded = tab.waitForEvent("download");
  await tab.keyboard.press("s");
  await (await downloaded).saveAs("release/artwork/page.png");
  await tab.locator('#save[data-state="idle"]').waitFor({ timeout: 7000 });

  await tab.locator("main.fit").waitFor();
  await screenshot(tab, "full-page");

  await tab.keyboard.press("f");
  await tab.locator('main:not(.fit)').waitFor();
  await screenshot(tab, "preview");

  await tab.keyboard.press("y");
  await tab.locator('#copy[data-state="success"]').waitFor({ timeout: 7000 });
  await tab.waitForTimeout(300);
  const controls = await tab.locator("fieldset").boundingBox();
  const details = await tab.locator(".details").boundingBox();
  const left = Math.floor(controls.x) - 25;
  const top = Math.floor(details.y) - 25;
  await tab.screenshot({
    path: "release/artwork/copied.png",
    clip: {
      x: left, y: top,
      width: Math.ceil(controls.width + 50),
      height: Math.ceil(controls.y + controls.height - top + 21),
    },
  });

  // Reuse the two landscapes as independently scrolling pages in a split reader.
  await page.bringToFront();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => {
    const morning = document.querySelector("#sky");
    const evening = document.querySelector("#last");
    const text = document.querySelectorAll("section p");
    const body = document.body;
    body.replaceChildren();
    body.style.cssText = "width:100%;display:flex;gap:2px;background:#a7a7a7";

    for (const [index, landscape] of [morning, evening].entries()) {
      const pane = document.createElement("article");
      pane.style.cssText = "flex:1;min-width:0;height:100vh;overflow:auto;background:#eeeee9";
      const heading = document.createElement("h2");
      heading.style.cssText = "font-size:74px;padding:48px 40px";
      heading.textContent = index ? "Last light" : "Blue hour";

      // Anchor both crops at the sun's position in atlas.html.
      landscape.style.cssText = "aspect-ratio:2/1;object-fit:cover;object-position:71% 25.6%";

      const caption = document.createElement("p");
      caption.style.cssText = "padding:42px;font-size:32px;line-height:1.32";
      caption.textContent = text[index ? text.length - 1 : 0].textContent;
      const detail = document.createElement("canvas");
      detail.width = 1200;
      detail.height = 840;
      detail.getContext("2d").drawImage(landscape, 100, 110, 1100, 770, 0, 0, 1200, 840);
      pane.append(heading, landscape, caption, detail);
      body.append(pane);
    }
  });

  const split = await capture();
  await split.locator("#panels").waitFor({ timeout: 5000 });
  await screenshot(split, "panels");
  console.log("Captured the panel chooser.");
} finally {
  await context.close();
}
