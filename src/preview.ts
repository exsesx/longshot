import type { Choice, Shot } from "./background.js";
import { cropSelection } from "./crop.js";
import { dismissNotice, readingTimer, showNotice } from "./notice.js";
import { originalPDF } from "./pdf.js";
import { originalPNG, previewPNG, type Crop } from "./png.js";

let image = document.querySelector<HTMLImageElement>("#shot")!;
const viewer = document.querySelector("main")!;
const actions = document.querySelector("fieldset")!;
const smaller = document.querySelector<HTMLButtonElement>("#smaller")!;
const actionStates = document.querySelector<HTMLTemplateElement>("#action-states")!;
const status = document.querySelector<HTMLElement>("#status")!;
const autoClose = document.querySelector<HTMLInputElement>("#close")!;
const fit = document.querySelector<HTMLButtonElement>("#fit")!;
const crop = document.querySelector<HTMLButtonElement>("#crop")!;
const reset = document.querySelector<HTMLButtonElement>("#reset")!;
const editor = document.querySelector<HTMLElement>("#editor")!;
const apply = document.querySelector<HTMLButtonElement>("#apply")!;
const cancel = document.querySelector<HTMLButtonElement>("#cancel")!;
const resetFeedback: (() => void)[] = [];
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

const closeKey = "closeAfterAction";
const fitKey = "fitPage";
autoClose.checked = localStorage.getItem(closeKey) === "true";
setFit(localStorage.getItem(fitKey) !== "false");

window.addEventListener("storage", event => {
  if (event.key === closeKey) autoClose.checked = event.newValue === "true";
  if (event.key === fitKey) setFit(event.newValue !== "false");
});

autoClose.onchange = () => {
  localStorage.setItem(closeKey, String(autoClose.checked));
};

function setFit(fitted: boolean) {
  viewer.classList.toggle("fit", fitted);
  const label = fitted ? "Fit width" : "Fit page";
  fit.setAttribute("aria-pressed", String(fitted));
  fit.title = label + " (F)";
  image.title = editor.hidden ? `${fit.title}. Drag the PNG or click to zoom.` : "";
  viewer.scrollTop = 0;
}

function toggleFit(event: MouseEvent) {
  press(fit, event);
  const fitted = !viewer.classList.contains("fit");
  setFit(fitted);
  localStorage.setItem(fitKey, String(fitted));
}

const feedback = {
  copy: {
    pending: "Copying", success: "Copied",
    error: "Couldn’t copy the PNG", hint: "Try copying again or save the file.",
  },
  save: {
    pending: "Saving", success: "Started",
    error: "Couldn’t save the PNG", hint: "Try saving again or drag the image to your desktop.",
  },
  pdf: {
    pending: "Saving", success: "Started",
    error: "Couldn’t save the PDF", hint: "Try again or save the PNG.",
  },
  open: {
    pending: "Opening", success: "Opened",
    error: "Couldn’t open the PNG", hint: "Save the file and open it from Downloads.",
  },
  share: {
    pending: "Sharing", success: "Shared",
    error: "Couldn’t share the PNG", hint: "Copy the image and paste it into the app.",
  },
};

const releaseSpring = `linear(
  0, .057, .195, .371, .554, .722, .863, .97, 1.044, 1.088,
  1.107, 1.109, 1.098, 1.081, 1.061, 1.041, 1.024, 1.01, 1
)`;

let latest: HTMLButtonElement;
let pending = 0;
let allSucceeded = true;
let closeTimer: number;

async function closePreview() {
  try {
    const tab = await chrome.tabs.getCurrent();

    if (tab?.active && tab.openerTabId !== undefined) {
      await chrome.tabs.update(tab.openerTabId, { active: true });
    }
  } catch {
  }

  window.close();
}

function press(button: HTMLButtonElement, event: MouseEvent) {
  if (!event.detail || reducedMotion.matches) return;

  const pulse = button.getAnimations().find(animation => animation.id === "press");
  const start = pulse ? getComputedStyle(button).transform : "none";
  const pressed = button.closest("fieldset") ? "scale(.98)" : "scale(.97)";
  pulse?.cancel();
  button.animate([
    { transform: start, easing: "cubic-bezier(.23, 1, .32, 1)" },
    { transform: pressed, offset: .25, easing: releaseSpring },
    { transform: "none" }
  ], { duration: 160, id: "press" });
}

