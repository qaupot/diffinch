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
