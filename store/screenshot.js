import { $ } from "bun";

export async function savePNG(page, name, width = 1280, height = 800) {
  const size = `${width}x${height}`;
  const file = `release/store-${name}-${size}.png`;
  const input = await page.screenshot();

  await $`magick png:- -resize ${size} -depth 8 -strip PNG24:${file} < ${input}`;
  console.log(file);
}
