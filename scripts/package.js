import { $ } from "bun";

const { version, icons } = await Bun.file("dist/manifest.json").json();

if (Bun.env.RELEASE_TAG && Bun.env.RELEASE_TAG !== `v${version}`) {
  throw new Error("Release tag must match the manifest version.");
}

const modules = [...new Bun.Glob("*.ts").scanSync("src")];
const files = [
  "manifest.json", "preview.html", "preview.css", "notice.html", "notice.css", "LICENSE",
  "geist.woff2", "geist-OFL.txt", ...Object.values(icons), ...modules.map(file => file.replace(/\.ts$/, ".js")),
];
const name = `longshot-${version}.zip`;
const archive = `release/${name}`;
const zip = await $`zip -X -MM -q - ${files.sort()}`.cwd("dist").arrayBuffer();
const hash = Bun.CryptoHasher.hash("sha256", zip, "hex");

await Bun.write(archive, zip);
await Bun.write(`${archive}.sha256`, `${hash}  ${name}\n`);
console.log(`Packaged ${archive}`);
