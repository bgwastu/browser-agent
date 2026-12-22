import { cdp, evaluate, InterruptedError, TimeoutError, dragWaiters } from "./debugger.js";
import { pointer, sleep, staleRef } from "./control.js";
import {
  domClick,
  fieldKind,
  focusRef,
  isFocused,
  locateRef,
  readValue,
  scrollKey,
  selectOption,
  setValue,
} from "../page.js";
const INPUT_TIMEOUT_MS = 4_000;
/** Where a ref is, for a pointer action; it must take space on the page. */
async function located(tabId, ref, scroll = true) {
  const spot = await evaluate(tabId, locateRef, { ref, scroll });
  if (!spot.found) throw staleRef(ref);
  if (!spot.visible) {
    throw new Error(
      `Ref ${ref} takes no space on the page, so it cannot be clicked. Open what shows it (a menu, a tab, a section) and read again.`,
    );
  }
  return spot;
}
// ---------------------------------------------------------------- keys
const KEYS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { code: "Space", keyCode: 32, text: " ", key: " " },
};
/** The named keys by lower-case name, so "arrowdown" and "ArrowDown" both work. */
const NAMED_KEYS = new Map(Object.entries(KEYS).map(([name, spec]) => [name.toLowerCase(), spec]));
const MODIFIERS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
export function parseKey(combo) {
  const parts = combo
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  const keyName = parts.pop();
  if (keyName === undefined) throw new Error("key is empty.");
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part.toLowerCase()];
    if (bit === undefined) throw new Error(`Unknown modifier ${part}. Use ctrl, alt, shift or meta.`);
    modifiers |= bit;
  }
  const named = NAMED_KEYS.get(keyName.toLowerCase());
  let event;
  if (named !== undefined) {
    event = {
      key: named.key ?? named.code,
      code: named.code,
      windowsVirtualKeyCode: named.keyCode,
      ...(named.text ? { text: named.text } : {}),
    };
  } else if ([...keyName].length === 1) {
    const upper = keyName.toUpperCase();
    const isLetter = /[A-Z]/.test(upper);
    const isDigit = /[0-9]/.test(keyName);
    event = {
      key: keyName,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${keyName}` : "",
      windowsVirtualKeyCode: isLetter || isDigit ? upper.charCodeAt(0) : 0,
      ...(modifiers & (2 | 4) ? {} : { text: keyName }),
    };
  } else {
    throw new Error(
      `Unknown key ${keyName}. Use a single character or one of ${Object.keys(KEYS).join(", ")}.`,
    );
  }
  return { event, modifiers };
}
async function pressKey(tabId, combo) {
  const { event, modifiers } = parseKey(combo);
  if (modifiers === 0 && (await evaluate(tabId, scrollKey, event.key))) return;
  const send = (type) =>
    cdp(tabId, "Input.dispatchKeyEvent", { type, modifiers, ...event }, INPUT_TIMEOUT_MS);
  await releasing(
    () => send(event.text ? "keyDown" : "rawKeyDown"),
    () => send("keyUp"),
  );
}
/** Presses then releases, releasing even if the press was cut off, so no key or button stays down. */
async function releasing(press, release) {
  try {
    await press();
  } catch (error) {
    if (error instanceof InterruptedError) await release().catch(() => undefined);
    throw error;
  }
  await release();
}
function modifierBits(value) {
  let bits = 0;
  for (const part of (value ?? "")
    .split("+")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "")) {
    const bit = MODIFIERS[part];
    if (bit === undefined)
      throw new Error(`Unknown modifier ${part}. Use ctrl, alt, shift or meta, joined with +.`);
    bits |= bit;
  }
  return bits;
}
function mouse(tabId, type, point, extra = {}) {
  return cdp(tabId, "Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...extra }, INPUT_TIMEOUT_MS);
}
/** A trusted click (or double or triple click) at a viewport point. */
async function clickPoint(tabId, point, button, count, modifiers) {
  await mouse(tabId, "mouseMoved", point, { modifiers });
  for (let clickCount = 1; clickCount <= count; clickCount++) {
    await releasing(
      () => mouse(tabId, "mousePressed", point, { button, clickCount, modifiers }),
      () => mouse(tabId, "mouseReleased", point, { button, clickCount, modifiers }),
    );
  }
}
/** Presses at one point, moves to another and releases. HTML drag and drop is caught and replayed as drag events. */
async function dragPoints(tabId, from, to, modifiers) {
  await cdp(tabId, "Input.setInterceptDrags", { enabled: true }).catch(() => undefined);
  let dragData = null;
  dragWaiters.set(tabId, (data) => {
    dragData = data;
  });
  try {
    await mouse(tabId, "mouseMoved", from, { modifiers });
    await mouse(tabId, "mousePressed", from, { button: "left", clickCount: 1, modifiers });
    const steps = 12;
    for (let step = 1; step <= steps; step++) {
      const point = {
        x: from.x + ((to.x - from.x) * step) / steps,
        y: from.y + ((to.y - from.y) * step) / steps,
      };
      await mouse(tabId, "mouseMoved", point, { button: "left", buttons: 1, modifiers });
      if (dragData !== null) break;
      await sleep(16);
    }
    if (dragData !== null) {
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await cdp(
          tabId,
          "Input.dispatchDragEvent",
          { type, x: to.x, y: to.y, data: dragData, modifiers },
          INPUT_TIMEOUT_MS,
        );
      }
    }
    await mouse(tabId, "mouseReleased", to, { button: "left", clickCount: 1, modifiers });
  } catch (error) {
    if (error instanceof InterruptedError)
      await mouse(tabId, "mouseReleased", to, { button: "left", clickCount: 1, modifiers }).catch(() => {});
    throw error;
  } finally {
    dragWaiters.delete(tabId);
    await cdp(tabId, "Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
  }
}
async function clickRef(tabId, ref) {
  const spot = await located(tabId, ref);
  let route = "trusted";
  await pointer(tabId, { x: spot.x, y: spot.y }, { click: true });
  const point = { x: spot.x, y: spot.y };
  const button = (type) => mouse(tabId, type, point, { button: "left", clickCount: 1 });
  try {
    try {
      await mouse(tabId, "mouseMoved", point);
      await releasing(
        () => button("mousePressed"),
        () => button("mouseReleased"),
      );
    } catch (error) {
      if (!(error instanceof TimeoutError)) throw error;
      route = "dom";
      if (!(await evaluate(tabId, domClick, ref))) throw staleRef(ref);
    }
  } catch (error) {
    if (!(error instanceof InterruptedError)) throw error;
    // A text field that now has focus got the click.
    const field = await evaluate(tabId, fieldKind, ref);
    if (field.kind !== "text" || !(await evaluate(tabId, isFocused, ref))) throw error;
  }
  return { route, ...(spot.covered !== null ? { covered_by: spot.covered } : {}) };
}
async function typeInto(tabId, ref, text) {
  const focused = await evaluate(tabId, focusRef, { ref, replace: true });
  if (!focused.found) throw staleRef(ref);
  if (!focused.editable) throw new Error(`Ref ${ref} is not a text field. Click it or pick another ref.`);
  const before = await evaluate(tabId, readValue, ref);
  let route = "trusted";
  try {
    if (text !== "") await cdp(tabId, "Input.insertText", { text }, INPUT_TIMEOUT_MS);
    else await pressKey(tabId, "Backspace");
  } catch (error) {
    // Cut off or unanswered: the value read back below says whether it landed.
    if (!(error instanceof TimeoutError || error instanceof InterruptedError)) throw error;
    if (error instanceof TimeoutError) route = "dom";
  }
  let after = await evaluate(tabId, readValue, ref);
  if (route === "trusted" && text !== "" && after.value === before.value) route = "dom";
  if (route === "dom") {
    let cut;
    try {
      await evaluate(tabId, setValue, { ref, text, replace: true });
    } catch (error) {
      if (!(error instanceof InterruptedError)) throw error;
      cut = error;
    }
    after = await evaluate(tabId, readValue, ref);
    if (cut && after.value !== text) throw cut;
  }
  return { route, value: after.value.slice(0, 500) };
}
async function chooseOption(tabId, ref, option) {
  const result = await evaluate(tabId, selectOption, { ref, option });
  if (!result.found) throw staleRef(ref);
  if (result.chosen === null) {
    throw new Error(
      result.options.length > 0
        ? `No option of ${ref} matches ${JSON.stringify(option)}. Options: ${result.options.slice(0, 40).join(" | ")}`
        : `Ref ${ref} is not a <select>. For a custom dropdown, click it and then click the option.`,
    );
  }
  return result.chosen;
}
/** Fills one field the way its kind takes a value. */
async function fillField(tabId, ref, value) {
  const field = await evaluate(tabId, fieldKind, ref);
  if (!field.found) throw staleRef(ref);
  if (field.kind === "check") {
    const wanted = value === true || value === "true" || value === "on";
    if (!wanted && value !== false && value !== "false" && value !== "off")
      throw new Error(`Ref ${ref} is a checkbox or switch: pass true or false.`);
    if (field.checked !== wanted) await clickRef(tabId, ref);
    return wanted ? "checked" : "unchecked";
  }
  if (typeof value !== "string") throw new Error(`Ref ${ref} takes text: pass a string.`);
  if (field.kind === "select") return chooseOption(tabId, ref, value);
  if (field.kind === "text") return (await typeInto(tabId, ref, value)).value;
  throw new Error(
    `Ref ${ref} is not a form field${field.kind === "file" ? " you can fill (it is a file input)" : ""}. Click it with click instead.`,
  );
}

export { located, pressKey, modifierBits, mouse, clickPoint, dragPoints, clickRef, fillField };
