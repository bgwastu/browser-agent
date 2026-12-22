/**
 * Functions that run inside a page, in the extension's isolated world. Each is
 * serialized with Function.prototype.toString, so it must not reference
 * anything outside its own body except helpers explicitly injected by driver/debugger.js.
 */
/**
 * Removes other extensions' frames. Chrome refuses the debugger on a tab holding
 * one, such as a password manager's menu, so this runs only once it has refused.
 */
export function evictFrames() {
  const own = chrome.runtime.getURL("");
  const roots = [document];
  for (const root of roots) {
    for (const element of root.querySelectorAll("*")) {
      // Extensions usually hide their frames in closed shadow roots.
      const shadow = element instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(element) : null;
      if (shadow) roots.push(shadow);
      if (!/^(IFRAME|FRAME|EMBED|OBJECT)$/.test(element.tagName)) continue;
      const url = String(element.src || element.data || "");
      if (url.startsWith("chrome-extension://") && !url.startsWith(own)) element.remove();
    }
  }
}
/** The document, every open shadow root and every same-origin frame's document in it, the document first. */
export function pageRoots() {
  const roots = [document];
  for (const root of roots) {
    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (element.shadowRoot !== null) roots.push(element.shadowRoot);
      if (element.tagName === "IFRAME" || element.tagName === "FRAME") {
        let inner = null;
        try {
          inner = element.contentDocument;
        } catch {
          // Another site's frame: not reachable from this page.
        }
        if (inner !== null) roots.push(inner);
      }
    }
  }
  return roots;
}
/** The element carrying a snapshot ref, in the document, an open shadow root or a same-origin frame. */
export function findRef(ref) {
  const selector = `[data-agent-ref="${CSS.escape(ref)}"]`;
  for (const root of pageRoots()) {
    const found = root.querySelector(selector);
    if (found !== null) return found;
  }
  return null;
}
/**
 * What scrolls the page: the document, or, on apps that keep the window still and
 * scroll a panel instead (LinkedIn, Gmail, many dashboards), the biggest visible panel that scrolls.
 */
export function mainScroller() {
  const root = document.scrollingElement ?? document.documentElement;
  if (root.scrollHeight - root.clientHeight > 1) return root;
  let best = root;
  let bestArea = 0;
  for (const element of Array.from(document.querySelectorAll("*"))) {
    if (element.scrollHeight - element.clientHeight <= 50) continue;
    if (!/(auto|scroll|overlay)/.test(getComputedStyle(element).overflowY)) continue;
    const box = element.getBoundingClientRect();
    const area =
      Math.max(0, Math.min(box.right, innerWidth) - Math.max(box.left, 0)) *
      Math.max(0, Math.min(box.bottom, innerHeight) - Math.max(box.top, 0));
    if (area > bestArea) {
      best = element;
      bestArea = area;
    }
  }
  return best;
}
/**
 * A scroll key when nothing editable has focus, on a page whose window does not scroll: keys go to
 * the focused element, so the browser would scroll nothing. Scrolls the main panel; false when the
 * browser's own handling is right.
 */
