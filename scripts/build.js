import { execFileSync } from "node:child_process";
import { copyFile, mkdir, rm } from "node:fs/promises";
import manifest from "../src/manifest.json" with { type: "json" };
import pkg from "../package.json" with { type: "json" };

if (manifest.version !== pkg.version) {
  throw new Error("The manifest and package versions must match.");
}

await rm("dist", { recursive: true, force: true });
execFileSync("tsc", ["--pretty", "false"], { stdio: "inherit" });
await mkdir("dist/icons", { recursive: true });

for (const file of ["manifest.json", "preview.html", "preview.css", "notice.html", "notice.css", ...Object.values(manifest.icons)]) {
  await copyFile(`src/${file}`, `dist/${file}`);
}

await copyFile("LICENSE", "dist/LICENSE");
