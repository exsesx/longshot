import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const outputs = [
  ["capture", "screenshot", 1280, 800],
  ["copy", "copy", 1280, 800],
  ["tile", "tile", 440, 280],
  ["marquee", "marquee", 1400, 560],
];

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? chromium.executablePath(),
  args: ["--force-color-profile=srgb", "--allow-file-access-from-files"],
});

try {
  const page = await browser.newPage({ deviceScaleFactor: 3 });
  const url = pathToFileURL("store/index.html");

  for (const [id, name, width, height] of outputs) {
    await page.setViewportSize({ width, height });
    url.hash = id;
    await page.goto(url.href);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map(image => image.decode()));
    });

    const size = width + "x" + height;
    const dest = "release/store-" + name + "-" + size + ".png";
    const input = await page.screenshot();

    execFileSync("magick", ["png:-", "-resize", size, "-depth", "8", "-strip", "PNG24:" + dest], { input });
    console.log(dest);
  }
} finally {
  await browser.close();
}