function action(id: keyof typeof feedback, run: () => Promise<void>, detail = "") {
  const button = document.querySelector<HTMLButtonElement>("#" + id)!;
  const region = button.querySelector(".feedback")!;
  const text = feedback[id];

  region.append(actionStates.content.cloneNode(true));
  const states = {
    idle: region.querySelector(".idle")!,
    pending: region.querySelector(".pending")!,
    success: region.querySelector(".success")!,
    error: region.querySelector(".error")!
  };
  states.pending.append(text.pending);
  states.success.append(text.success);
  const label = id === "pdf" ? "PDF" : id;
  states.error.querySelector("span")!.textContent = label;

  let active = states.idle;
  let reveal: number;
  let stopReset: (() => void) | undefined;
  button.dataset.state = "idle";

  function display(state: keyof typeof states, message = "") {
    if (active !== states[state]) {
      active.ariaHidden = "true";
      active = states[state];
      active.ariaHidden = null;
    }

    button.dataset.state = state;
    button.ariaLabel = state === "error" ? "Retry " + label : null;

    if (latest === button) status.textContent = message;
  }

  button.disabled = false;
  resetFeedback.push(() => {
    clearTimeout(reveal);
    stopReset?.();
    display("idle");
  });

  button.onclick = event => perform(run, event);

  async function perform(runAction: () => Promise<void>, event: MouseEvent) {
    if (button.ariaBusy === "true") return;

    press(button, event);
    dismissNotice();
    clearTimeout(closeTimer);
    clearTimeout(reveal);
    stopReset?.();
    if (!pending) allSucceeded = true;

    pending++;
    crop.disabled = reset.disabled = true;
    latest = button;
    button.ariaBusy = "true";
    button.ariaDisabled = "true";
    if (id === "copy") smaller.ariaDisabled = "true";
    status.textContent = "";

    let result: "success" | "idle" | "error" = "success";
    let pendingUntil = 0;
    const loading = setTimeout(() => {
      display("pending", detail);
      pendingUntil = performance.now() + 300;
    }, 160);

    try {
      await runAction();
    } catch (error) {
      allSucceeded = false;
      result = id !== "copy" && error instanceof DOMException && error.name === "AbortError" ? "idle" : "error";
    }

    clearTimeout(loading);
    button.ariaBusy = null;
    button.ariaDisabled = null;
    if (id === "copy") smaller.ariaDisabled = null;
    pending--;
    crop.disabled = reset.disabled = pending > 0;

    const wait = Math.max(0, pendingUntil - performance.now());
    const finish = () => {
      display(result, result === "success" && (id === "save" || id === "pdf") ? "Download started" : "");
      if (result === "error") showNotice(text.error, text.hint);

      if (result !== "idle") {
        stopReset = readingTimer(button, 2400, () => display("idle"));
      }
    };

    if (wait) reveal = window.setTimeout(finish, wait);
    else finish();

    if (!pending && allSucceeded && autoClose.checked) {
      closeTimer = window.setTimeout(() => {
        if (autoClose.checked) closePreview();
      }, wait + 300);
    }
  }

  return perform;
}

function write(data: Blob | Promise<Blob>) {
  return navigator.clipboard.write([new ClipboardItem({ "image/png": data })]);
}

function offerSmallerCopy(copy: ReturnType<typeof action>) {
  const scale = 4096 / Math.max(image.naturalWidth, image.naturalHeight);
  smaller.hidden = scale >= 1;
  if (smaller.hidden) return;

  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  smaller.textContent = `Copy smaller · ${width} × ${height}`;
  smaller.onclick = event => copy(() => {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d")!;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, width, height);

    return write(canvas.convertToBlob());
  }, event);
}

function tintBackdrop() {
  const context = new OffscreenCanvas(64, 64).getContext("2d");
  if (!context) return;

  context.imageSmoothingEnabled = false;
  context.drawImage(image, 0, 0, 64, 64);
  const { data } = context.getImageData(0, 0, 64, 64);
  const hues = Array.from({ length: 24 }, (_, i) => ({ hue: i * 15, weight: 0 }));

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (chroma < 28) continue;

    const angle = Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b);
    const bucket = Math.round(angle * 12 / Math.PI);
    hues.at(bucket)!.weight += chroma * chroma;
  }

  hues.sort((a, b) => b.weight - a.weight);
  const first = hues[0]!;
  if (!first.weight) return;

  const second = hues.find(({ hue, weight }) => {
    const distance = Math.abs(hue - first.hue);

    return distance >= 45 && distance <= 315 && weight >= first.weight * .1;
  });

  const wash = document.querySelector<HTMLElement>("#wash")!;
  wash.style.setProperty("--first", `hsl(${first.hue} 72% 54%)`);
  wash.style.setProperty("--second", `hsl(${second?.hue ?? first.hue} 68% 48%)`);
}

