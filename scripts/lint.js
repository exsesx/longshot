import { $ } from "bun";
import { extname } from "node:path";
import { parser as css } from "@lezer/css";
import { configureNesting, parser as html } from "@lezer/html";
import { parser as js } from "@lezer/javascript";
import { parser as yaml } from "@lezer/yaml";

const ts = js.configure({ dialect: "ts" });
const jsx = js.configure({ dialect: "jsx" });
const tsx = js.configure({ dialect: "ts jsx" });
const styles = css.configure({ top: "Styles" });
const markup = html.configure({
  wrap: configureNesting([
    { tag: "script", parser: js },
    { tag: "style", parser: css },
  ]),
});

const parsers = new Map([
  ...["js", "cjs", "mjs", "json", "jsonc"].map(ext => [ext, js]),
  ...["ts", "cts", "mts"].map(ext => [ext, ts]),
  ["jsx", jsx], ["tsx", tsx], ["css", css],
  ["html", markup], ["svg", markup], ["yml", yaml], ["yaml", yaml],
]);

export function commentLines(path, source) {
  const parser = parsers.get(extname(path).slice(1).toLowerCase());
  const lines = [];

  function report(offset) {
    lines.push(source.slice(0, offset).split("\n").length);
  }

  parser?.parse(source).iterate({
    enter(node) {
      if (node.name.endsWith("Comment")) report(node.from);
      if (parser !== markup || node.name !== "Attribute") return;

      const { firstChild: name, lastChild: value } = node.node;
      if (!name || !value || name.from === value.from) return;

      const key = source.slice(name.from, name.to).toLowerCase();
      if (key !== "style" && !key.startsWith("on")) return;

      const quote = value.name === "AttributeValue" ? 1 : 0;
      const start = value.from + quote;
      const embedded = key === "style" ? styles : js;
      embedded.parse(source.slice(start, value.to - quote)).iterate({
        enter(child) {
          if (child.name.endsWith("Comment")) report(start + child.from);
        },
      });
    },
  });

  return lines;
}

if (import.meta.main) {
  const [tracked, added] = await Promise.all([
    $`git ls-files --cached -z`.text(),
    $`git ls-files --others --exclude-standard -z -- ':(glob)*' .github scripts src store tests`.text(),
  ]);

  for (const path of (tracked + added).split("\0")) {
    if (!parsers.has(extname(path).slice(1).toLowerCase())) continue;

    const file = Bun.file(path);
    if (!await file.exists()) continue;

    for (const line of commentLines(path, await file.text())) {
      console.error(`${path}:${line}: Remove the comment or record the decision in Beads.`);
      process.exitCode = 1;
    }
  }
}
