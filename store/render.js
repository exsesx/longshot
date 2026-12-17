import { chromium } from "playwright-core";
import { savePNG } from "./screenshot.js";

const outputs = [
  ["capture", "screenshot", 1280, 800],
  ["copy", "copy", 1280, 800],
  ["tile", "tile", 440, 280],
  ["marquee", "marquee", 1400, 560],
];

const browser = await chromium.launch({
  executablePath: Bun.env.CHROMIUM_PATH ?? chromium.executablePath(),
  args: ["--force-color-profile=srgb", "--allow-file-access-from-files"],
});

try {
  const page = await browser.newPage({ deviceScaleFactor: 3 });
  const url = new URL("./index.html", import.meta.url);

  for (const [id, name, width, height] of outputs) {
    await page.setViewportSize({ width, height });
    url.hash = id;
    await page.goto(url.href);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map(image => image.decode()));
    });

    await savePNG(page, name, width, height);
  }
} finally {
  await browser.close();
}
