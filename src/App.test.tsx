import { useMemo, type ComponentProps } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import App from "./App";
import { snapshot } from "./test/fixtures";
import type RepositoryWorkspace from "./workspace/RepositoryWorkspace";

const { closeTab, fieldKey, submit, setSession, appExit, events, session } = vi.hoisted(() => ({
  closeTab: vi.fn(),
  fieldKey: vi.fn(),
  submit: vi.fn(),
  setSession: vi.fn(),
  appExit: vi.fn(),
  events: new Map<string, () => void>(),
  session: { paths: ["/repository"], activePath: "/repository" },
}));
vi.mock("./lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/git")>();
  return { ...actual, native: true, git: { ...actual.git, appExit } };
});
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, listener: () => void) => {
    events.set(name, listener);
    return () => events.delete(name);
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTheme: vi.fn().mockResolvedValue(undefined) }),
}));
beforeEach(() => {
  events.clear();
  appExit.mockResolvedValue(undefined);
  session.paths = ["/repository"];
  session.activePath = "/repository";
});
vi.mock("./workspace/useRepositorySession", () => ({
  useRepositorySession: () => {
    const paths = session.paths;
    return {
      tabs: useMemo(() => paths.map((path) => ({ snapshot: snapshot(path) })), [paths]),
      activePath: session.activePath,
      setSession,
      restoreError: null,
      dismissRestoreError: vi.fn(),
      recents: [],
      acceptRepo: vi.fn(),
      closeTab,
      reorderTab: vi.fn(),
      forgetWorktree: vi.fn(),
    };
  },
}));
vi.mock("./workspace/RepositoryWorkspace", () => ({
  default: (props: ComponentProps<typeof RepositoryWorkspace>) => (
    <div role="region" aria-label="Workspace" hidden={!props.active}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <input aria-label="Composition field" onKeyDown={fieldKey} />
        <button type="submit">Submit field</button>
      </form>
      <button onClick={() => props.onChangeCount?.(props.tab, 2)}>Change files</button>
      <button onClick={() => props.onChangeCount?.(props.tab, 0)}>Clear changes</button>
      <button onClick={() => props.onUnsavedChange?.(props.tab.snapshot.path, true)}>
        Edit conflict
      </button>
      <button onClick={() => props.onUnsavedChange?.(props.tab.snapshot.path, false)}>
        Resolve conflict
      </button>
      <button onClick={() => props.onOperationChange?.(props.tab.snapshot.path, true)}>
        Start operation
      </button>
      <button onClick={() => props.onOperationChange?.(props.tab.snapshot.path, false)}>
        Finish operation
      </button>
    </div>
  ),
}));
beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
it("keeps each tab's latest change count across selection and resets it when reopened", () => {
  session.paths = ["/repository", "/other"];
  const { rerender } = render(<App />);
  const tab = () =>
    screen
      .getAllByRole("button", { name: "repository" })
      .find((button) => button.title.startsWith("/repository\n"))!;
  fireEvent.click(screen.getByRole("button", { name: "Change files" }));
  expect(tab().getAttribute("aria-description")).toContain("2 files changed");
  session.activePath = "/other";
  rerender(<App />);
  expect(tab().getAttribute("aria-pressed")).toBe("false");
  expect(tab().querySelector(".tab-change-count")?.textContent).toBe("2");
  fireEvent.click(screen.getByRole("button", { name: "Clear changes" }));
  expect(tab().querySelector(".tab-change-count")?.textContent).toBe("2");
  session.paths = ["/other"];
  rerender(<App />);
  session.paths = ["/other", "/repository"];
  rerender(<App />);
  expect(tab().querySelector(".tab-change-count")).toBeNull();
});
it("keeps composition keys inside the input and prevents implicit form submission", () => {
  render(<App />);
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Composition field" });
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "한글 입력" } });
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    expect(fireEvent.keyDown(input, { key: "Enter", ...composition })).toBe(false);
    expect(fireEvent.keyDown(input, { key: "Escape", ...composition })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "f", ctrlKey: true, ...composition })).toBe(true);
  }
  expect(fieldKey).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(input.value).toBe("한글 입력");
  fireEvent.compositionEnd(input);
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
  expect(fieldKey).toHaveBeenCalledOnce();
  fireEvent.submit(input.closest("form")!);
  expect(submit).toHaveBeenCalledOnce();
});
it("guards tab closure while conflict edits are unsaved, and cancels or confirms explicitly", () => {
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Edit conflict" }));
  fireEvent.click(screen.getByRole("button", { name: "Close repository" }));
  expect(closeTab).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close repository" }));
  const dialog = within(
    screen.getByRole("dialog", {
      description:
        "Closing this tab discards its commit message and conflict drafts kept in memory. /repository",
    }),
  );
  expect(
    dialog.getByRole("heading", { name: "Discard unsaved edits and close this tab?" }),
  ).toBeTruthy();
  expect(dialog.getByText("/repository")).toBeTruthy();
  expect(dialog.getAllByRole("button", { name: "Close" })).toHaveLength(1);
  fireEvent.click(dialog.getByRole("button", { name: "Discard edits and close tab" }));
  expect(closeTab).toHaveBeenCalledExactlyOnceWith("/repository");
  expect(appExit).not.toHaveBeenCalledWith({ kind: "confirm" });
});