export function scrollKey(key) {
  const active = document.activeElement;
  if (active !== null && active !== document.body && active !== document.documentElement) {
    if (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return false;
  }
  const scroller = mainScroller();
  if (scroller === (document.scrollingElement ?? document.documentElement)) return false;
  const page = scroller.clientHeight * 0.85;
  const deltas = { PageDown: page, PageUp: -page, ArrowDown: 40, ArrowUp: -40, " ": page };
  if (key === "End") scroller.scrollTop = scroller.scrollHeight;
  else if (key === "Home") scroller.scrollTop = 0;
  else if (deltas[key] !== undefined) scroller.scrollTop += deltas[key];
  else return false;
  return true;
}
/** Scrolls the ref into view and returns its center in the tab's viewport, in CSS pixels. */
export function locateRef(arg) {
  const ref = typeof arg === "string" ? arg : arg.ref;
  const element = findRef(ref);
  if (element === null) return { found: false, visible: false, x: 0, y: 0, covered: null };
  if (typeof arg === "string" || arg.scroll)
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const rect = element.getBoundingClientRect();
  let x = rect.left + rect.width / 2;
  let y = rect.top + rect.height / 2;
  let hit = element.ownerDocument.elementFromPoint(x, y);
  // elementFromPoint stops at a shadow host: look inside for what is really there.
  const seen = new Set();
  while (hit?.shadowRoot && !seen.has(hit)) {
    seen.add(hit);
    hit = hit.shadowRoot.elementFromPoint(x, y) ?? hit;
  }
  /** Whether `node` shows inside `outer`, across shadow roots and slots. */
  const holds = (outer, node) => {
    for (; node; node = node.assignedSlot ?? node.parentNode ?? node.host) if (node === outer) return true;
    return false;
  };
  const covered =
    hit === null || holds(element, hit) || holds(hit, element)
      ? null
      : `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ""}`;
  // Inside same-origin frames, add each frame's offset to reach the tab's viewport.
  let view = element.ownerDocument.defaultView;
  while (view !== null && view !== window && view.frameElement !== null) {
    const frame = view.frameElement;
    const box = frame.getBoundingClientRect();
    x += box.left + frame.clientLeft;
    y += box.top + frame.clientTop;
    view = view.parent;
  }
  return { found: true, visible: rect.width > 0 && rect.height > 0, x, y, covered };
}
/** What a screenshot captures: the visible viewport, or a ref's box (scrolled into view, a little padded) within it. */
export function shotArea(ref) {
  const PADDING = 8;
  const element = ref === null ? null : findRef(ref);
  if (ref !== null && element === null)
    return { found: false, devicePixelRatio: 1, x: 0, y: 0, width: 0, height: 0 };
  element?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  const view = window.visualViewport;
  const left = view?.offsetLeft ?? 0;
  const top = view?.offsetTop ?? 0;
  const width = view?.width ?? document.documentElement.clientWidth;
  const height = view?.height ?? document.documentElement.clientHeight;
  const devicePixelRatio = window.devicePixelRatio || 1;
  if (element === null)
    return { found: true, devicePixelRatio, x: scrollX + left, y: scrollY + top, width, height };
  const rect = element.getBoundingClientRect();
  let x = rect.left;
  let y = rect.top;
  // Inside same-origin frames, add each frame's offset to reach the tab's viewport.
  let frameView = element.ownerDocument.defaultView;
  while (frameView !== null && frameView !== window && frameView.frameElement !== null) {
    const frame = frameView.frameElement;
    const box = frame.getBoundingClientRect();
    x += box.left + frame.clientLeft;
    y += box.top + frame.clientTop;
    frameView = frameView.parent;
  }
  const x1 = Math.max(left, x - PADDING);
  const y1 = Math.max(top, y - PADDING);
  const x2 = Math.min(left + width, x + rect.width + PADDING);
  const y2 = Math.min(top + height, y + rect.height + PADDING);
  const empty = rect.width <= 0 || rect.height <= 0 || x2 <= x1 || y2 <= y1;
  return {
    found: true,
    devicePixelRatio,
    x: scrollX + x1,
    y: scrollY + y1,
    width: empty ? 0 : x2 - x1,
    height: empty ? 0 : y2 - y1,
  };
}
/** Clicks through the DOM; the fallback when trusted input is unavailable. */
export function domClick(ref) {
  const element = findRef(ref);
  if (element === null) return false;
  element.focus();
  element.click();
  return true;
}
/** Focuses an editable ref, selecting its content when `replace` is set. */
export function focusRef(args) {
  const element = findRef(args.ref);
  if (element === null) return { found: false, editable: false };
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  element.focus();
  const field = element;
  const isField = element.tagName === "INPUT" || element.tagName === "TEXTAREA";
  if (!isField && !element.isContentEditable) return { found: true, editable: false };
  if (args.replace) {
    if (isField) {
      field.select();
    } else {
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(element);
      const selection = element.ownerDocument.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  } else if (isField) {
    const end = field.value.length;
    try {
      field.setSelectionRange(end, end);
    } catch {
      // Some input types (email, number) do not support selection ranges.
    }
  }
  return { found: true, editable: true };
}
/** Whether the ref has focus, which is all a click on a text field is for. */
export function isFocused(ref) {
  const element = findRef(ref);
  return element !== null && element.getRootNode().activeElement === element;
}
/** The field's current value. */
export function readValue(ref) {
  const element = findRef(ref);
  if (element === null) return { found: false, value: "" };
  const value =
    element.tagName === "INPUT" || element.tagName === "TEXTAREA" ? element.value : element.innerText;
  return { found: true, value };
}
/** Sets a field's value the way a framework sees typing; the fallback when Input.insertText is unavailable. */
export function setValue(args) {
  const element = findRef(args.ref);
  if (element === null) return false;
  if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") {
    const field = element;
    // The field's own realm: a frame has its own HTMLInputElement.
    const realm = element.ownerDocument.defaultView ?? window;
    const prototype =
      element.tagName === "INPUT" ? realm.HTMLInputElement.prototype : realm.HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    const next = args.replace ? args.text : field.value + args.text;
    if (setter !== undefined) setter.call(field, next);
    else field.value = next;
  } else if (element.isContentEditable) {
    element.innerText = args.replace ? args.text : element.innerText + args.text;
  } else {
    return false;
  }
  element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: args.text }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}
