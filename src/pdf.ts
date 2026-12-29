import type { Shot } from "./background.js";
import { sections, type Crop } from "./png.js";

async function compress(frame: VideoFrame, rect: Crop) {
  const pixels = new Uint8Array(rect.width * rect.height * 4);
  await frame.copyTo(pixels, { format: "RGBA", rect });

  let end = 0;

  for (let i = 0; i < pixels.length; i += 4) {
    pixels[end++] = pixels[i]!;
    pixels[end++] = pixels[i + 1]!;
    pixels[end++] = pixels[i + 2]!;
  }

  const rgb = new Blob([pixels.subarray(0, end)]);

  return new Response(rgb.stream().pipeThrough(new CompressionStream("deflate"))).blob();
}

export async function originalPDF(shot: Shot, crop: Crop) {
  const { x, y, width, height } = crop;

  if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 ||
      width < 1 || height < 1 || x + width > shot.width || y + height > shot.height) {
    throw new RangeError("Invalid PDF crop");
  }

  const scale = Math.min(72 / 96, 14400 / Math.max(width, height));
  const points = (pixels: number) => Number((pixels * scale).toFixed(5));
  const pageWidth = Math.max(3, points(width));
  const pageHeight = Math.max(3, points(height));
  const parts: Blob[] = [];
  const offsets: number[] = [];
  const images: string[] = [];
  const commands: string[] = [];
  let size = 0;

  function append(...data: BlobPart[]) {
    const part = new Blob(data);
    parts.push(part);
    size += part.size;
  }

  function object(id: number, dictionary: string, stream?: Blob) {
    offsets[id] = size;
    append(`${id} 0 obj\n<< ${dictionary}`);

    if (stream) append(` /Length ${stream.size} >>\nstream\n`, stream, "\nendstream");
    else append(" >>");

    append("\nendobj\n");
  }

  append("%PDF-1.4\n%âãÏÓ\n");
  object(1, "/Type /Catalog /Pages 2 0 R /OpenAction [3 0 R /FitH " + pageHeight + "]");
  object(2, "/Type /Pages /Kids [3 0 R] /Count 1");

  const rows = Math.max(1, Math.floor(2_000_000 / width));

  for (const { tile, start, end } of sections(shot, crop)) {
    const decoder = new ImageDecoder({ data: tile.png.stream(), type: "image/png" });
    let frame: VideoFrame | undefined;

    try {
      frame = (await decoder.decode()).image;

      for (let top = start; top < end; top += rows) {
        const count = Math.min(rows, end - top);
        const data = await compress(frame, { x, y: top - tile.y, width, height: count });
        const id = 5 + images.length;
        object(id, `/Type /XObject /Subtype /Image /Width ${width} /Height ${count} ` +
          "/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode", data);

        const bottom = points(y + height - top - count);
        const extent = (points(y + height - top) - bottom).toFixed(5);
        images.push(`/I${id} ${id} 0 R`);
        commands.push(`q ${points(width)} 0 0 ${extent} 0 ${bottom} cm /I${id} Do Q\n`);
      }
    } finally {
      frame?.close();
      decoder.close();
    }
  }

  object(3, `/Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] ` +
    `/Resources << /XObject << ${images.join(" ")} >> >> /Contents 4 0 R`);
  object(4, "", new Blob(commands));

  const xref = size;
  append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);

  for (const offset of offsets.slice(1)) {
    append(`${String(offset).padStart(10, "0")} 00000 n \n`);
  }

  append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  return new Blob(parts, { type: "application/pdf" });
}
