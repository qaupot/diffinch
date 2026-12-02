import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";
import HistoryTable from "./HistoryTable";
import PaneDivider from "./PaneDivider";
import SidebarDivider from "./SidebarDivider";
import { useWorkspaceShortcuts } from "./workspace/useWorkspaceShortcuts";

const platform = vi.hoisted(() => ({ mac: false }));
vi.mock("./lib/git", () => ({
  get mac() {
    return platform.mac;
  },
}));

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

const kinds = ["width", "height", "sidebar", "columns"] as const;
type Kind = (typeof kinds)[number];

function openDivider(kind: Kind) {
  const onResize = vi.fn();
  const savedKey = "diffinch.graphColumns:/repo";
  const saved = "[80,120,300,100,140]";
  localStorage.setItem(savedKey, saved);
  const { container } = render(
    <div>
      {kind === "columns" ? (
        <HistoryTable path="/repo" id="history-table" graphWidth={80}>
          Rows
        </HistoryTable>
      ) : kind === "sidebar" ? (
        <div>
          <SidebarDivider controls="sidebar" onResize={onResize} />
        </div>
      ) : (
        <>
          <div />
          <PaneDivider controls="pane" label="Pane size" title="Resize" onResize={onResize} />
        </>
      )}
    </div>,
  );
  const handle = screen.getAllByRole("separator")[0];
  const layout = container.firstElementChild! as HTMLDivElement;
  vi.spyOn(layout, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 800));
  Object.defineProperty(layout, "clientWidth", { value: 740 });
  for (const [name, value] of Object.entries({
    "--pane-axis": kind,
    "--pane-min-size": "100",
    "--review-min-size": "200",
    "--sidebar-min-width": "100",
    "--sidebar-max-width": "600",
    "--workspace-min-width": "200",
  }))
    layout.style.setProperty(name, value);
  if (kind === "columns") {
    Array.from(layout.firstElementChild!.firstElementChild!.children).forEach((cell, index) => {
      vi.spyOn(cell, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, [80, 120, 300, 100, 140][index], 28),
      );
    });
  } else {
    vi.spyOn(layout.firstElementChild!, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 300, 300),
    );
  }
  handle.focus();
  return {
    handle,
    layout,
    onResize,
    assertUnchanged() {
      expect(onResize).not.toHaveBeenCalled();
      expect(localStorage.getItem(savedKey)).toBe(saved);
      expect(document.activeElement === handle).toBe(true);
    },
  };
}

it.each(kinds)("keeps workspace commit shortcuts available on the %s divider", (kind) => {
  const { handle, assertUnchanged } = openDivider(kind);
  const onCommit = vi.fn();
  renderHook(() =>
    useWorkspaceShortcuts({
      active: true,
      isEmpty: false,
      modalOpen: false,
      view: kind === "columns" ? "history" : "changes",
      changesVisible: true,
      searchInput: { current: null },
      onDismiss: vi.fn(),
      onOpen: vi.fn(),
      onRefresh: vi.fn(),
      onFind: vi.fn(),
      onFilterFiles: vi.fn(),
      onCommit,
      onSettings: vi.fn(),
    }),
  );
  for (const mac of [false, true]) {
    platform.mac = mac;
    fireEvent.keyDown(handle, { key: "Enter", ctrlKey: !mac, metaKey: mac });
  }
  expect(onCommit).toHaveBeenCalledTimes(2);
  assertUnchanged();
});

it.each(kinds)("leaves modified, composing and consumed keys alone on the %s divider", (kind) => {
  const { handle, assertUnchanged } = openDivider(kind);
  for (const options of [
    { ctrlKey: true },
    { metaKey: true },
    { altKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ]) {
    for (const key of ["Enter", "Home", "End", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      });
      fireEvent(handle, event);
      expect(event.defaultPrevented).toBe(false);
    }
  }
  const consumed = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  consumed.preventDefault();
  fireEvent(handle, consumed);
  assertUnchanged();
});

it.each(kinds)("retains ordinary, larger-step and reset keys on the %s divider", (kind) => {
  const { handle, onResize } = openDivider(kind);
  const key = kind === "height" ? "ArrowDown" : "ArrowRight";
  fireEvent.keyDown(handle, { key });
  if (kind === "columns")
    expect(localStorage.getItem("diffinch.graphColumns:/repo")).toBe("[90,110,100,100,140]");
  else expect(onResize.mock.calls[0][0]).toBe(310);
  fireEvent.keyDown(handle, { key, shiftKey: true });
  if (kind === "columns")
    expect(localStorage.getItem("diffinch.graphColumns:/repo")).toBe("[120,80,100,100,140]");
  else expect(onResize.mock.calls[1][0]).toBe(340);
  fireEvent.keyDown(handle, { key: "Enter" });
  if (kind === "columns") expect(localStorage.getItem("diffinch.graphColumns:/repo")).toBeNull();
  else expect(onResize.mock.lastCall?.[0]).toBeNull();
});

it.each(kinds)("ends a pointer drag when Enter resets the %s divider", (kind) => {
  const { handle, layout, onResize } = openDivider(kind);
  let captured = false;
  handle.setPointerCapture = () => {
    captured = true;
  };
  handle.hasPointerCapture = () => captured;
  handle.releasePointerCapture = () => {
    captured = false;
  };
  fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 20, clientY: 20 });
  const preview = kind === "sidebar" ? "--sidebar-preview-width" : `--pane-preview-${kind}`;
  if (kind !== "columns") expect(layout.style.getPropertyValue(preview)).toBe("320px");
  fireEvent.keyDown(handle, { key: "Enter" });
  expect(captured).toBe(false);
  expect(layout.style.getPropertyValue(preview)).toBe("");
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 40, clientY: 40 });
  fireEvent.pointerUp(handle, { pointerId: 1, clientX: 40, clientY: 40 });
  expect(layout.style.getPropertyValue(preview)).toBe("");
  if (kind === "columns") {
    expect(localStorage.getItem("diffinch.graphColumns:/repo")).toBeNull();
    expect((layout.firstElementChild as HTMLDivElement).style.gridTemplateColumns).toBe("");
  } else {
    expect(onResize).toHaveBeenCalledOnce();
    expect(onResize.mock.lastCall?.[0]).toBeNull();
  }
});
