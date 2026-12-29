import { test, expect } from "bun:test";
import { commentLines } from "../scripts/lint.js";

test("comment markers inside strings, templates and regular expressions are data", () => {
  const code = 'const host: string = "https://example.test/*"; const pattern = /[/*]/; const text = `// ok`;';

  expect(commentLines("src/page.ts", code)).toEqual([]);
  expect(commentLines("page.css", 'a { content: "/* literal */"; }')).toEqual([]);
  expect(commentLines("workflow.yml", 'title: "# heading"')).toEqual([]);
});

test("lint reports standalone, inline and embedded comments at their starting lines", () => {
  expect(commentLines("page.ts", "const n = 1; // why\n/* multi\nline */")).toEqual([1, 2]);
  expect(commentLines("page.js", "const n = `${1 /* why */}`")).toEqual([1]);
  expect(commentLines("page.html", "<!-- a -->\n<style>/* b */</style>\n<script>// c\n</script>")).toEqual([1, 2, 3]);
  expect(commentLines("page.html", '<div style="color:red;\n/* a */" onclick="go(); // b"></div>')).toEqual([2, 2]);
  expect(commentLines("manifest.json", '{ "name": "Longshot" /* a */ }')).toEqual([1]);
  expect(commentLines("icon.svg", "<svg><!-- a --></svg>")).toEqual([1]);
  expect(commentLines("workflow.yml", "name: release # note")).toEqual([1]);
});
