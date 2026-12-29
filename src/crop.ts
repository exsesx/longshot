import type { Crop } from "./png.js";

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

function adjust(rect: Crop, bounds: Crop, edge: string, dx: number, dy: number): Crop {
  const { x, y, width, height } = rect;

  if (!edge) {
    return {
      x: clamp(x + dx, 0, bounds.width - width),
      y: clamp(y + dy, 0, bounds.height - height),
      width, height,
    };
  }

  const left = edge.includes("w") ? clamp(x + dx, 0, x + width - 1) : x;
  const top = edge.includes("n") ? clamp(y + dy, 0, y + height - 1) : y;
  const right = edge.includes("e") ? clamp(x + width + dx, x + 1, bounds.width) : x + width;
  const bottom = edge.includes("s") ? clamp(y + height + dy, y + 1, bounds.height) : y + height;

  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function cropSelection(bounds: Crop) {
  const layer = document.querySelector<HTMLElement>("#crop-layer")!;
  const selection = document.querySelector<HTMLElement>("#selection")!;
  const size = document.querySelector("#crop-size strong")!;
  const origin = document.querySelector("#crop-size span")!;
  const viewer = document.querySelector("main")!;
  let rect = bounds;
  let scrolling = 0;

  function display(next: Crop) {
    rect = next;
    const { x, y, width, height } = rect;
    layer.style.setProperty("--l", `${100 * x / bounds.width}%`);
    layer.style.setProperty("--t", `${100 * y / bounds.height}%`);
    layer.style.setProperty("--r", `${100 * (x + width) / bounds.width}%`);
    layer.style.setProperty("--b", `${100 * (y + height) / bounds.height}%`);
    selection.classList.toggle("full", width === bounds.width && height === bounds.height);
    size.textContent = `${width} × ${height} px`;
    origin.textContent = `X ${x} · Y ${y}`;
  }

  function point(event: PointerEvent) {
    const box = layer.getBoundingClientRect();

    return {
      x: clamp(Math.round((event.clientX - box.left) * bounds.width / box.width), 0, bounds.width),
      y: clamp(Math.round((event.clientY - box.top) * bounds.height / box.height), 0, bounds.height),
    };
  }

  layer.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;

    event.preventDefault();
    const target = event.target as HTMLElement;
    const edge = target.dataset.edge ?? "";
    const draw = !edge && (target === layer || selection.classList.contains("full"));
    const start = point(event);
    const before = rect;
    layer.setPointerCapture(event.pointerId);
    (edge ? target : selection).focus({ preventScroll: true });

    function update(move: PointerEvent) {
      const { x, y } = point(move);
      const dx = x - start.x;
      const dy = y - start.y;

      if (!draw) {
        display(adjust(before, bounds, edge, dx, dy));
      } else if (dx && dy) {
        display({ x: Math.min(start.x, x), y: Math.min(start.y, y), width: Math.abs(dx), height: Math.abs(dy) });
      }

      const { top, bottom } = viewer.getBoundingClientRect();
      const previous = viewer.scrollTop;
      const distance = move.clientY - clamp(move.clientY, top + 16, bottom - 16);
      if (!distance) return;

      viewer.scrollTop += clamp(distance, -36, 36);
      if (previous !== viewer.scrollTop) scrolling = requestAnimationFrame(() => update(move));
    }

    layer.onpointermove = move => {
      if (move.pointerId !== event.pointerId) return;

      cancelAnimationFrame(scrolling);
      update(move);
    };
  };

  function endDrag() {
    cancelAnimationFrame(scrolling);
    layer.onpointermove = null;
  }

  layer.onlostpointercapture = endDrag;

  selection.onkeydown = event => {
    if (event.altKey || event.ctrlKey || event.metaKey || !event.key.startsWith("Arrow")) return;

    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    const dx = event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0;
    const dy = event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0;
    const target = event.target as HTMLElement;
    display(adjust(rect, bounds, target.dataset.edge ?? "", dx, dy));
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  return {
    start(crop: Crop) {
      layer.hidden = false;
      display(crop);
      selection.focus({ preventScroll: true });
    },
    stop() {
      layer.hidden = true;
      endDrag();
    },
    get crop() { return rect; },
    set busy(value: boolean) {
      if (value) endDrag();
      layer.inert = value;
    },
  };
}
