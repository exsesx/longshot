import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import manifest from "../dist/manifest.json" with { type: "json" };

const { version } = manifest;

if (process.env.RELEASE_TAG && process.env.RELEASE_TAG !== `v${version}`) {
  throw new Error("Release tag must match the manifest version.");
}

const files = [
  "manifest.json", "background.js", "page.js", "panel.js", "preview.html", "preview.css",
  "preview.js", "notice.html", "notice.css", "notice.js", "png.js", "LICENSE", ...Object.values(manifest.icons),
];
const name = `longshot-${version}.zip`;
const archive = resolve("release", name);

await mkdir("release", { recursive: true });
await rm(archive, { force: true });
execFileSync("zip", ["-X", "-q", archive, ...files.sort()], { cwd: "dist" });

const hash = createHash("sha256").update(await readFile(archive)).digest("hex");
await writeFile(`${archive}.sha256`, `${hash}  ${name}\n`);
console.log(`Packaged release/${name}`);
