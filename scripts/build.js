import { $ } from "bun";
import { rm } from "node:fs/promises";
import manifest from "../src/manifest.json";
import pkg from "../package.json";

if (manifest.version !== pkg.version) {
  throw new Error("The manifest and package versions must match.");
}

const check = await $`bun check --no-pretty`.nothrow();
if (check.exitCode) process.exit(check.exitCode);

await rm("dist", { recursive: true, force: true });

const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser" });
const modules = [...new Bun.Glob("*.ts").scanSync("src")];
const assets = ["manifest.json", "preview.html", "preview.css", "notice.html", "notice.css", ...Object.values(manifest.icons)];

async function compile(file) {
  const source = await Bun.file(`src/${file}`).text();
  const js = await transpiler.transform(source);
  await Bun.write(`dist/${file.replace(/\.ts$/, ".js")}`, js);
}

// File cloning on macOS triggers change events on the watched source files.
async function copy(file) {
  const contents = await Bun.file(`src/${file}`).bytes();
  await Bun.write(`dist/${file}`, contents);
}

await Promise.all([
  ...modules.map(compile),
  ...assets.map(copy),
  Bun.write("dist/LICENSE", Bun.file("LICENSE")),
]);