function guidance(title: string, reason: string) {
  document.querySelector("#guidance-title")!.textContent = title;
  document.querySelector("#reason")!.textContent = reason;
  document.querySelector<HTMLElement>("#guidance")!.hidden = false;
}

function showSite(choices: Choice[]) {
  const hostList = document.querySelector("#host")!;
  const hosts = new Set(choices.map(choice => choice.access).filter(Boolean));

  for (const [index, { access }] of choices.entries()) {
    if (!access) continue;

    const split = access.endsWith(".claudeusercontent.com") ? access.indexOf(".") + 1 : access.lastIndexOf("-") + 1;
    const suffix = document.createElement("span");
    suffix.textContent = access.slice(split);

    if (hostList.hasChildNodes()) hostList.append(document.createElement("br"));
    if (hosts.size > 1) hostList.append(`${index + 1} · `);

    hostList.append(access.slice(0, split), suffix);
    if (hosts.size === 1) break;
  }

  document.querySelector<HTMLButtonElement>("#site-info")!.hidden = false;
}

function panelNames(choices: Choice[]) {
  const boxes = choices.map(choice => choice.target.box);
  const horizontal = Math.max(...boxes.map(box => box.y)) < Math.min(...boxes.map(box => box.y + box.height));

  choices.sort(({ target: a }, { target: b }) => {
    if (horizontal) return a.box.x - b.box.x;

    return a.box.y - b.box.y || a.box.x - b.box.x;
  });

  if (choices.length === 2) return horizontal ? ["Left", "Right"] : ["Upper", "Lower"];
  if (choices.length === 3) return horizontal ? ["Left", "Middle", "Right"] : ["Upper", "Middle", "Lower"];

  return [];
}

function showVisibleArea(visible: NonNullable<Shot["visible"]>) {
  const { choices, reason } = visible;
  document.querySelector("#format")!.textContent = "Visible area only · PNG";
  image.alt = "Screenshot of the visible area only";
  status.hidden = true;

  if (!choices?.length) {
    guidance("Full page unavailable", reason);

    return;
  }

  const names = panelNames(choices);
  const requests = choices.filter(choice => choice.access);
  const host = requests[0]?.access;
  const multiple = choices.length > 1;
  const claude = host?.endsWith(".claudeusercontent.com");

  if (host) showSite(choices);

  if (!multiple && !host) {
    guidance("Choose a panel", "Capture the scrollable panel or press Esc to cancel.");
  } else if (multiple) {
    let detail = reason;

    if (host) {
      detail = claude && requests.length === 1
        ? "The artifact needs site access. Access ends after capture."
        : "Access to the selected panel ends after capture.";
    }

    guidance("Choose a panel", detail);
  } else {
    guidance(claude ? "Claude artifact" : "Google Apps Script", reason);
  }

  const group = document.querySelector<HTMLElement>("#panels")!;
  const template = document.querySelector<HTMLTemplateElement>("#choice")!;
  const compact = !host && names.length > 0;
  group.classList.toggle("compact", compact);
  group.hidden = false;

  for (const [index, choice] of choices.entries()) {
    const button = template.content.querySelector("button")!.cloneNode(true) as HTMLButtonElement;
    const number = String(index + 1);
    const position = names[index]?.toLowerCase();
    let panel = multiple ? "panel " + number : "panel";
    if (position) panel = position + " panel";
    let label = "Capture " + panel;

    if (choice.access) {
      let subject = position ?? panel;

      if (!multiple) subject = "full page";
      else if (claude && requests.length === 1) subject = "artifact";

      label = "Allow & capture " + subject;
    }

    button.querySelector(".ready")!.textContent = host || !multiple ? label : names[index] ?? "Panel " + number;
    if (!compact) button.querySelector(".trying")!.textContent = "Starting capture…";

    button.querySelector("kbd")!.textContent = number;
    button.ariaLabel = label;
    if (index < 9) button.setAttribute("aria-keyshortcuts", number);
    else button.querySelector("kbd")!.remove();
    button.onclick = event => retryCapture(button, choice, group, event);
    group.append(button);
  }
}

