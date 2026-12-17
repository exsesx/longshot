import { $ } from "bun";
import { watch } from "node:fs/promises";

const changes = watch("src", { recursive: true });

async function rebuild() {
  await $`bun scripts/build.js`.nothrow();
}

await rebuild();

for await (const change of changes) {
  console.log(`Rebuilding after ${change.filename} changed`);
  await rebuild();
}
