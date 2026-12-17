// Only count the time a person can see the feedback. Interaction and window
// focus can overlap, so a single clock checks all the reasons to wait.
export function readingTimer(element: HTMLElement, duration: number, expire: () => void) {
  const events = new AbortController();
  const { signal } = events;
  let remaining = duration;
  let started = 0;
  let timer: number | undefined;
  let pressed = false;
  let hovered = matchMedia("(hover: hover) and (pointer: fine)").matches && element.matches(":hover");

  function cancel() {
    events.abort();
    clearTimeout(timer);
  }

  function update() {
    const focused = element.matches(":focus-visible, :has(:focus-visible)");

    if (document.hidden || !document.hasFocus() || focused || hovered || pressed) {
      if (timer !== undefined) {
        remaining -= performance.now() - started;
        clearTimeout(timer);
        timer = undefined;
      }

      return;
    }

    if (timer !== undefined) return;

    started = performance.now();
    timer = window.setTimeout(() => {
      cancel();
      expire();
    }, remaining);
  }

  function release() {
    pressed = false;
    update();
  }

  element.addEventListener("pointerenter", event => {
    hovered = event.pointerType === "mouse";
    update();
  }, { signal });
  element.addEventListener("pointerleave", () => {
    hovered = false;
    update();
  }, { signal });
  element.addEventListener("pointerdown", () => {
    pressed = true;
    update();
  }, { signal });
  element.addEventListener("focusin", update, { signal });
  element.addEventListener("focusout", update, { signal });
  document.addEventListener("visibilitychange", update, { signal });
  window.addEventListener("focus", update, { signal });
  window.addEventListener("blur", release, { signal });
  window.addEventListener("pointerup", release, { signal });
  window.addEventListener("pointercancel", release, { signal });
  update();

  return cancel;
}

const popup = document.body.classList.contains("capture-popup");
const notice = document.createElement("div");
const text = document.createElement("div");
const heading = document.createElement("strong");
const detail = document.createElement("p");
const dismiss = document.createElement("button");
let stopTimer: (() => void) | undefined;

notice.className = "notice";
notice.hidden = true;

if (popup) {
  const mark = new Image(30, 30);
  mark.src = "icons/48.png";
  mark.alt = "";
  mark.draggable = false;
  notice.append(mark);
}

dismiss.ariaLabel = "Dismiss notice";
dismiss.textContent = "×";
dismiss.onclick = dismissNotice;
text.append(heading, detail);
notice.append(text, dismiss);
document.body.append(notice);

export function dismissNotice() {
  if (notice.hidden) return false;

  stopTimer?.();

  if (popup) window.close();
  else notice.hidden = true;

  return true;
}

export function showNotice(title: string, message: string, role: "alert" | "status" = "alert") {
  stopTimer?.();
  text.role = role;
  heading.textContent = title;
  detail.textContent = message;
  notice.hidden = false;

  if (!popup) stopTimer = readingTimer(notice, 9000, dismissNotice);
}

if (popup) {
  // The worker has already set a user-facing reason. Keep the popup URL free of data.
  showNotice("Couldn’t capture the full page", await chrome.action.getTitle({}));
}