async function retryCapture(button: HTMLButtonElement, choice: Choice, group: HTMLElement, event: MouseEvent) {
  if (group.ariaBusy === "true") return;

  document.querySelector<HTMLElement>("#site:popover-open")?.hidePopover();
  press(button, event);
  group.ariaBusy = "true";
  button.ariaBusy = "true";

  for (const item of group.querySelectorAll("button")) item.ariaDisabled = "true";

  dismissNotice();

  try {
    const opened = await chrome.runtime.sendMessage({ action: "capture-panel", choice });

    if (opened === "denied") {
      showNotice("Access wasn’t granted", "You can still copy or save this view.", "status");
    } else if (opened) {
      window.close();
    } else {
      showNotice("Couldn’t capture this page", "Return to the original tab and try again.");
    }
  } catch {
    showNotice("Couldn’t finish the capture", "Return to the original tab and try again.");
  } finally {
    group.ariaBusy = null;
    button.ariaBusy = null;

    for (const item of group.querySelectorAll("button")) item.ariaDisabled = null;
  }
}

async function show(shot: Shot) {
  const { width, height, visible } = shot;
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
  const filename = `Longshot-${visible ? "visible-" : ""}${stamp}.png`;
  const full = { x: 0, y: 0, width, height };
  const selection = cropSelection(full);
  const original = { crop: full, png: shot.png, image };
  let current = original;
  let rendering: Crop | undefined;

  image.src = URL.createObjectURL(shot.png);
  await image.decode();

  tintBackdrop();

  viewer.ondragstart = event => {
    if (!editor.hidden) {
      event.preventDefault();

      return;
    }

    const drag = event.dataTransfer;
    if (!drag) return;

    drag.effectAllowed = "copy";
    drag.setData("DownloadURL", `image/png:${filename}:${current.image.src}`);
  };

  image.hidden = false;
  image.onclick = fit.onclick = toggleFit;
  fit.disabled = false;

  const copy = action("copy", () => write(current.png));

  if (visible) {
    showVisibleArea(visible);
  } else {
    const shortcut = document.querySelector<HTMLButtonElement>("#panel-shortcut")!;
    shortcut.hidden = false;
    shortcut.onclick = () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" });

    chrome.commands?.getAll().then(commands => {
      const key = commands.find(command => command.name === "choose-panel")?.shortcut;
      if (key) shortcut.textContent = `Choose a panel: ${key}`;
    });
  }

  function isScaled() {
    const { image, crop } = current;

    return image.naturalWidth !== crop.width || image.naturalHeight !== crop.height;
  }

  function describe() {
    const { crop: { width, height }, png } = current;
    const dimensions = `${width} × ${height}`;
    document.querySelector("#dimensions")!.textContent = dimensions;
    document.title = `${visible ? "Visible area only · " : ""}Longshot · ${dimensions}`;
    reset.hidden = current === original;
    offerSmallerCopy(copy);
    if (visible) return;

    const format = document.querySelector("#format")!;

    const resolution = `Save and PDF keep all ${dimensions} pixels. Other actions use the preview.`;
    if (isScaled()) {
      format.textContent = `Preview · ${image.naturalWidth} × ${image.naturalHeight}`;
    } else {
      const size = png.size < 1e6 ? Math.ceil(png.size / 1e3) + " KB" : (png.size / 1e6).toFixed(1) + " MB";
      format.textContent = `PNG · ${size}`;
    }

    if (shot.bounded) {
      image.alt = "Screenshot of the content loaded when capture started";
      const detail = "More rows loaded during capture. The screenshot excludes those rows.";
      guidance("Initially loaded content", isScaled() ? `${detail} ${resolution}` : detail);
    } else if (isScaled()) {
      guidance("Smaller preview", resolution);
    } else {
      document.querySelector<HTMLElement>("#guidance")!.hidden = true;
    }
  }

  function clearFeedback() {
    clearTimeout(closeTimer);
    dismissNotice();
    for (const clear of resetFeedback) clear();
  }

  function display(next: HTMLImageElement) {
    if (image !== next) image.replaceWith(next);
    image = next;
    viewer.scrollTop = 0;
  }

  function finish(next: typeof current) {
    rendering = undefined;
    selection.stop();
    apply.ariaBusy = null;
    clearFeedback();
    if (current !== original && current !== next) URL.revokeObjectURL(current.image.src);

    current = next;
    display(current.image);
    image.draggable = true;
    image.onclick = toggleFit;
    image.title = `${fit.title}. Drag the PNG or click to zoom.`;
    editor.hidden = true;
    actions.hidden = actions.disabled = false;
    describe();
    crop.focus();
  }

  crop.onclick = () => {
    clearFeedback();
    document.querySelector<HTMLElement>("#site:popover-open")?.hidePopover();
    actions.hidden = actions.disabled = true;
    editor.hidden = false;
    display(original.image);
    image.draggable = false;
    image.onclick = null;
    image.title = "";
    selection.busy = apply.disabled = false;
    selection.start(current.crop);
  };

  cancel.onclick = () => finish(current);
  reset.onclick = () => finish(original);

  apply.onclick = async () => {
    const rect = { ...selection.crop };

    if (rect.width === width && rect.height === height) {
      finish(original);

      return;
    }

    rendering = rect;
    selection.busy = apply.disabled = true;
    apply.ariaBusy = "true";
    let url: string | undefined;

    try {
      const png = await previewPNG(shot, rect);
      if (rendering !== rect) return;

      const ready = new Image();
      ready.id = "shot";
      ready.alt = image.alt;
      url = URL.createObjectURL(png);
      ready.src = url;
      await ready.decode();

      if (rendering === rect) finish({ png, image: ready, crop: rect });
      else URL.revokeObjectURL(url);
    } catch {
      if (url) URL.revokeObjectURL(url);
      if (rendering !== rect) return;

      apply.ariaBusy = null;
      selection.busy = apply.disabled = false;
      showNotice("Couldn’t crop the PNG", "Try a smaller selection or cancel to keep your screenshot.");
    }
  };

  describe();

  function files() {
    return [new File([current.png], filename, { type: current.png.type })];
  }

  function download(file: Blob, name: string) {
    const link = document.createElement("a");
    link.href = file === current.png ? current.image.src : URL.createObjectURL(file);
    link.download = name;
    link.click();

    if (file !== current.png) setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  action("save", async () => {
    const file = isScaled() ? await originalPNG(shot, current.crop) : current.png;
    download(file, filename);
  }, shot.tiles.length ? "Preparing full-resolution PNG…" : "");

  action("pdf", async () => {
    download(await originalPDF(shot, current.crop), filename.replace(/\.png$/, ".pdf"));
  }, "Preparing PDF…");

  action("open", async () => {
    await chrome.tabs.create({ url: current.image.src });
  });

  if (navigator.canShare?.({ files: files() })) {
    document.querySelector<HTMLButtonElement>("#share")!.hidden = false;
    action("share", () => navigator.share({ files: files() }));
  }

  actions.disabled = false;
}

document.addEventListener("keydown", event => {
  if (event.isComposing || event.altKey || event.shiftKey) return;

  if (event.repeat) {
    if (event.key === "Enter" && event.target instanceof HTMLButtonElement) event.preventDefault();

    return;
  }

  const key = event.key.toLowerCase();

  if (!editor.hidden && key !== "f") {
    if (key === "escape") {
      if (!dismissNotice()) cancel.click();
    } else if (key === "enter") {
      if (event.target instanceof HTMLButtonElement && !event.target.hasAttribute("data-edge")) return;
      apply.click();
    } else if (key !== "c" && key !== "s") return;

    event.preventDefault();

    return;
  }

  if ((event.metaKey || event.ctrlKey) && key !== "c" && key !== "s") return;
  if ((event.metaKey || event.ctrlKey) && key === "c" && window.getSelection()?.toString()) return;

  if (key === "escape") {
    if (document.querySelector(":popover-open")) return;

    if (!dismissNotice()) closePreview();

    return;
  }

  const control = [...document.querySelectorAll<HTMLElement>("[aria-keyshortcuts]")].find(element =>
    element.getAttribute("aria-keyshortcuts")?.split(" ").includes(key)
  );

  if (!control?.checkVisibility()) return;

  event.preventDefault();
  control.click();
});

try {
  const shot: Shot | undefined = await chrome.runtime.sendMessage("preview");

  if (!shot) throw new Error("No capture");

  await show(shot);
  document.body.dataset.view = "ready";
} catch {
  document.body.dataset.view = "expired";
  document.querySelector<HTMLButtonElement>("#leave")!.onclick = closePreview;
}
