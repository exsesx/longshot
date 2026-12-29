import type { Shot, Tile } from "./background.js";

export type Crop = { x: number; y: number; width: number; height: number };

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;

  for (let bit = 0; bit < 8; bit++) {
    crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }

  return crc;
});

function chunk(type: string, data = new Uint8Array()) {
  const bytes = new Uint8Array(12 + data.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  bytes.set(new TextEncoder().encode(type), 4);
  bytes.set(data, 8);

  let crc = 0xffffffff;

  for (const byte of bytes.subarray(4, -4)) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  }

  view.setUint32(bytes.length - 4, ~crc);

  return bytes;
}

const maxSide = 32_767;
const maxPixels = 64_000_000;

function previewScale(width: number, height: number) {
  return Math.min(
    1,
    maxSide / Math.max(width, height),
    Math.sqrt(maxPixels / (width * height)),
  );
}

export function* sections(shot: Shot, crop: Crop) {
  const tiles = shot.tiles.length ? shot.tiles : [{ png: shot.png, start: 0, y: 0 }];

  for (const [index, tile] of tiles.entries()) {
    const start = Math.max(tile.start, crop.y);
    const end = Math.min(tiles[index + 1]?.start ?? shot.height, crop.y + crop.height);

    if (start < end) yield { tile, start, end };
  }
}

async function scanlines(tile: Tile, x: number, y: number, width: number, count: number) {
  const decoder = new ImageDecoder({ data: tile.png.stream(), type: "image/png" });
  let frame: VideoFrame | undefined;

  try {
    frame = (await decoder.decode()).image;
    const stride = width * 4 + 1;
    const pixels = new Uint8Array(count * stride);
    await frame.copyTo(pixels, {
      format: "RGBA",
      rect: { x, y: y - tile.y, width, height: count },
    });

    for (let row = count - 1; row >= 0; row--) {
      const source = row * width * 4;
      pixels.copyWithin(row * stride + 1, source, source + width * 4);
      pixels[row * stride] = 0;
    }

    return pixels;
  } finally {
    frame?.close();
    decoder.close();
  }
}

export async function originalPNG(shot: Shot, crop?: Crop) {
  if (!shot.tiles.length && !crop) return shot.png;

  const region = crop ?? { x: 0, y: 0, width: shot.width, height: shot.height };
  const header = new Uint8Array(13);
  const size = new DataView(header.buffer);
  size.setUint32(0, region.width);
  size.setUint32(4, region.height);
  header.set([8, 6], 8);

  const parts: BlobPart[] = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
  ];

  const source = sections(shot, region);
  const rows = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const next = source.next();

      if (next.done) {
        controller.close();

        return;
      }

      const { tile, start, end } = next.value;
      controller.enqueue(await scanlines(tile, region.x, start, region.width, end - start));
    },
  });

  for await (const data of rows.pipeThrough(new CompressionStream("deflate"))) {
    parts.push(chunk("IDAT", data));
  }

  parts.push(chunk("IEND"));

  return new Blob(parts, { type: "image/png" });
}

export async function previewPNG(shot: Shot, region: Crop) {
  const scale = previewScale(region.width, region.height);
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.floor(region.width * scale)),
    Math.max(1, Math.floor(region.height * scale)),
  );
  const context = canvas.getContext("2d", { alpha: false });

  if (!context || context.isContextLost()) {
    throw new Error("Longshot couldn’t crop the image.");
  }

  const ratio = canvas.height / region.height;

  try {
    for (const { tile, start, end } of sections(shot, region)) {
      const firstRow = Math.round((start - region.y) * ratio);
      const lastRow = Math.round((end - region.y) * ratio);
      if (firstRow === lastRow) continue;

      const bitmap = await createImageBitmap(tile.png, region.x, start - tile.y, region.width, end - start);

      try {
        context.drawImage(bitmap, 0, firstRow, canvas.width, lastRow - firstRow);
      } finally {
        bitmap.close();
      }
    }

    return await canvas.convertToBlob({ type: "image/png" });
  } finally {
    canvas.width = 0;
  }
}
