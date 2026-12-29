const output = "out/layout-shift/motion";

function fixtures() {
  const mode = new URLSearchParams(location.search).get("data") ?? "instant";
  const worst = mode === "worst";
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const controls = document.querySelectorAll("nav a");

  for (const link of controls) {
    if (link.search === "?data=" + mode) link.setAttribute("aria-current", "page");
  }

  async function capture() {
    await delay(400);

    if (mode === "empty") return;

    const split = mode === "panels" || mode === "artifact";
    const canvas = new OffscreenCanvas(worst ? 655 : 1440, worst ? 32767 : split ? 900 : 2400);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#11121b";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const colors = mode === "gray" ? ["#ddd", "#999", "#777"] : ["#a998ff", "#59c1e9", "#ff9475"];
    const paint = ctx.createLinearGradient(0, 0, canvas.width, 500);
    paint.addColorStop(0, colors[0]);
    paint.addColorStop(1, colors[1]);
    ctx.fillStyle = paint;
    ctx.fillRect(30, 30, canvas.width - 60, 480);
    ctx.font = "600 72px system-ui";
    ctx.fillStyle = "#11121b";
    ctx.fillText("Field notes", 75, 265);

    for (let y = 560; y < canvas.height; y += 180) {
      ctx.fillStyle = "#21222c";
      ctx.fillRect(30, y, canvas.width - 60, 164);
      ctx.fillStyle = colors[((y - 560) / 180) % 3];
      ctx.fillRect(72, y + 44, 75, 75);
      ctx.fillStyle = "#eeeeee";
      ctx.font = "500 32px system-ui";
      ctx.fillText("Entry " + (1 + (y - 560) / 180), 190, y + 74);
      ctx.fillStyle = "#909099";
      ctx.fillRect(190, y + 98, canvas.width / 2, 12);
    }

    const shot = { width: canvas.width, height: canvas.height, tiles: [] };

    if (split) {
      ctx.fillStyle = "#191925";
      ctx.fillRect(720, 0, 720, 900);
      ctx.fillStyle = "#eeeeee";
      ctx.font = "500 40px system-ui";
      ctx.fillText("Elevation", 770, 106);

      for (let i = 0; i < 16; i++) {
        ctx.fillStyle = colors[i % 3];
        const height = 130 + Math.sin(i / 3) * 90 + i * 19;
        ctx.fillRect(770 + i * 39, 680 - height, 28, height);
      }

      const choices = [0, 720].map(x => ({ target: { box: { x, y: 0, width: 720, height: 900 } } }));
      if (mode === "artifact") choices[1].access = "www.claudeusercontent.com";
      shot.visible = { reason: "Capture a panel in full or keep this view.", choices };
    } else if (mode === "embedded") {
      const access = "n-longshot-temporary-website-fixture-multiple-lines-0lu-script.googleusercontent.com";
      const target = { box: { x: 0, y: 0, width: canvas.width, height: canvas.height } };
      shot.visible = {
        reason: "This page loads content from another site. Access ends after capture.",
        choices: [{ access, target }],
      };
    } else if (mode === "blocked") {
      shot.visible = { reason: "Longshot can’t scroll the embedded page. You can still copy or save this view." };
    }

    const png = await canvas.convertToBlob();

    if (worst) {
      const tiles = Array.from({ length: 4 }, (_, i) => ({
        png, start: i * canvas.height, y: i * canvas.height,
      }));

      return { width: canvas.width, height: canvas.height * tiles.length, png, tiles };
    }

    return { ...shot, png };
  }

  const calls = new Map();

  async function simulate(id) {
    const attempt = 1 + (calls.get(id) ?? 0);
    calls.set(id, attempt);
    if (mode === "brief") await delay(175);
    else if (mode !== "instant") await delay(id === "copy" ? 1100 : 650);

    if (worst && attempt === 1) throw new DOMException("Test failure", "NotAllowedError");
    if (id === "share") throw new DOMException("Canceled", "AbortError");
  }

  window.chrome ??= {};
  window.chrome.runtime = {
    async sendMessage(message) {
      if (message === "preview") return capture();

      await delay(800);

      if (message.choice.access) return "denied";

      location.search = "?data=instant";

      return true;
    }
  };
  window.chrome.tabs = { create: () => simulate("open") };
  Object.defineProperty(navigator, "clipboard", { value: { write: () => simulate("copy") } });
  navigator.canShare = () => mode !== "gray";
  navigator.share = () => simulate("share");
  window.simulateDownload = async (id, shot) => {
    await simulate(id);

    return shot.png;
  };
  HTMLAnchorElement.prototype.click = () => {};
  window.close = () => { document.querySelector("nav").dataset.closed = "true"; };
}

