import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWorkspaceShortcuts } from "./useWorkspaceShortcuts";

const platform = vi.hoisted(() => ({ mac: false }));
vi.mock("../lib/git", () => ({
  get mac() {
    return platform.mac;
  },
}));

beforeEach(() => {
  platform.mac = false;
});
afterEach(() => vi.useRealTimers());

type Options = Parameters<typeof useWorkspaceShortcuts>[0];

function setup(overrides: Partial<Options> = {}) {
  const props: Options = {
    active: true,
    isEmpty: false,
    modalOpen: false,
    view: "changes",
    searchInput: { current: null },
    onDismiss: vi.fn(),
    onOpen: vi.fn(),
    onRefresh: vi.fn(),
    onFind: vi.fn(),
    onFilterFiles: vi.fn(),
    onCommit: vi.fn(),
    onSettings: vi.fn(),
    ...overrides,
  };
  return {
    props,
    ...renderHook(useWorkspaceShortcuts, { initialProps: props }),
  };
}

function press(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key,
    ctrlKey: !platform.mac,
    metaKey: platform.mac,
    cancelable: true,
    ...options,
  });
  fireEvent(window, event);
  return event;
}

it.each([false, true])("uses the platform modifier and honors consumed keys (mac: %s)", (mac) => {
  platform.mac = mac;
  const { props } = setup();
  press("Enter", { ctrlKey: mac, metaKey: !mac });
  press("Enter", { altKey: true });
  press("Enter", { shiftKey: true });
  const consumed = new KeyboardEvent("keydown", {
    key: "Enter",
    ctrlKey: !mac,
    metaKey: mac,
    cancelable: true,
  });
  consumed.preventDefault();
  fireEvent(window, consumed);
  expect(props.onCommit).not.toHaveBeenCalled();
  expect(press("Enter").defaultPrevented).toBe(true);
  expect(props.onCommit).toHaveBeenCalledOnce();
});

it.each([false, true])("ignores shortcuts and Escape while composing text (mac: %s)", (mac) => {
  platform.mac = mac;
  const { props } = setup();
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape", "o", "r", "f", ","])
      expect(press(key, composition).defaultPrevented).toBe(false);
  }
  for (const callback of [
    props.onCommit,
    props.onDismiss,
    props.onOpen,
    props.onRefresh,
    props.onFilterFiles,
    props.onSettings,
  ])
    expect(callback).not.toHaveBeenCalled();
  press("Enter");
  expect(props.onCommit).toHaveBeenCalledOnce();
});

it("lets a focused control consume Escape without dismissing workspace feedback", () => {
  const { props } = setup();
  const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  event.preventDefault();
  fireEvent(window, event);
  expect(props.onDismiss).not.toHaveBeenCalled();
  press("Escape");
  expect(props.onDismiss).toHaveBeenCalledOnce();
});

it("uses current callbacks and detaches shortcuts when inactive or unmounted", () => {
  const { props, rerender, unmount } = setup();
  const onCommit = vi.fn();
  rerender({ ...props, onCommit });
  press("Enter");
  expect(props.onCommit).not.toHaveBeenCalled();
  expect(onCommit).toHaveBeenCalledOnce();
  rerender({ ...props, onCommit, active: false });
  press("Enter");
  expect(onCommit).toHaveBeenCalledOnce();
  rerender({ ...props, onCommit });
  press("Enter");
  expect(onCommit).toHaveBeenCalledTimes(2);
  unmount();
  press("Enter");
  expect(onCommit).toHaveBeenCalledTimes(2);
});

it("blocks shortcuts behind workspace and app-level dialogs", () => {
  const { props, rerender } = setup({ modalOpen: true });
  for (const key of ["Enter", "o", "r", "Escape"]) press(key);
  rerender({ ...props, modalOpen: false });
  const dialog = render(<dialog open>About</dialog>);
  for (const key of ["Enter", "o", "r", "Escape"]) press(key);
  for (const callback of [props.onCommit, props.onOpen, props.onRefresh, props.onDismiss])
    expect(callback).not.toHaveBeenCalled();
  dialog.unmount();
  press("Escape");
  expect(props.onDismiss).toHaveBeenCalledOnce();
  press("Enter");
  expect(props.onCommit).toHaveBeenCalledOnce();
});

