import type { KeyboardEvent as ReactKeyboardEvent } from "react";

/** WebKit versions with out-of-order composition events need the legacy 229 guard. */
export function isComposing(event: Pick<KeyboardEvent, "isComposing" | "keyCode">) {
  return event.isComposing || event.keyCode === 229;
}

/** Resolve navigation against the whole list, including rows outside the viewport. */
export function listNavigationIndex(key: string, index: number, count: number, pageSize: number) {
  if (!count) return null;
  switch (key.toLowerCase()) {
    case "home":
      return 0;
    case "end":
      return count - 1;
    case "arrowup":
    case "pageup":
      return index < 0
        ? count - 1
        : Math.max(0, index - (key.toLowerCase() === "pageup" ? pageSize : 1));
    case "arrowdown":
    case "pagedown":
      return index < 0
        ? 0
        : Math.min(count - 1, index + (key.toLowerCase() === "pagedown" ? pageSize : 1));
    default:
      return null;
  }
}
/** Move through a fully rendered, variable-height button list, optionally without activation. */
export function navigateButtonList(
  event: ReactKeyboardEvent<HTMLButtonElement>,
  selector: string,
  options: { container?: HTMLElement | null; activate?: boolean } = {},
) {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    isComposing(event.nativeEvent)
  )
    return;
  const current = event.currentTarget;
  const list = options.container ?? current.parentElement;
  if (!list) return;
  const buttons = [...list.querySelectorAll<HTMLButtonElement>(selector)];
  const index = buttons.indexOf(current);
  if (index < 0) return;
  const key = event.key.toLowerCase();
  let pageSize = 1;
  if (key === "pageup" || key === "pagedown") {
    const start = current.getBoundingClientRect().top;
    const end = start + (key === "pagedown" ? list.clientHeight : -list.clientHeight);
    pageSize = Math.max(
      1,
      buttons.filter((button) => {
        const top = button.getBoundingClientRect().top;
        return key === "pagedown" ? top >= start && top < end : top < start && top >= end;
      }).length,
    );
  }
  const next = listNavigationIndex(key, index, buttons.length, pageSize);
  if (next === null) return;
  event.preventDefault();
  const button = buttons[next];
  button.focus();
  // A boundary key must not reset the already-selected entry's Diff options.
  if (
    options.activate !== false &&
    (button !== current || button.getAttribute("aria-pressed") !== "true")
  )
    button.click();
}