const read = file => Bun.file("dist/" + file).text();
const icon = async size => "data:image/png;base64," + (await Bun.file(`dist/icons/${size}.png`).bytes()).toBase64();
const [page, css, noticeCSS, favicon, logo] = await Promise.all([
  read("preview.html"), read("preview.css"), read("notice.css"),
  icon(32), icon(128),
]);

const bundle = await Bun.build({
  entrypoints: ["dist/preview.js"],
  target: "browser",
  format: "esm",
  minify: false,
  plugins: [{
    name: "simulate-downloads",
    setup(build) {
      build.onResolve({ filter: /^\.\/(png|pdf)\.js$/ }, () => ({ path: "downloads", namespace: "lab" }));
      build.onLoad({ filter: /.*/, namespace: "lab" }, () => ({
        loader: "js",
        contents: `
          export { previewPNG } from ${JSON.stringify(Bun.resolveSync("./dist/png.js", process.cwd()))};
          export const originalPNG = shot => window.simulateDownload("save", shot);
          export const originalPDF = shot => window.simulateDownload("pdf", shot);
        `,
      }));
    },
  }],
});
if (!bundle.success) throw new AggregateError(bundle.logs, "Bundling preview.js failed");

const [entry] = bundle.outputs;
const script = await entry.text();
const toggle = `
  <nav aria-label="Test data">
    <a href="?data=instant">Instant</a><a href="?data=brief">175 ms</a><a href="?data=demo">Slow</a>
    <a href="?data=worst">Large &amp; errors</a><a href="?data=embedded">Apps Script</a>
    <a href="?data=panels">Panels</a><a href="?data=artifact">Artifact</a><a href="?data=blocked">Blocked</a>
    <a href="?data=gray">Grayscale</a><a href="?data=empty">Expired</a>
  </nav>
  <style>
    nav { position:fixed; z-index:5; bottom:10px; left:50%; transform:translateX(-50%); display:flex; flex-wrap:wrap; justify-content:center; width:max-content; max-width:calc(100vw - 24px); background:#333; border-radius:20px; padding:4px; font:12px system-ui; }
    nav a { text-decoration:none; white-space:nowrap; padding:7px 10px; border-radius:20px; color:white; }
    nav [aria-current] { background:white; color:black; }
    nav[data-closed]::before { content:"Close requested"; position:absolute; bottom:100%; background:#333; color:white; padding:4px 8px; }
  </style>`;

const font = (await Bun.file("dist/geist.woff2").bytes()).toBase64();
const html = page
  .replace('href="icons/32.png"', `href="${favicon}"`)
  .replaceAll('src="icons/128.png"', `src="${logo}"`)
  .replace('<link rel="stylesheet" href="preview.css">', () => `<style>${css}</style>`)
  .replace('<link rel="stylesheet" href="notice.css">', () => `<style>${noticeCSS}</style>`)
  .replace("geist.woff2", `data:font/woff2;base64,${font}`)
  .replace('<script type="module" src="preview.js"></script>', "")
  .replace("</body>", () => `${toggle}<script>(${fixtures.toString()})();</script><script type="module">${script}</script></body>`);

await Bun.write(`${output}/lab.html`, html);
