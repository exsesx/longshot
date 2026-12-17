import type { Crop } from "./page.js";

// Extend a quiet row beside the scrolling content. Leave the full-width
// footer below the panel to the last screenshot.
function sidebar(first: ImageBitmap, x: number, width: number, top: number, bottom: number) {
  const strip = new OffscreenCanvas(width, bottom);
  const context = strip.getContext("2d", { willReadFrequently: true })!;
  context.drawImage(first, -x, 0);

  const { data } = context.getImageData(0, 0, width, bottom);
  const stride = width * 4;
  let background = top;
  let longest = 0;
  let run = 0;

  // Helium can vary a color channel slightly on canvas readback. Prefer
  // the longest flat stretch so a thin separator won't become the fill.
  for (let row = top + 1; row < bottom; row++) {
    const start = row * stride;
    let i = start;

    while (i < start + stride && Math.abs(data[i]! - data[i - stride]!) <= 2) i++;

    run = i === start + stride ? run + 1 : 0;

    if (run > longest) {
      background = row;
      longest = run;
    }
  }

  return (tile: OffscreenCanvasRenderingContext2D, offset: number) => {
    tile.drawImage(strip, 0, background, width, 1, x, 0, width, bottom);

    if (offset < bottom) tile.drawImage(strip, x, -offset);
  };
}

export function panelFrame(first: ImageBitmap, crop: Crop, dpr: number) {
  const { width, height } = first;
  const left = Math.max(0, Math.round(crop.x * dpr));
  const right = Math.min(width, Math.round((crop.x + crop.width) * dpr));
  const top = Math.max(0, Math.round(crop.y * dpr));
  const bottom = Math.min(height, Math.round((crop.y + crop.height) * dpr));
  const sides: ReturnType<typeof sidebar>[] = [];

  if (left > 0) sides.push(sidebar(first, 0, left, top, bottom));
  if (right < width) sides.push(sidebar(first, right, width - right, top, bottom));

  const tile = sides.length ? new OffscreenCanvas(width, height).getContext("2d") : null;
  if (sides.length && !tile) throw new Error("Cannot compose the panel.");
  if (tile) tile.imageSmoothingEnabled = false;

  return {
    top,
    bottom,
    compose(bitmap: ImageBitmap, offset: number) {
      if (!tile || offset === 0) return bitmap;

      tile.drawImage(bitmap, 0, 0);

      for (const draw of sides) draw(tile, offset);

      return tile.canvas;
    },
  };
}