it("distinguishes quitting all tabs from closing one tab when native quit arrives", async () => {
  render(<App />);
  await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "enable" }));
  fireEvent.click(screen.getByRole("button", { name: "Edit conflict" }));
  fireEvent.click(screen.getByRole("button", { name: "Close repository" }));
  expect(screen.getByRole("button", { name: "Discard edits and close tab" })).toBeTruthy();
  act(() => events.get("request-exit")!());
  const dialog = within(
    screen.getByRole("dialog", {
      description:
        "Quitting discards commit messages and conflict drafts kept in memory in all open tabs.",
    }),
  );
  expect(dialog.getByRole("heading", { name: "Discard unsaved edits and quit?" })).toBeTruthy();
  expect(dialog.getByText(/all open tabs/)).toBeTruthy();
  expect(dialog.queryByText("/repository")).toBeNull();
  expect(dialog.queryByRole("button", { name: "Discard edits and close tab" })).toBeNull();
  expect(appExit).not.toHaveBeenCalledWith({ kind: "confirm" });
  fireEvent.click(dialog.getByRole("button", { name: "Discard edits and quit" }));
  await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "confirm" }));
  expect(closeTab).not.toHaveBeenCalled();
});

it("identifies the inactive tab being closed with its unmodified full path", () => {
  const path = "/workspace/한글 [draft] #1\n repo";
  session.paths.push(path);
  session.activePath = path;
  const { rerender } = render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Edit conflict" }));
  session.activePath = "/repository";
  rerender(<App />);
  fireEvent.click(
    screen.getByTitle((_title, element) => element?.getAttribute("title") === `Close ${path}`),
  );
  const dialog = within(screen.getByRole("dialog"));
  expect(
    dialog.getByText(
      (_text, element) => element?.tagName === "CODE" && element.textContent === path,
    ),
  ).toBeTruthy();
  expect(dialog.queryByText("/repository")).toBeNull();
  expect(closeTab).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Discard edits and close tab" }));
  expect(closeTab).toHaveBeenCalledExactlyOnceWith(path);
  expect(appExit).not.toHaveBeenCalledWith({ kind: "confirm" });
});

it.each([
  ["ko", "편집 내용 버리고 종료", "닫기"],
  ["ja", "編集を破棄して終了", "閉じる"],
])("keeps destructive quit distinct from dismissal in %s", async (locale, quit, dismiss) => {
  localStorage.setItem("diffinch.language", locale);
  render(<App />);
  await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "enable" }));
  fireEvent.click(screen.getByRole("button", { name: "Edit conflict" }));
  act(() => events.get("request-exit")!());
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getAllByRole("button", { name: dismiss })).toHaveLength(1);
  fireEvent.click(dialog.getByRole("button", { name: quit }));
  await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "confirm" }));
  expect(closeTab).not.toHaveBeenCalled();
});

it.each(["dismiss", "escape", "keep editing"])(
  "keeps native quit protection when cancelling through %s",
  async (method) => {
    render(<App />);
    await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "enable" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit conflict" }));
    act(() => events.get("request-exit")!());
    const dialog = screen.getByRole("dialog");
    if (method === "escape") fireEvent(dialog, new Event("cancel", { cancelable: true }));
    else
      fireEvent.click(
        within(dialog).getByRole("button", {
          name: method === "dismiss" ? "Close" : "Keep editing",
        }),
      );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(closeTab).not.toHaveBeenCalled();
    expect(appExit).not.toHaveBeenCalledWith({ kind: "confirm" });
    act(() => events.get("request-exit")!());
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(appExit).not.toHaveBeenCalledWith({ kind: "confirm" });
  },
);
it("closes a tab without a prompt after its conflict draft is cleared", () => {
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Edit conflict" }));
  fireEvent.click(screen.getByRole("button", { name: "Resolve conflict" }));
  fireEvent.click(screen.getByRole("button", { name: "Close repository" }));
  expect(closeTab).toHaveBeenCalledExactlyOnceWith("/repository");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps running work accessible and restores the unsaved-edit prompt after it finishes", () => {
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Edit conflict" }));
  fireEvent.click(screen.getByRole("button", { name: "Start operation" }));
  fireEvent.click(screen.getByRole("button", { name: "Close repository" }));
  expect(closeTab).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("A Git operation is still running");
  expect(setSession).toHaveBeenCalledOnce();
  expect(setSession.mock.calls[0][0]({ activePath: "/other", tabs: [] })).toEqual({
    activePath: "/repository",
    tabs: [],
  });
  fireEvent.click(screen.getByRole("button", { name: "Finish operation" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(closeTab).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close repository" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(closeTab).not.toHaveBeenCalled();
});

it("preserves the tab bar DOM, keyboard focus and scroll position when switching workspaces", () => {
  session.paths = ["/repository", "/other"];
  const { rerender, container } = render(<App />);
  const list = container.querySelector<HTMLDivElement>(".repository-tab-list")!;
  const other = list.querySelectorAll<HTMLButtonElement>(".tab-select")[1];
  other.focus();
  list.scrollLeft = 47;
  session.activePath = "/other";
  rerender(<App />);
  expect(container.querySelector(".repository-tab-list")).toBe(list);
  expect(document.activeElement).toBe(other);
  expect(list.scrollLeft).toBe(47);
});
