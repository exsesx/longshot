import { $ } from "bun";

const { version, icons } = await Bun.file("dist/manifest.json").json();

if (Bun.env.RELEASE_TAG && Bun.env.RELEASE_TAG !== `v${version}`) {
  throw new Error("Release tag must match the manifest version.");
}

const files = [
  "manifest.json", "background.js", "page.js", "panel.js", "preview.html", "preview.css",
  "preview.js", "notice.html", "notice.css", "notice.js", "png.js", "LICENSE", ...Object.values(icons),
];
const name = `longshot-${version}.zip`;
const archive = `release/${name}`;
const zip = await $`zip -X -q - ${files.sort()}`.cwd("dist").arrayBuffer();
const hash = Bun.CryptoHasher.hash("sha256", zip, "hex");

await Bun.write(archive, zip);
await Bun.write(`${archive}.sha256`, `${hash}  ${name}\n`);
console.log(`Packaged ${archive}`);