/** Chooses an option of a <select> by its value or visible text. */
export function selectOption(args) {
  const element = findRef(args.ref);
  if (element === null || element.tagName !== "SELECT")
    return { found: element !== null, chosen: null, options: [] };
  const select = element;
  const options = Array.from(select.options);
  const wanted = args.option.trim().toLowerCase();
  const match =
    options.find((option) => option.value === args.option) ??
    options.find((option) => option.text.trim().toLowerCase() === wanted) ??
    options.find((option) => option.text.trim().toLowerCase().includes(wanted));
  if (match === undefined)
    return { found: true, chosen: null, options: options.map((option) => option.text.trim()) };
  select.value = match.value;
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
  return { found: true, chosen: match.text.trim(), options: [] };
}
/** What filling a ref means: choosing an option, ticking a box, or typing. */
export function fieldKind(ref) {
  const element = findRef(ref);
  if (element === null) return { found: false, kind: "other", checked: false };
  const input = element;
  if (element.tagName === "SELECT") return { found: true, kind: "select", checked: false };
  if (element.tagName === "INPUT" && (input.type === "checkbox" || input.type === "radio")) {
    return { found: true, kind: "check", checked: input.checked };
  }
  if (element.tagName === "INPUT" && input.type === "file")
    return { found: true, kind: "file", checked: false };
  const role = element.getAttribute("role");
  if (role === "checkbox" || role === "switch" || role === "radio" || role === "menuitemcheckbox") {
    return { found: true, kind: "check", checked: element.getAttribute("aria-checked") === "true" };
  }
  if (element.tagName === "TEXTAREA" || element.tagName === "INPUT" || element.isContentEditable) {
    return { found: true, kind: "text", checked: false };
  }
  return { found: true, kind: "other", checked: false };
}
/** What is at a viewport point (CSS px), for reporting what a click at coordinates hit. */
export function pointAt(point) {
  let doc = document;
  let x = point.x;
  let y = point.y;
  let hit = doc.elementFromPoint(x, y);
  // Into same-origin frames.
  while (hit !== null && (hit.tagName === "IFRAME" || hit.tagName === "FRAME")) {
    let inner = null;
    try {
      inner = hit.contentDocument;
    } catch {
      break;
    }
    if (inner === null) break;
    const box = hit.getBoundingClientRect();
    x -= box.left + hit.clientLeft;
    y -= box.top + hit.clientTop;
    doc = inner;
    hit = doc.elementFromPoint(x, y);
  }
  if (hit === null) return null;
  const target = hit.closest("[data-agent-ref]");
  const text = (target ?? hit).innerText?.replace(/\s+/g, " ").trim().slice(0, 80) ?? "";
  const label =
    (target ?? hit).getAttribute("aria-label") ??
    (hit.getAttribute("alt") || null) ??
    (hit.tagName === "IMG" ? (hit.src.split("/").pop()?.split("?")[0] ?? null) : null);
  const tag = hit.tagName.toLowerCase();
  return `${target !== null ? `[${target.getAttribute("data-agent-ref")}] ` : ""}<${tag}${hit.id ? `#${hit.id}` : ""}> ${JSON.stringify(label ?? text)}`;
}
/** Gives files to a file input (as if picked), or drops them on any other element. */
export function putFiles(args) {
  const element = findRef(args.ref);
  if (element === null) return { found: false, input: false, names: [] };
  const transfer = new DataTransfer();
  for (const file of args.files) {
    const bytes = Uint8Array.from(atob(file.data), (char) => char.charCodeAt(0));
    transfer.items.add(new File([bytes], file.name, { type: file.type, lastModified: Date.now() }));
  }
  const names = Array.from(transfer.files).map((file) => file.name);
  if (element.tagName === "INPUT" && element.type === "file") {
    const input = element;
    input.files = transfer.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { found: true, input: true, names };
  }
  element.scrollIntoView({ block: "center", behavior: "instant" });
  const rect = element.getBoundingClientRect();
  const at = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
  for (const type of ["dragenter", "dragover", "drop"]) {
    element.dispatchEvent(
      new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, ...at }),
    );
  }
  return { found: true, input: false, names };
}
