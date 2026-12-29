export type Crop = { x: number; y: number; width: number; height: number };
export type Target = { box: Crop; panelId: number; child?: number; host?: string };

export type View = {
  width: number;
  height: number;
  pageHeight: number;
  dpr: number;
  y: number;
  crop?: Crop;
  choices?: Target[];
  bounded?: boolean;
};

export type Command = number | "check" | "restore";
export type Reply = View | { error: string; changed?: boolean };
type Wrapper = { next: Target; width: number; height: number; dpr: number };

export function framePath() {
  let path = "";

  for (let child: Window = window; child !== child.parent; child = child.parent) {
    const index = Array.prototype.indexOf.call(child.parent, child);
    path = "/" + index + path;
  }

  return path;
}

export async function preparePage(choice?: Target | null, manual = false): Promise<Reply | Wrapper> {
  const root = document.scrollingElement;
  const origin = { left: scrollX, top: scrollY, behavior: "instant" } as const;

  if (!(root instanceof HTMLElement) || document.hidden || visualViewport?.scale !== 1) {
    return { error: "Keep the tab in view and reset pinch zoom before you capture." };
  }

  const scrollable = root.scrollHeight > innerHeight;
  const appShell = root.scrollHeight <= innerHeight + 2 || /hidden|clip/.test(getComputedStyle(root).overflowY);

  const missing = "That panel moved. Capture the page again.";
  const picking = manual || !!choice;

  const scope = window as Window & { longshotPanels?: { ids: WeakMap<Element, number>; next: number } };

  function panelId(element: HTMLElement) {
    const panels = scope.longshotPanels ??= { ids: new WeakMap<Element, number>(), next: 1 };
    const id = panels.ids.get(element) ?? panels.next++;
    panels.ids.set(element, id);

    return id;
  }

  function panelTarget({ element }: { element: HTMLElement }): Target {
    return { box: panelBox(element), panelId: panelId(element) };
  }

  const frames: Target[] = [];
  const candidates: { element: HTMLElement; score: number }[] = [];
  const positioned: { element: HTMLElement | SVGElement; position: string }[] = [];
  const undo: (() => void)[] = [];
  const deferred: (HTMLElement | SVGElement)[] = [];
  const hideTop: (() => void)[] = [];
  const showBottom: (() => void)[] = [];

  let watchdog: number;
  let restored = false;
  let expectedY = 0;
  let initial: View;
  let checkAppend: ((height: number) => boolean) | undefined;
  let drainMutations: ((overlays?: boolean) => void) | undefined;
  let bounded = false;
  let hasShadow = false;
  let panel: HTMLElement | undefined;
  let panelOrigin: ScrollToOptions | undefined;
  let reversed = false;
  let transcript: { element: HTMLElement; top: number; offset: number; extraHeight: number } | undefined;

  function panelBox(element: HTMLElement): Crop {
    const rect = element.getBoundingClientRect();

    return {
      x: rect.left + element.clientLeft,
      y: rect.top + element.clientTop,
      width: element.clientWidth === element.offsetWidth ? rect.width : element.clientWidth,
      height: element.clientHeight === element.offsetHeight ? rect.height : element.clientHeight,
    };
  }

  function sameBox(a: Crop, b: Crop) {
    return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  }

  function wrapper(next: Target): Wrapper {
    return { next, width: innerWidth, height: innerHeight, dpr: devicePixelRatio };
  }

  function frameTarget(element: HTMLIFrameElement): Target | undefined {
    if (element.clientWidth < innerWidth * .25 || element.clientHeight < innerHeight * .45) return;
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;

    const rect = element.getBoundingClientRect();
    const box = panelBox(element);
    if (document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== element) return;

    const child = Array.prototype.indexOf.call(window, element.contentWindow);
    if (child < 0) return;

    const target: Target = { box, child, panelId: panelId(element) };
    const url = URL.parse(element.src);

    if (window === top && url?.protocol === "https:") {
      const google = location.origin === "https://script.google.com" && url.hostname.endsWith(".googleusercontent.com");
      const claude = location.origin === "https://claude.ai" && url.hostname.endsWith(".claudeusercontent.com");

      if (google || claude) target.host = url.hostname;
    }

    if (rect.left < -1 || rect.top < -1 || rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1 ||
        Math.abs(rect.width - element.offsetWidth) >= 1 || Math.abs(rect.height - element.offsetHeight) >= 1) return;

    return target;
  }

  if (choice?.child !== undefined) {
    const { x, y, width, height } = choice.box;
    const element = document.elementFromPoint(x + width / 2, y + height / 2);
    const current = element instanceof HTMLIFrameElement && frameTarget(element);

    if (!current || current.panelId !== choice.panelId || current.child !== choice.child ||
        current.host !== choice.host || !sameBox(current.box, choice.box)) {
      return { changed: true, error: missing };
    }

    return wrapper(current);
  }

  if (!choice && (appShell || manual) && window.length) {
    for (const element of document.querySelectorAll("iframe")) {
      const target = frameTarget(element);
      if (!target) continue;

      const { x, y, width, height } = target.box;
      if (Math.abs(x) < 1 && Math.abs(y) < 1 &&
          Math.abs(width - innerWidth) < 1 && Math.abs(height - innerHeight) < 1) {
        return wrapper(target);
      }

      if (target.host || (width >= innerWidth * .4 && height >= innerHeight * .6)) frames.push(target);
    }
  }

  function measure(): View {
    const view: View = {
      width: innerWidth,
      height: innerHeight,
      pageHeight: Math.max(innerHeight, document.scrollingElement!.scrollHeight),
      dpr: devicePixelRatio,
      y: scrollY,
    };

    if (transcript) {
      const rect = transcript.element.getBoundingClientRect();
      view.crop = panel ? panelBox(panel) : { x: rect.left, y: 0, width: rect.width, height: visualViewport!.height };
      view.pageHeight = transcript.extraHeight + rect.height;
      view.y = transcript.top - rect.top;
    } else if (panel) {
      view.crop = panelBox(panel);
      view.pageHeight = panel.scrollHeight;
      view.y = panel.scrollTop + (reversed ? panel.scrollHeight - panel.clientHeight : 0);
    }

    return view;
  }

  function override(element: HTMLElement | SVGElement, property: string, value: string) {
    const { style } = element;
    const previous = style.getPropertyValue(property);
    const priority = style.getPropertyPriority(property);
    const hadStyle = element.hasAttribute("style");

    style.setProperty(property, value, "important");

    const revert = () => {
      style.setProperty(property, previous, priority);

      if (!hadStyle && !style.length && element.hasAttribute("style")) {
        element.removeAttribute("style");
      }
    };

    undo.push(revert);

    return revert;
  }

  function restore() {
    if (restored) return;

    restored = true;
    clearTimeout(watchdog);
    removeEventListener("pagehide", restore);
    document.removeEventListener("visibilitychange", restore);
    window.scrollTo(origin);

    for (const revert of undo.reverse()) {
      revert();
    }

    if (panel && panelOrigin) panel.scrollTo(panelOrigin);

    chrome.runtime.onMessage.removeListener(onCommand);
  }

  function considerPanel(element: HTMLElement) {
    if (element === root || !element.clientHeight || !element.clientWidth) return;
    if (!picking && (element.clientHeight < innerHeight * .45 || element.clientWidth < innerWidth * .25)) return;
    if (element.scrollHeight <= element.clientHeight + 1 || element.isContentEditable) return;
    if (element.closest("textarea, select")) return;
    if (!picking && element.closest("nav, aside, pre, [role=navigation], [role=complementary]")) return;
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;

    const rect = element.getBoundingClientRect();
    if (rect.left < -1 || rect.top < -1 || rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1) return;
    if (picking) {
      if (Math.abs(rect.width - element.offsetWidth) >= 1 || Math.abs(rect.height - element.offsetHeight) >= 1) return;

      const tree = element.getRootNode() as Document | ShadowRoot;
      const hit = tree.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!hit || !contains(element, hit)) return;
    }

    const main = element.closest("main, [role=main], [role=log]") || element.querySelector("main, [role=log]");
    const score = rect.width * rect.height * (main ? 1.5 : 1);
    candidates.push({ element, score });
  }

  function inspect(tree: Document | ShadowRoot) {
    if (tree instanceof ShadowRoot) hasShadow = true;

    for (const animation of tree.getAnimations()) {
      if (animation.playState === "running") {
        animation.pause();
        undo.push(() => {
          if (animation.playState === "paused") animation.play();
        });
      }
    }

    for (const element of tree.querySelectorAll("*")) {
      if (element.shadowRoot) inspect(element.shadowRoot);
      if (!(element instanceof HTMLElement || element instanceof SVGElement)) continue;

      const style = getComputedStyle(element);

      if (style.contentVisibility === "auto") deferred.push(element);

      if ((appShell || picking) && element instanceof HTMLElement && /auto|scroll/.test(style.overflowY)) {
        considerPanel(element);
      }

      if (["sticky", "fixed", "absolute"].includes(style.position)) {
        positioned.push({ element, position: style.position });
      }
    }
  }

  function contains(parent: Element, child: Element): boolean {
    if (parent.contains(child)) return true;

    const tree = child.getRootNode();

    return tree instanceof ShadowRoot && contains(parent, tree.host);
  }

  function hideOverlay(element: HTMLElement | SVGElement) {
    override(element, "transition-property", "none");
    override(element, "opacity", "0");
  }

  function prepareOverlays() {
    const target = transcript?.element ?? panel;
    const box = measure().crop;
    const sticky = new Set<Element>(positioned.filter(item => item.position === "sticky").map(item => item.element));

    for (const { element, position } of positioned) {
      let fixed = position === "fixed";

      if (target && box) {
        if (contains(element, target)) continue;

        const outside = !contains(target, element);
        const rect = element.getBoundingClientRect();

        if (outside && (rect.left >= box.x + box.width || rect.right <= box.x ||
            rect.top >= box.y + box.height || rect.bottom <= box.y)) continue;

        if (outside && position === "absolute") {
          if (rect.width < box.width / 2 || rect.height > box.height / 2) {
            hideOverlay(element);
            continue;
          }

          fixed = true;
        } else if (position === "absolute" && element instanceof HTMLElement) {
          const anchor = element.offsetParent;

          if (anchor && sticky.has(anchor) && rect.bottom <= anchor.getBoundingClientRect().top) {
            hideOverlay(element);
          }

          continue;
        }

        if (fixed && rect.width < box.width / 2 && element.matches("button, [role=button]")) {
          hideOverlay(element);
          continue;
        }
      }

      if (position === "sticky") {
        override(element, "position", "relative");

        for (const side of ["top", "bottom", "left", "right"]) {
          override(element, side, "auto");
        }
      } else if (fixed) {
        const rect = element.getBoundingClientRect();
        override(element, "transition-property", "none");

        if (rect.top > innerHeight / 2 || (target && rect.bottom > innerHeight * 0.9 && rect.top > 0)) {
          showBottom.push(override(element, "opacity", "0"));
        } else {
          hideTop.push(() => override(element, "opacity", "0"));
        }
      }
    }
  }

  function prepareTarget(): Target[] | undefined {
    candidates.sort((a, b) => b.score - a.score);
    const [first, second] = candidates;

    if (choice) {
      panel = candidates.find(({ element }) =>
        scope.longshotPanels?.ids.get(element) === choice.panelId && sameBox(panelBox(element), choice.box)
      )?.element;

      if (!panel) throw missing;
    } else if (manual || frames.length) {
      return [...candidates.map(panelTarget), ...frames];
    } else if (first && second && second.score >= first.score * 0.85) {
      const peers = candidates.filter(item => item.score >= first.score * 0.85);
      const focused = peers.filter(({ element }) => document.activeElement && contains(element, document.activeElement));

      if (focused.length !== 1) return peers.map(panelTarget);

      panel = focused[0]!.element;
    } else if (first && first.element.clientWidth >= innerWidth * .4) {
      panel = first.element;
    }

    if (panel) {
      panelOrigin = { top: panel.scrollTop, left: panel.scrollLeft, behavior: "instant" };
      const style = getComputedStyle(panel);
      reversed = style.display.includes("flex") && style.flexDirection === "column-reverse";

      override(panel, "scroll-snap-type", "none");
      override(panel, "overflow-anchor", "none");

      if (panel.clientWidth === panel.offsetWidth) override(panel, "scrollbar-width", "none");

      return;
    }

    if (!scrollable) return;

    const list = document.querySelector("[data-conversation-transcript]");
    const main = list?.closest<HTMLElement>("main, [role=main]");
    if (!main || !list?.clientHeight) return;

    const rect = main.getBoundingClientRect();
    if (rect.height < innerHeight || rect.left < -0.5 || rect.right > visualViewport!.width + 0.5) return;

    let wrapper = main.parentElement;
    while (wrapper && getComputedStyle(wrapper).display === "contents") wrapper = wrapper.parentElement;

    if (wrapper && wrapper !== document.body) {
      override(wrapper, "overflow-x", "clip");
      override(wrapper, "overflow-y", "clip");
    }

    prepareTranscript(main, origin.top, root!.scrollHeight);
  }

  function prepareTranscript(main: HTMLElement, offset: number, height: number) {
    const rect = main.getBoundingClientRect();
    override(main, "transition-property", "none");

    if (getComputedStyle(main).position === "static") {
      override(main, "left", "auto");
      override(main, "right", "auto");
    }

    override(main, "position", "relative");
    override(main, "bottom", "auto");
    override(main, "top", "0px");
    transcript = { element: main, top: rect.top + offset, offset, extraHeight: height - rect.height };
  }

  function documentBox(element: Element): Crop {
    const { x, y, width, height } = element.getBoundingClientRect();

    return { x, y: y + scrollY, width, height };
  }

  const rounding = .01 / devicePixelRatio;

  function sameRow(a: Crop, b: Crop) {
    return a.x === b.x && Math.abs(a.y - b.y) < rounding && a.width === b.width && a.height === b.height;
  }

  function watchYouTube() {
    const watch = document.querySelector("ytd-watch-flexy");
    const comments = watch?.querySelector("ytd-comments ytd-comment-thread-renderer")?.parentElement;
    const related = watch?.querySelector("#secondary yt-lockup-view-model")?.parentElement;
    if (!comments || !related) return;

    const continuation = "ytd-continuation-item-renderer";
    function column(feed: HTMLElement, tag: string) {
      const rows = [...feed.children];
      const loader = rows.pop();
      if (!loader?.matches(continuation) || rows.length < 2 || rows.some(row => row.localName !== tag)) return;

      const box = documentBox(feed);
      const cutoff = documentBox(loader).y;
      const boxes = rows.map(documentBox);
      if (box.width <= 0 || boxes.some(rect => rect.height <= 0 || rect.y + rect.height > cutoff + rounding)) return;

      return { feed, tag, rows, boxes, box, cutoff, end: box.y + box.height };
    }

    const left = column(comments, "ytd-comment-thread-renderer");
    const right = column(related, "yt-lockup-view-model");
    if (!left || !right || left.box.x + left.box.width > right.box.x) return;
    if (Math.round(Math.max(left.end, right.end)) !== initial.pageHeight) return;

    let replaced = false;
    function record(records: MutationRecord[]) {
      if (records.some(change => change.type !== "attributes" || change.oldValue !== null)) replaced = true;
    }

    const observer = new MutationObserver(record);
    drainMutations = () => record(observer.takeRecords());

    for (const { feed, rows, cutoff, box } of [left, right]) {
      override(feed, "clip-path", `inset(0 0 calc(100% - ${cutoff - box.y}px) 0)`);

      for (const row of rows) {
        observer.observe(row, {
          subtree: true, childList: true, characterData: true,
          attributeFilter: ["src", "srcset"], attributeOldValue: true,
        });
      }
    }

    undo.push(() => observer.disconnect());
    let extent = initial.pageHeight;

    return (height: number) => {
      if (replaced || height < extent) return false;
      let end = 0;

      for (const { feed, tag, rows, boxes, box, cutoff } of [left, right]) {
        const current = documentBox(feed);
        if (current.x !== box.x || Math.abs(current.y - box.y) >= rounding || current.width !== box.width) return false;
        if (rows.some((row, i) => row !== feed.children[i] || !sameRow(documentBox(row), boxes[i]!))) return false;

        const added = [...feed.children].slice(rows.length);
        if (added.at(-1)?.matches(continuation)) added.pop();
        if (current.height > box.height && !added.length) return false;
        if (added.some(row => row.localName !== tag || documentBox(row).y < cutoff - rounding)) return false;

        if (added.length) bounded = true;
        end = Math.max(end, current.y + current.height);
      }

      extent = height;

      return Math.round(end) === height;
    };
  }

  function watchTail() {
    const bottom = initial.pageHeight;
    const tail = [...document.querySelectorAll(":last-of-type")].find(element => {
      const previous = element.previousElementSibling;
      if (!previous || previous.localName !== element.localName) return false;

      const rect = element.getBoundingClientRect();

      return rect.height > 0 && Math.round(rect.bottom + scrollY) === bottom &&
        previous.getBoundingClientRect().bottom <= rect.top + rounding;
    });
    const feed = tail?.parentElement;
    if (!tail || !feed) return;

    const rows = [...feed.children].filter(row => row.localName === tail.localName);
    const boxes = rows.map(documentBox);
    const boundary = tail.getBoundingClientRect().bottom + scrollY;
    const explicit = feed.matches('[role="feed"]') || tail.matches("article, [role=article]");
    const appended: Element[] = [];
    const tag = tail.localName;
    let previous = feed.lastChild;
    let recycled = false;
    let valid = true;
    let extent = bottom;

    const record = (records: MutationRecord[], overlays = false) => {
      for (const change of records) {
        if (overlays && change.attributeName === "style" &&
            positioned.some(item => item.position === "fixed" && item.element === change.target)) continue;

        if (change.type !== "childList" || change.target !== feed || change.removedNodes.length ||
            change.previousSibling !== previous) {
          valid = false;

          if (explicit && (change.target === feed || rows.some(row => row.contains(change.target)))) recycled = true;

          continue;
        }

        for (const node of change.addedNodes) {
          if (!(node instanceof Element) || node.localName !== tag) {
            valid = false;

            continue;
          }

          appended.push(node);
          previous = node;
        }
      }
    };
    const mutations = new MutationObserver(records => record(records));
    mutations.observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
    drainMutations = overlays => record(mutations.takeRecords(), overlays);
    undo.push(() => mutations.disconnect());

    return (height: number) => {
      if (recycled || height < extent) return false;
      if (height === bottom && !explicit) return true;
      if (rows.some((row, i) => !sameRow(documentBox(row), boxes[i]!))) return false;
      if (height === bottom) return true;
      if (!valid || !appended.length) return false;

      let edge = boundary;

      for (const row of appended) {
        const rect = row.getBoundingClientRect();
        if (rect.top + scrollY < edge - rounding || rect.height <= 0) return false;

        for (const element of [row, ...row.querySelectorAll("*")]) {
          const child = element.getBoundingClientRect();
          if (element.shadowRoot || (element.getClientRects().length && child.top + scrollY < boundary - rounding) ||
              ["fixed", "sticky"].includes(getComputedStyle(element).position)) return false;
        }

        edge = rect.bottom + scrollY;
      }

      extent = height;

      bounded = true;

      return Math.round(edge) === height;
    };
  }

  function check(): Reply {
    drainMutations?.();
    const view = measure();
    const heightChanged = checkAppend
      ? !checkAppend(view.pageHeight)
      : Math.abs(view.pageHeight - initial.pageHeight) * view.dpr >= 0.5;

    const resized =
      view.width !== initial.width ||
      view.height !== initial.height ||
      heightChanged ||
      view.dpr !== initial.dpr ||
      visualViewport?.scale !== 1;
    const moved = view.y !== expectedY || scrollX !== origin.left ||
      view.crop?.x !== initial.crop?.x || view.crop?.y !== initial.crop?.y ||
      view.crop?.width !== initial.crop?.width || view.crop?.height !== initial.crop?.height ||
      (panel && (panel.scrollLeft !== panelOrigin?.left || scrollY !== origin.top));

    if (restored || document.hidden || resized || moved) {
      if (view.crop) {
        return { changed: true, error: "The panel moved or changed size. Wait for it to finish loading and try again." };
      }

      return { error: "The page moved or changed size. Wait for it to finish loading and try again." };
    }

    if (bounded) view.bounded = true;

    return view;
  }

  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

  async function restorePanel() {
    restore();

    if (!document.hidden) {
      await Promise.race([frame().then(frame), new Promise(resolve => setTimeout(resolve, 250))]);
    }
  }

  async function move(top: number): Promise<Reply> {
    const last = top + (initial.crop?.height ?? initial.height) >= initial.pageHeight;

    drainMutations?.();

    if (top > 0) {
      for (const hide of hideTop.splice(0)) hide();
    }

    if (last) {
      for (const show of showBottom) show();
    }

    drainMutations?.(true);

    if (transcript) {
      const offset = Math.min(top, initial.pageHeight - initial.crop!.height);
      const shift = transcript.offset - offset;
      transcript.element.style.setProperty("top", `${shift}px`, "important");
    } else if (panel && reversed) {
      panel.scrollTo({ top: last ? 0 : top - (panel.scrollHeight - panel.clientHeight), behavior: "instant" });
    } else if (last && top > 0 && checkAppend && root!.scrollHeight > initial.pageHeight) {
      window.scrollTo({ top: initial.pageHeight - root!.clientHeight, behavior: "instant" });
    } else {
      (panel ?? window).scrollTo({ top: last && top > 0 ? initial.pageHeight : top, behavior: "instant" });
    }

    expectedY = measure().y;

    await frame();

    const target = transcript?.element ?? panel ?? document;
    const loading = [...target.querySelectorAll("img")].filter(image => {
      if (image.complete) return false;

      const rect = image.getBoundingClientRect();

      return rect.bottom > 0 && rect.top < innerHeight;
    });

    await Promise.allSettled([document.fonts.ready, ...loading.map(image => image.decode())]);
    await frame();

    if (panel && !transcript && !reversed && top === 0 && panel.scrollTop > 0 &&
        panel.scrollTop === panelOrigin?.top && panel.scrollHeight === initial.pageHeight) {
      const stack = panel.firstElementChild;

      if (stack instanceof HTMLElement && panel.childElementCount === 1 &&
          Math.abs(stack.getBoundingClientRect().height - panel.scrollHeight) < 1) {
        prepareTranscript(stack, panel.scrollTop, panel.scrollHeight);

        return move(0);
      }
    }

    return check();
  }

  async function onCommand(command: Command): Promise<Reply> {
    clearTimeout(watchdog);

    if (command === "restore") {
      if (initial.crop) await restorePanel();
      else restore();

      return initial;
    }

    watchdog = window.setTimeout(restore, 6000);

    if (command === "check") return check();

    let timer: number | undefined;
    const timeout = new Promise<Reply>(resolve => {
      timer = window.setTimeout(() => resolve({ error: "The page is still loading. Try again in a moment." }), 2500);
    });

    try {
      return await Promise.race([move(command), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    override(root, "scroll-snap-type", "none");
    override(root, "overflow-anchor", "none");

    if (scrollable && root.clientWidth === innerWidth) {
      override(root, "scrollbar-width", "none");
    }

    inspect(document);

    if (deferred.length) {
      for (const element of deferred) override(element, "content-visibility", "visible");
    }

    const choices = prepareTarget();

    if (choices) {
      await restorePanel();

      if (!manual && choices.length === 1 && choices[0]?.child !== undefined) return wrapper(choices[0]);

      return { ...measure(), choices };
    }

    if (scrollable || panel || transcript) prepareOverlays();

    initial = measure();
    if (scrollable && !initial.crop && window === top && !hasShadow) {
      checkAppend = location.hostname === "www.youtube.com" && location.pathname === "/watch"
        ? watchYouTube()
        : watchTail();
    }
    addEventListener("pagehide", restore);
    document.addEventListener("visibilitychange", restore);
    chrome.runtime.onMessage.addListener(onCommand);
    watchdog = window.setTimeout(restore, 6000);

    return initial;
  } catch (error) {
    restore();

    return { error: error === missing ? missing : "Longshot can’t scroll this page." };
  }
}