it("allows only opening a repository in an empty workspace", () => {
  const { props } = setup({ isEmpty: true });
  for (const key of ["r", "f", "Enter", ","]) expect(press(key).defaultPrevented).toBe(false);
  for (const callback of [props.onRefresh, props.onFind, props.onCommit, props.onSettings])
    expect(callback).not.toHaveBeenCalled();
  expect(press("o").defaultPrevented).toBe(true);
  expect(props.onOpen).toHaveBeenCalledOnce();
});

it("routes Find to the current view and keeps commit shortcuts in Changes", () => {
  vi.useFakeTimers();
  render(<input defaultValue="needle" />);
  const input = screen.getByRole<HTMLInputElement>("textbox");
  const { props, rerender } = setup({ searchInput: { current: input } });
  press("f");
  act(() => vi.runOnlyPendingTimers());
  expect(props.onFilterFiles).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(input);
  for (const view of ["history", "find"] as const) {
    input.blur();
    input.setSelectionRange(0, 0);
    rerender({ ...props, view });
    press("f");
    expect(document.activeElement).toBe(input);
    expect(input.selectionEnd).toBe(input.value.length);
    press("Enter");
  }
  expect(props.onCommit).not.toHaveBeenCalled();
  expect(props.onFind).not.toHaveBeenCalled();
  rerender({ ...props, view: "branches" });
  press("f");
  expect(props.onFind).toHaveBeenCalledOnce();
  rerender(props);
  press("f", { shiftKey: true });
  expect(props.onFind).toHaveBeenCalledTimes(2);
  press(",");
  expect(props.onSettings).toHaveBeenCalledOnce();
  press("r");
  expect(props.onRefresh).toHaveBeenCalledOnce();
});

it.each(
  ([false, true] as const).flatMap((mac) =>
    (
      ["activity", "conflictDrafts", "compare", "syncPreview", "reflog", "fileHistory"] as const
    ).map((view) => ({
      mac,
      view,
    })),
  ),
)("focuses the $view filter without leaving the view (mac: $mac)", ({ mac, view }) => {
  platform.mac = mac;
  render(<input type="search" defaultValue="retained query" />);
  const input = screen.getByRole<HTMLInputElement>("searchbox");
  const { props, rerender } = setup({ view, searchInput: { current: input } });
  const select = vi.spyOn(input, "select");
  for (const options of [
    { ctrlKey: mac, metaKey: !mac },
    { altKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ])
    expect(press("f", options).defaultPrevented).toBe(false);
  const consumed = new KeyboardEvent("keydown", {
    key: "f",
    ctrlKey: !mac,
    metaKey: mac,
    cancelable: true,
  });
  consumed.preventDefault();
  fireEvent(window, consumed);
  rerender({ ...props, active: false });
  expect(press("f").defaultPrevented).toBe(false);
  rerender({ ...props, modalOpen: true });
  expect(press("f").defaultPrevented).toBe(false);
  rerender(props);
  const dialog = render(<dialog open>Confirmation</dialog>);
  expect(press("f").defaultPrevented).toBe(false);
  dialog.unmount();
  expect(select).not.toHaveBeenCalled();
  expect(props.onFind).not.toHaveBeenCalled();

  expect(press("f").defaultPrevented).toBe(true);
  expect(document.activeElement === input).toBe(true);
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe(input.value.length);
  expect(input.value).toBe("retained query");
  expect(select).toHaveBeenCalledOnce();
  expect(props.onFind).not.toHaveBeenCalled();
  expect(props.onFilterFiles).not.toHaveBeenCalled();
  press("Enter");
  expect(props.onCommit).not.toHaveBeenCalled();
  press("f", { shiftKey: true });
  expect(props.onFind).toHaveBeenCalledOnce();
});

it("keeps an unfinished comparison open when its file filter is not available yet", () => {
  const { props } = setup({ view: "compare", searchInput: { current: null } });
  expect(press("f").defaultPrevented).toBe(true);
  expect(props.onFind).not.toHaveBeenCalled();
  expect(props.onFilterFiles).not.toHaveBeenCalled();
});
