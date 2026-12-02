import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";
import ContextMenuRow from "./ContextMenuRow";

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

function setup() {
  const action = vi.fn();
  render(
    <>
      <input aria-label="Other control" />
      <div data-testid="root">
        <div data-testid="scroll">
          <ContextMenuRow
            className="row"
            disabled={false}
            actionLabel="Discard file"
            onAction={action}
          >
            <button>Select file</button>
          </ContextMenuRow>
        </div>
      </div>
    </>,
  );
  const trigger = screen.getByRole("button", { name: "Select file" });
  const root = screen.getByTestId("root");
  const scroll = screen.getByTestId("scroll");
  function open() {
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ContextMenu" });
    return screen.getByRole("menuitem", { name: "Discard file" });
  }
  return { action, trigger, root, scroll, open };
}

it.each(["scroll", "resize"])(
  "restores the row when %s dismisses the focused menu without executing its action",
  (event) => {
    const { action, trigger, scroll, open } = setup();
    const item = open();
    expect(document.activeElement === item).toBe(true);
    if (event === "scroll") fireEvent.scroll(scroll);
    else fireEvent.resize(window);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement === trigger).toBe(true);
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(["scroll", "resize"])(
  "does not restore row focus on %s after an intentional blur",
  (event) => {
    const { action, scroll, open } = setup();
    open().blur();
    if (event === "scroll") fireEvent.scroll(scroll);
    else fireEvent.resize(window);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement === document.body).toBe(true);
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(["pointerdown", "focus"])(
  "preserves another control's %s while dismissing the menu",
  (event) => {
    const { action, trigger, open } = setup();
    open();
    const input = screen.getByRole("textbox", { name: "Other control" });
    if (event === "pointerdown") {
      fireEvent.pointerDown(input);
      expect(document.activeElement === trigger).toBe(false);
    }
    act(() => input.focus());
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement === input).toBe(true);
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(["hidden", "inert", "aria-hidden"])(
  "dismisses the portal when its original row becomes %s and does not reopen it on return",
  async (attribute) => {
    const { action, trigger, root, open } = setup();
    const item = open();
    await act(async () => root.setAttribute(attribute, attribute === "aria-hidden" ? "true" : ""));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(item.isConnected).toBe(false);
    expect(document.activeElement === trigger).toBe(false);
    await act(async () => root.removeAttribute(attribute));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(open());
    expect(action).toHaveBeenCalledExactlyOnceWith();
    expect(document.activeElement === trigger).toBe(true);
  },
);

it.each(["hidden", "inert", "aria-hidden"])(
  "does not open a portal from a row inside a %s ancestor",
  (attribute) => {
    const { action, trigger, root } = setup();
    root.setAttribute(attribute, attribute === "aria-hidden" ? "true" : "");
    fireEvent.contextMenu(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(action).not.toHaveBeenCalled();
  },
);
