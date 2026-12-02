import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

let PopupMenu: (typeof import("./PopupMenu"))["default"];
let shown = new WeakSet<HTMLElement>();
const originalMatches = HTMLElement.prototype.matches;
const properties = ["popover", "showPopover", "hidePopover"] as const;
const descriptors = properties.map((key) =>
  Object.getOwnPropertyDescriptor(HTMLElement.prototype, key),
);

beforeAll(async () => {
  Object.defineProperties(HTMLElement.prototype, {
    popover: { configurable: true, value: "auto" },
    showPopover: {
      configurable: true,
      value(this: HTMLElement) {
        shown.add(this);
        this.style.display = "block";
      },
    },
    hidePopover: {
      configurable: true,
      value(this: HTMLElement) {
        shown.delete(this);
        this.style.display = "none";
      },
    },
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  PopupMenu = (await import("./PopupMenu")).default;
});

beforeEach(() => {
  shown = new WeakSet();
  vi.spyOn(HTMLElement.prototype, "matches").mockImplementation(function (
    this: HTMLElement,
    selector,
  ) {
    return selector === ":popover-open" ? shown.has(this) : originalMatches.call(this, selector);
  });
});

afterAll(() => {
  properties.forEach((key, index) => {
    const descriptor = descriptors[index];
    if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, key);
  });
});

function toggle(panel: HTMLElement, next: "open" | "closed") {
  const event = new Event("toggle");
  Object.defineProperty(event, "newState", { value: next });
  fireEvent(panel, event);
}

function setup() {
  const changes = vi.fn();
  const action = vi.fn();
  function Harness() {
    const [menu, setMenu] = useState<string | null>(null);
    return (
      <>
        <input aria-label="Outside control" />
        {["Find", "Git actions"].map((name) => (
          <PopupMenu
            key={name}
            open={menu === name}
            onOpenChange={(open) => {
              changes(name, open);
              setMenu(open ? name : null);
            }}
            label={name}
            trigger={name}
          >
            <button onClick={() => action(name)}>Run {name}</button>
          </PopupMenu>
        ))}
      </>
    );
  }
  render(<Harness />);
  function controls(name: string) {
    const button = screen.getByRole("button", { name });
    const panel = document.getElementById(button.getAttribute("aria-controls")!)!;
    const item = panel.querySelector("button")!;
    return { button, panel, item };
  }
  return { changes, action, controls };
}

it.each([
  ["Find", "Git actions"],
  ["Git actions", "Find"],
])("keeps %s's delayed close notification from dismissing the new %s menu", (old, next) => {
  const { changes, action, controls } = setup();
  const previous = controls(old);
  const current = controls(next);
  fireEvent.click(previous.button);
  toggle(previous.panel, "open");
  fireEvent.click(current.button);
  fireEvent.keyDown(current.button, { key: "ArrowDown" });
  expect(shown.has(current.panel)).toBe(true);
  expect(current.button.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement === current.item).toBe(true);
  changes.mockClear();
  toggle(previous.panel, "closed");
  expect(shown.has(current.panel)).toBe(true);
  expect(current.button.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement === current.item).toBe(true);
  expect(changes).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(current.item);
  expect(action).toHaveBeenCalledExactlyOnceWith(next);
  expect(shown.has(current.panel)).toBe(false);
});

it("ignores native acknowledgements of a controlled open and Escape close", () => {
  const { changes, controls } = setup();
  const { button, panel, item } = controls("Find");
  fireEvent.click(button);
  expect(changes).toHaveBeenCalledExactlyOnceWith("Find", true);
  toggle(panel, "open");
  expect(changes).toHaveBeenCalledExactlyOnceWith("Find", true);
  changes.mockClear();
  fireEvent.keyDown(item, { key: "Escape" });
  expect(changes).toHaveBeenCalledExactlyOnceWith("Find", false);
  expect(document.activeElement === button).toBe(true);
  toggle(panel, "closed");
  expect(changes).toHaveBeenCalledExactlyOnceWith("Find", false);
});

it("still follows native opening and dismissal when they change the controlled state", () => {
  const { changes, controls, action } = setup();
  const { button, panel, item } = controls("Find");
  panel.showPopover();
  toggle(panel, "open");
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(changes).toHaveBeenCalledExactlyOnceWith("Find", true);
  act(() => item.focus());
  changes.mockClear();
  panel.hidePopover();
  toggle(panel, "closed");
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(changes).toHaveBeenCalledExactlyOnceWith("Find", false);
  expect(action).not.toHaveBeenCalled();
});

it.each(["open", "closed"] as const)(
  "ignores an obsolete native %s event after the popover has already changed again",
  (obsolete) => {
    const { changes, action, controls } = setup();
    const { button, panel, item } = controls("Find");
    fireEvent.click(button);
    fireEvent.keyDown(item, { key: "Escape" });
    if (obsolete === "closed") fireEvent.click(button);
    const open = obsolete === "closed";
    changes.mockClear();
    toggle(panel, obsolete);
    expect(shown.has(panel)).toBe(open);
    expect(button.getAttribute("aria-expanded")).toBe(String(open));
    expect(changes).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  },
);
