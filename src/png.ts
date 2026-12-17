import type { Shot, Tile } from "./background.js";

// PNG chunks store a big-endian length and a CRC of the type and payload.
// https://www.w3.org/TR/png-3/#5DataRep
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

async function scanlines(tile: Tile, width: number, count: number) {
  const decoder = new ImageDecoder({ data: tile.png.stream(), type: "image/png" });
  let frame: VideoFrame | undefined;

  try {
    frame = (await decoder.decode()).image;
    const stride = width * 4 + 1;
    const pixels = new Uint8Array(count * stride);
    await frame.copyTo(pixels, {
      format: "RGBA",
      rect: { x: 0, y: tile.start - tile.y, width, height: count },
    });

    // WebCodecs needs aligned rows. Work backwards to make room for
    // PNG's leading filter byte without copying over unread pixels.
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

// Only oversized captures need this path. Encode the non-overlapping
// rows of each tile into one deflate stream without a full-page canvas.
export async function originalPNG({ width, height, tiles, png }: Shot) {
  if (!tiles.length) return png;

  const header = new Uint8Array(13);
  const size = new DataView(header.buffer);
  size.setUint32(0, width);
  size.setUint32(4, height);
  header.set([8, 6], 8); // 8-bit RGBA

  const parts: BlobPart[] = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
  ];

  let index = 0;
  const rows = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const tile = tiles[index++];

      if (!tile) {
        controller.close();

        return;
      }

      const count = (tiles[index]?.start ?? height) - tile.start;
      controller.enqueue(await scanlines(tile, width, count));
    },
  });

  for await (const data of rows.pipeThrough(new CompressionStream("deflate"))) {
    parts.push(chunk("IDAT", data));
  }

  parts.push(chunk("IEND"));

  return new Blob(parts, { type: "image/png" });
}
