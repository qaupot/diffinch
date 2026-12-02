import {
  act,
  createEvent,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { beforeAll, expect, it, vi } from "vitest";
import DiffView from "./DiffView";
import { mac } from "./lib/git";
import { deferred } from "./test/fixtures";
import { useWorkspaceShortcuts } from "./workspace/useWorkspaceShortcuts";

beforeAll(() => {
  HTMLElement.prototype.scrollTo = function (options?: number | ScrollToOptions, y?: number) {
    this.scrollTop = typeof options === "number" ? (y ?? 0) : (options?.top ?? this.scrollTop);
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

const text =
  "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1,3 +1,3 @@\n-first needle\n-second needle\n-third needle\n+first needle changed\n+second needle changed\n+third needle changed\n";
const scrollablePatch =
  text.replace("@@ -1,3 +1,3 @@", "@@ -1,1003 +1,1003 @@") + " context\n".repeat(1000);

it.each([false, true])(
  "reserves width for offscreen wide text without changing search, copying, or line staging (split: %s)",
  async (split) => {
    const line = "\t한글日本語Ａ⌚😀".repeat(100);
    const patch =
      "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1,1001 +1,1001 @@\n" +
      " context\n".repeat(1000) +
      `-old\n+${line}\n`;
    const action = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { container, search, next } = setup({
      split,
      action,
      selection: { kind: "file", id: "notes", staged: false },
      diff: { text: patch, truncated: false, hunkToken: "wide-text" },
    });
    const contents = container.querySelector<HTMLElement>(".virtual-patch")!;
    const width = contents.style.minWidth;
    expect(width).toContain(`${split ? 4000 : 2000}ch`);
    expect(container.querySelector(".insert code")).toBeNull();
    fireEvent.change(search, { target: { value: "日本語" } });
    next();
    expect(contents.style.minWidth).toBe(width);
    expect(container.querySelector(".insert code")?.textContent).toBe(line);
    expect(container.querySelector(".insert .diff-match")?.textContent).toBe("日本語");
    fireEvent.click(screen.getByRole("button", { name: "Select added line 1,001" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
    await screen.findByText("Diff copied");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(patch);
    fireEvent.click(screen.getByRole("button", { name: "Stage 1 selected" }));
    expect(action).toHaveBeenCalledExactlyOnceWith({
      kind: "hunk",
      id: "notes",
      staged: false,
      index: 0,
      token: "wide-text",
      page: 0,
      lines: [1001],
    });
  },
);

it.each(["Select deleted line 1", "Stage hunk"])(
  "keeps focus in the Diff when the focused %s scrolls out of the virtual window",
  (control) => {
    const action = vi.fn();
    const { props, scroll, search } = setup({
      action,
      selection: { kind: "file", id: "notes", staged: false },
      diff: { text: scrollablePatch, truncated: false, hunkToken: "reviewed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Select added line 1" }));
    const focused = screen.getByRole("button", { name: control });
    focused.focus();
    scroll.scrollTop = 2800;
    fireEvent.scroll(scroll);
    expect(focused.isConnected).toBe(false);
    expect(document.activeElement === scroll).toBe(true);
    expect(scroll.scrollTop).toBe(2800);
    expect(search.value).toBe("needle");
    expect(screen.getByRole("button", { name: "Stage 1 selected" })).toBeTruthy();
    expect(action).not.toHaveBeenCalled();
    expect(props.loadMore).not.toHaveBeenCalled();
    fireEvent.keyDown(scroll, { key: "f", metaKey: mac, ctrlKey: !mac });
    expect(document.activeElement === search).toBe(true);
  },
);

it.each(["search", "toolbar", "document"] as const)(
  "does not reclaim Diff focus after the user moves it to %s",
  (destination) => {
    const { scroll, search } = setup({
      action: vi.fn(),
      selection: { kind: "file", id: "notes", staged: false },
      diff: { text: scrollablePatch, truncated: false, hunkToken: "reviewed" },
    });
    const picker = screen.getByRole("button", { name: "Select deleted line 1" });
    picker.focus();
    if (destination === "search") search.focus();
    else if (destination === "toolbar") screen.getByRole("button", { name: "Copy diff" }).focus();
    else picker.blur();
    const intended = document.activeElement;
    scroll.scrollTop = 2800;
    fireEvent.scroll(scroll);
    expect(picker.isConnected).toBe(false);
    expect(document.activeElement === intended).toBe(true);
  },
);

it.each(["hidden", "inert", "aria-hidden"])(
  "does not focus a Diff inside a %s container",
  (attribute) => {
    const { container, scroll } = setup({
      action: vi.fn(),
      selection: { kind: "file", id: "notes", staged: false },
      diff: { text: scrollablePatch, truncated: false, hunkToken: "reviewed" },
    });
    const picker = screen.getByRole("button", { name: "Select deleted line 1" });
    picker.focus();
    container.setAttribute(attribute, attribute === "aria-hidden" ? "true" : "");
    scroll.scrollTop = 2800;
    fireEvent.scroll(scroll);
    expect(picker.isConnected).toBe(false);
    expect(document.activeElement === document.body).toBe(true);
  },
);

it("does not recover Diff focus while a dialog is open", () => {
  const { scroll } = setup({
    action: vi.fn(),
    selection: { kind: "file", id: "notes", staged: false },
    diff: { text: scrollablePatch, truncated: false, hunkToken: "reviewed" },
  });
  const picker = screen.getByRole("button", { name: "Select deleted line 1" });
  picker.focus();
  render(
    <dialog open aria-label="Review confirmation">
      <button>Continue</button>
    </dialog>,
  );
  scroll.scrollTop = 2800;
  fireEvent.scroll(scroll);
  expect(picker.isConnected).toBe(false);
  expect(document.activeElement === document.body).toBe(true);
});

it("does not restore focus from a replaced patch", () => {
  const { props, rerender } = setup({
    action: vi.fn(),
    selection: { kind: "file", id: "notes", staged: false },
    diff: { text, truncated: false, hunkToken: "reviewed" },
  });
  const picker = screen.getByRole("button", { name: "Select deleted line 1" });
  picker.focus();
  rerender(<DiffView {...props} diff={{ text: "", truncated: false, hunkToken: null }} />);
  expect(picker.isConnected).toBe(false);
  expect(document.activeElement === document.body).toBe(true);
});

it.each(["pending", "error"] as const)(
  "returns focus to the retained Diff when %s removes line-picking controls",
  (state) => {
    const action = vi.fn();
    const { props, rerender, scroll } = setup({
      action,
      selection: { kind: "file", id: "notes", staged: false },
      diff: { text, truncated: false, hunkToken: "reviewed" },
    });
    const picker = screen.getByRole("button", { name: "Select deleted line 1" });
    picker.focus();
    rerender(
      <DiffView
        {...props}
        pending={state === "pending"}
        error={state === "error" ? { key: "operationInterrupted" } : null}
      />,
    );
    expect(picker.isConnected).toBe(false);
    expect(document.activeElement === scroll).toBe(true);
    expect(action).not.toHaveBeenCalled();
  },
);

it.each([
  { split: false, staged: false },
  { split: true, staged: false },
  { split: false, staged: true },
  { split: true, staged: true },
])(
  "distinguishes added and deleted line controls and their source text (split: $split, staged: $staged)",
  ({ split, staged }) => {
    const action = vi.fn();
    setup({
      split,
      selection: { kind: "file", id: "notes", staged },
      diff: { text, truncated: false, hunkToken: "reviewed" },
      action,
    });
    const added = screen.getByRole("button", {
      name: "Select added line 1",
      description: "first needle changed",
    });
    const deleted = screen.getByRole("button", {
      name: "Select deleted line 1",
      description: "first needle",
    });
    expect(added.getAttribute("aria-pressed")).toBe("false");
    expect(deleted.getAttribute("aria-pressed")).toBe("false");
    added.focus();
    expect(document.activeElement).toBe(added);
    fireEvent.click(added);
    const command = staged ? "Unstage" : "Stage";
    fireEvent.click(screen.getByRole("button", { name: `${command} 1 selected` }));
    expect(action).toHaveBeenLastCalledWith({
      kind: "hunk",
      id: "notes",
      staged,
      index: 0,
      token: "reviewed",
      page: 0,
      lines: [3],
    });
    expect(added.getAttribute("aria-pressed")).toBe("true");
    expect(deleted.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(deleted);
    fireEvent.click(screen.getByRole("button", { name: `${command} 2 selected` }));
    expect(action).toHaveBeenLastCalledWith(expect.objectContaining({ lines: [3, 0] }));
    fireEvent.click(added);
    fireEvent.click(screen.getByRole("button", { name: `${command} 1 selected` }));
    expect(action).toHaveBeenLastCalledWith(expect.objectContaining({ lines: [0] }));
    expect(added.getAttribute("aria-pressed")).toBe("false");
    expect(deleted.getAttribute("aria-pressed")).toBe("true");
  },
);

it.each([
  { split: false, staged: false },
  { split: true, staged: true },
])(
  "clears offscreen line picks while preserving the review and keyboard focus (split: $split, staged: $staged)",
  ({ split, staged }) => {
    const action = vi.fn();
    const setContext = vi.fn();
    const longPatch =
      text.replace("@@ -1,3 +1,3 @@", "@@ -1,1003 +1,1003 @@") + " context\n".repeat(1000);
    const { props, container, scroll, search } = setup({
      split,
      action,
      context: "10",
      setContext,
      selection: { kind: "file", id: "notes", staged },
      diff: { text: longPatch, truncated: false, hunkToken: "reviewed" },
    });
    expect(screen.queryByRole("button", { name: "Clear line selection" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Select deleted line 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Select added line 1" }));
    const matchCase = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Match case in diff",
    });
    fireEvent.click(matchCase);
    scroll.scrollTop = 2800;
    fireEvent.scroll(scroll);
    expect(screen.queryByRole("button", { name: "Select deleted line 1" })).toBeNull();
    const clear = screen.getByRole("button", { name: "Clear line selection" });
    clear.focus();
    fireEvent.click(clear);
    expect(document.activeElement).toBe(scroll);
    expect(scroll.scrollTop).toBe(2800);
    expect(search.value).toBe("needle");
    expect(matchCase.checked).toBe(true);
    expect(screen.queryByRole("button", { name: /(?:Stage|Unstage).*selected/ })).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(setContext).not.toHaveBeenCalled();
    expect(props.setSplit).not.toHaveBeenCalled();
    expect(props.loadMore).not.toHaveBeenCalled();
    scroll.scrollTop = 0;
    fireEvent.scroll(scroll);
    expect(container.querySelectorAll(".diff-line-selected").length).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Select deleted line 2" }));
    fireEvent.click(
      screen.getByRole("button", { name: `${staged ? "Unstage" : "Stage"} 1 selected` }),
    );
    expect(action).toHaveBeenCalledExactlyOnceWith({
      kind: "hunk",
      id: "notes",
      staged,
      index: 0,
      token: "reviewed",
      page: 0,
      context: "10",
      lines: [1],
    });
  },
);

it.each(
  [false, true].flatMap((staged) =>
    (["hunk", "lines"] as const).map((command) => ({ staged, command })),
  ),
)(
  "preserves keyboard review through $command staging and retries (staged: $staged)",
  ({ staged, command }) => {
    const action = vi.fn();
    const setContext = vi.fn();
    const { props, rerender, scroll, search } = setup({
      action,
      setContext,
      context: "10",
      page: 1,
      selection: { kind: "file", id: "notes", staged },
      diff: { text: scrollablePatch, truncated: false, hunkToken: "reviewed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Select added line 1" }));
    const label = `${staged ? "Unstage" : "Stage"} ${command === "hunk" ? "hunk" : "1 selected"}`;
    const button = screen.getByRole("button", { name: label });
    button.focus();
    scroll.scrollTop = 28;
    fireEvent.scroll(scroll);
    fireEvent.click(button);
    expect(document.activeElement === scroll).toBe(true);
    expect(scroll.scrollTop).toBe(28);
    const request = {
      kind: "hunk",
      id: "notes",
      staged,
      index: 0,
      token: "reviewed",
      page: 1,
      context: "10",
      ...(command === "lines" ? { lines: [3] } : {}),
    };
    expect(action).toHaveBeenCalledExactlyOnceWith(request);

    rerender(<DiffView {...props} busy />);
    expect(document.activeElement === scroll).toBe(true);
    // An unsuccessful mutation keeps the reviewed patch and picks for a retry.
    rerender(<DiffView {...props} />);
    expect(document.activeElement === scroll).toBe(true);
    expect(scroll.scrollTop).toBe(28);
    expect(
      screen.getByRole("button", { name: "Select added line 1" }).getAttribute("aria-pressed"),
    ).toBe("true");
    const retry = screen.getByRole("button", { name: label });
    retry.focus();
    fireEvent.click(retry);
    expect(document.activeElement === scroll).toBe(true);
    expect(action).toHaveBeenCalledTimes(2);
    expect(action).toHaveBeenLastCalledWith(request);

    if (staged) search.focus();
    rerender(<DiffView {...props} busy pending />);
    rerender(<DiffView {...props} diff={{ text: "", truncated: false, hunkToken: null }} />);
    expect(retry.isConnected).toBe(false);
    expect(document.activeElement === (staged ? search : scroll)).toBe(true);
    expect(search.value).toBe("needle");
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("10");
    expect(props.loadMore).not.toHaveBeenCalled();
    expect(setContext).not.toHaveBeenCalled();
    expect(props.setSplit).not.toHaveBeenCalled();
  },
);

it.each(["busy", "pending", "error"] as const)(
  "can clear local line picks while %s blocks staging, without restoring them afterward",
  (state) => {
    const action = vi.fn();
    const { props, rerender, container, scroll, search } = setup({
      selection: { kind: "file", id: "notes", staged: false },
      action,
      diff: { text, truncated: false, hunkToken: "reviewed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Select deleted line 1" }));
    rerender(
      <DiffView
        {...props}
        busy={state === "busy"}
        pending={state === "pending"}
        error={state === "error" ? { key: "operationInterrupted" } : null}
      />,
    );
    search.focus();
    for (const name of ["Stage 1 selected", "Stage hunk"]) {
      const button = screen.getByRole<HTMLButtonElement>("button", { name });
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
      expect(document.activeElement === search).toBe(true);
      expect(action).not.toHaveBeenCalled();
    }
    fireEvent.click(screen.getByRole("button", { name: "Clear line selection" }));
    expect(document.activeElement).toBe(scroll);
    expect(container.querySelectorAll(".diff-line-selected").length).toBe(0);
    rerender(<DiffView {...props} />);
    expect(screen.queryByRole("button", { name: /Stage.*selected/ })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Select deleted line 1" }).getAttribute("aria-pressed"),
    ).toBe("false");
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(
  (["loadMore", "retry"] as const).flatMap((command) =>
    (["contents", "search"] as const).map((destination) => ({ command, destination })),
  ),
)(
  "preserves keyboard review through $command and leaves later $destination focus intact",
  ({ command, destination }) => {
    const loadMore = vi.fn();
    const onRetry = vi.fn();
    const action = vi.fn();
    const setContext = vi.fn();
    const { props, rerender, scroll, search } = setup({
      loadMore,
      onRetry,
      action,
      setContext,
      context: "10",
      diff: { text: scrollablePatch, truncated: command === "loadMore", hunkToken: null },
      error: command === "retry" ? { key: "operationInterrupted" } : null,
    });
    const button = screen.getByRole("button", {
      name: command === "loadMore" ? "Load more diff" : "Retry",
    });
    button.focus();
    scroll.scrollTop = 2800;
    fireEvent.scroll(scroll);
    fireEvent.click(button);
    expect(command === "loadMore" ? loadMore : onRetry).toHaveBeenCalledTimes(1);
    const pending = { ...props, pending: true, error: null, page: command === "loadMore" ? 1 : 0 };
    rerender(<DiffView {...pending} />);
    expect(document.activeElement === scroll).toBe(true);
    expect(scroll.scrollTop).toBe(2800);
    if (destination === "search") search.focus();
    rerender(
      <DiffView
        {...pending}
        pending={false}
        diff={{ text: scrollablePatch, truncated: false, hunkToken: null }}
      />,
    );
    expect(button.isConnected).toBe(false);
    expect(document.activeElement === (destination === "search" ? search : scroll)).toBe(true);
    expect(scroll.scrollTop).toBe(2800);
    expect(search.value).toBe("needle");
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("10");
    expect(action).not.toHaveBeenCalled();
    expect(setContext).not.toHaveBeenCalled();
    expect(props.setSplit).not.toHaveBeenCalled();
    expect(command === "loadMore" ? onRetry : loadMore).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "copies the complete loaded patch beyond virtual rows (split: %s)",
  async (split) => {
    const original =
      "diff --git a/notes.txt b/notes.txt\nindex 1234567..abcdef0 100644\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1,1000 @@\n-before\r\n" +
      Array.from({ length: 999 }, (_, index) => `+줄 ${index}\tneedle\r\n`).join("") +
      "+마지막\tneedle\n\\ No newline at end of file\n";
    const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
    vi.spyOn(window, "navigator", "get").mockReturnValue(
      Object.create(navigator, { clipboard: { value: { writeText } } }),
    );
    const action = vi.fn();
    const { props, container, scroll, search } = setup({
      split,
      action,
      diff: { text: original, truncated: false, hunkToken: null },
    });
    scroll.scrollTop = 2800;
    fireEvent.scroll(scroll);
    expect(container.querySelectorAll(".virtual-diff-row").length).toBeLessThan(50);
    expect(screen.queryByText("마지막")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
    // Start the write in the click, using the source instead of rendered text.
    expect(writeText).toHaveBeenCalledExactlyOnceWith(original);
    expect(await screen.findByText("Diff copied")).toBeTruthy();
    expect(scroll.scrollTop).toBe(2800);
    expect(search.value).toBe("needle");
    expect(action).not.toHaveBeenCalled();
    expect(props.loadMore).not.toHaveBeenCalled();
  },
);

it("labels copied truncated content as partial and copies the expanded response after loading", async () => {
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  vi.spyOn(window, "navigator", "get").mockReturnValue(
    Object.create(navigator, { clipboard: { value: { writeText } } }),
  );
  const { props, rerender } = setup({ diff: { text, truncated: true, hunkToken: null } });
  const button = screen.getByRole("button", { name: "Copy loaded diff" });
  expect(button.title).toContain("only the loaded portion");
  fireEvent.click(button);
  expect(await screen.findByText("Loaded portion copied. This diff is truncated.")).toBeTruthy();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
  expect(props.loadMore).not.toHaveBeenCalled();
  const expanded =
    text + "diff --git a/empty.txt b/empty.txt\nnew file mode 100644\nindex 0000000..e69de29\n";
  rerender(
    <DiffView {...props} page={1} diff={{ text: expanded, truncated: false, hunkToken: null }} />,
  );
  expect(screen.queryByText("Loaded portion copied. This diff is truncated.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
  expect(await screen.findByText("Diff copied")).toBeTruthy();
  expect(writeText).toHaveBeenLastCalledWith(expanded);
});

it("blocks copying unavailable or unsettled diffs and lets clipboard failures be retried", async () => {
  const writeText = vi
    .fn<Clipboard["writeText"]>()
    .mockRejectedValueOnce(new Error("Clipboard denied"))
    .mockResolvedValue(undefined);
  vi.spyOn(window, "navigator", "get").mockReturnValue(
    Object.create(navigator, { clipboard: { value: { writeText } } }),
  );
  const { props, rerender } = setup();
  for (const state of [
    { pending: true },
    { busy: true },
    { error: { key: "operationInterrupted" as const } },
    { diff: null },
    { diff: { text: "", truncated: false, hunkToken: null } },
  ]) {
    rerender(<DiffView {...props} {...state} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Copy diff" });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
  }
  expect(writeText).not.toHaveBeenCalled();
  rerender(<DiffView {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Clipboard denied");
  fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(await screen.findByText("Diff copied")).toBeTruthy();
  expect(writeText).toHaveBeenCalledTimes(2);
});

it("keeps copy feedback scoped to the latest attempt and reviewed diff", async () => {
  const older = deferred<void>();
  const latest = deferred<void>();
  const writeText = vi
    .fn<Clipboard["writeText"]>()
    .mockReturnValueOnce(older.promise)
    .mockReturnValueOnce(latest.promise);
  vi.spyOn(window, "navigator", "get").mockReturnValue(
    Object.create(navigator, { clipboard: { value: { writeText } } }),
  );
  const { props, rerender, unmount } = setup({
    selection: { kind: "file", id: "notes", staged: false },
  });
  fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
  fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
  await act(async () => latest.resolve());
  await act(async () => older.reject(new Error("Old clipboard failure")));
  expect(screen.getByText("Diff copied")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  // Rendering preferences do not change the copied patch.
  rerender(<DiffView {...props} split />);
  expect(screen.getByText("Diff copied")).toBeTruthy();
  for (const state of [
    { selection: { kind: "file" as const, id: "notes", staged: true } },
    { diff: { ...props.diff!, text: text.replaceAll("needle", "changed") } },
    { parent: 2 },
    { context: "10" as const },
    { ignoreWhitespace: true },
    { pending: true },
  ]) {
    rerender(<DiffView {...props} />);
    const obsolete = deferred<void>();
    writeText.mockReturnValueOnce(obsolete.promise);
    fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
    rerender(<DiffView {...props} {...state} />);
    await act(async () => obsolete.resolve());
    expect(screen.queryByText("Diff copied")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  }
  rerender(<DiffView {...props} />);
  const abandoned = deferred<void>();
  writeText.mockReturnValueOnce(abandoned.promise);
  fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
  unmount();
  await act(async () => abandoned.reject(new Error("Closed preview")));
});

it("offers retries for unavailable previews while respecting pending reads and workspace operations", () => {
  const onRetry = vi.fn();
  const { props, rerender } = setup({ onRetry });
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  for (const error of [
    "imageTooLarge",
    "imagePreviewLimit",
    "imageUnsupported",
    "lfsImageMissing",
    "imageUnavailable",
  ] as const) {
    const unavailable = {
      ...props,
      diff: {
        ...props.diff!,
        images: [
          {
            path: "image.svg",
            originalPath: null,
            before: { dataUrl: null, size: null, error },
            after: null,
          },
        ],
      },
    };
    rerender(<DiffView {...unavailable} />);
    if (error === "lfsImageMissing" || error === "imageUnavailable") {
      const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Retry" });
      expect(retry.disabled).toBe(false);
      for (const state of [{ pending: true }, { busy: true }]) {
        rerender(<DiffView {...unavailable} {...state} />);
        expect(retry.disabled).toBe(true);
        fireEvent.click(retry);
      }
      expect(onRetry).not.toHaveBeenCalled();
    } else expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  }
  rerender(<DiffView {...props} error={{ key: "operationInterrupted" }} />);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(onRetry).toHaveBeenCalledTimes(1);
  rerender(<DiffView {...props} error={{ key: "operationInterrupted" }} onRetry={undefined} />);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it.each(["text mode", "other file", "loading", "failed read"])(
  "retains image scale and background after temporarily showing %s",
  (transition) => {
    const stored = vi.spyOn(Storage.prototype, "setItem");
    const { props, rerender, container } = setup();
    const imageProps: ComponentProps<typeof DiffView> = {
      ...props,
      title: "image.svg",
      diff: {
        ...props.diff!,
        images: [
          {
            path: "image.svg",
            originalPath: null,
            before: null,
            after: {
              dataUrl: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900"/>')}`,
              size: 120,
              error: null,
            },
          },
        ],
      },
    };
    rerender(<DiffView {...imageProps} />);
    const fileView = () => within(screen.getByRole("group", { name: "File view" }));
    expect(fileView().getByRole("button", { name: "Images (1)", pressed: true })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "Image background" }), {
      target: { value: "dark" },
    });
    fireEvent.click(screen.getByRole("button", { name: "100%" }));
    const image = screen.getByRole("img", { name: "image.svg after changes" });
    if (transition === "text mode") {
      fireEvent.click(fileView().getByRole("button", { name: "Text diff" }));
      expect(fileView().getByRole("button", { name: "Text diff", pressed: true })).toBeTruthy();
      expect(screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" }).value).toBe(
        "needle",
      );
    } else if (transition === "other file") {
      rerender(
        <DiffView {...props} selection={{ kind: "file", id: "other.txt", staged: false }} />,
      );
    } else {
      rerender(
        <DiffView
          {...imageProps}
          diff={null}
          pending={transition === "loading"}
          error={transition === "failed read" ? { key: "operationInterrupted" } : null}
        />,
      );
    }
    expect(image.isConnected).toBe(false);
    expect(screen.queryByRole("combobox", { name: "Image background" })).toBeNull();
    if (transition === "text mode")
      fireEvent.click(fileView().getByRole("button", { name: "Images (1)" }));
    else rerender(<DiffView {...imageProps} />);
    expect(
      screen.getByRole<HTMLSelectElement>("combobox", { name: "Image background" }).value,
    ).toBe("dark");
    expect(container.querySelector<HTMLElement>(".image-previews")!.dataset.background).toBe(
      "dark",
    );
    expect(screen.getByRole("button", { name: "100%" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("region", { name: "image.svg after changes" }).tabIndex).toBe(0);
    expect(screen.getByRole("img", { name: "image.svg after changes" }).getAttribute("src")).toBe(
      image.getAttribute("src"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Fit" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Image background" }), {
      target: { value: "light" },
    });
    fireEvent.click(fileView().getByRole("button", { name: "Text diff" }));
    fireEvent.click(fileView().getByRole("button", { name: "Images (1)" }));
    expect(
      screen.getByRole<HTMLSelectElement>("combobox", { name: "Image background" }).value,
    ).toBe("light");
    expect(screen.getByRole("button", { name: "Fit" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("region", { name: "image.svg after changes" })).toBeNull();
    expect(stored).not.toHaveBeenCalled();
  },
);

it("keeps a failed preview readable while blocking partial staging and further expansion", () => {
  const action = vi.fn();
  const { props, rerender, container } = setup({
    selection: { kind: "file", id: "notes", staged: false },
    action,
    diff: { text, truncated: true, hunkToken: "reviewed" },
    onRetry: vi.fn(),
  });
  fireEvent.click(container.querySelector<HTMLButtonElement>(".line-picker")!);
  expect(container.querySelector(".diff-line-selected")).toBeTruthy();
  rerender(<DiffView {...props} error={{ key: "operationInterrupted" }} />);
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(container.querySelector(".diff-line-selected code")?.textContent).toBe("first needle");
  expect(container.querySelector(".line-picker")).toBeNull();
  const buttons = [
    screen.getByRole<HTMLButtonElement>("button", { name: "Stage hunk" }),
    screen.getByRole<HTMLButtonElement>("button", { name: /Stage.*selected/ }),
    screen.getByRole<HTMLButtonElement>("button", { name: "Load more diff" }),
  ];
  for (const button of buttons) {
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
  }
  expect(action).not.toHaveBeenCalled();
  expect(props.loadMore).not.toHaveBeenCalled();
});

it.each([false, true])(
  "clears picked lines when switching staging areas even if the patch is identical (staged: %s)",
  (staged) => {
    const action = vi.fn();
    const { props, rerender, container } = setup({
      selection: { kind: "file", id: "notes", staged },
      action,
      diff: { text, truncated: false, hunkToken: "same-patch" },
    });
    fireEvent.click(container.querySelector<HTMLButtonElement>(".line-picker")!);
    expect(container.querySelectorAll(".diff-line-selected")).toHaveLength(1);
    // Git can produce byte-identical patches in the worktree and index after
    // staging a file. Its review token alone does not identify the user's scope.
    const other = { ...props, selection: { kind: "file" as const, id: "notes", staged: !staged } };
    rerender(<DiffView {...other} />);
    expect(container.querySelector(".diff-line-selected")).toBeNull();
    expect(screen.queryByRole("button", { name: /(?:Stage|Unstage).*selected/ })).toBeNull();
    rerender(<DiffView {...props} />);
    expect(container.querySelector(".diff-line-selected")).toBeNull();
    expect(screen.queryByRole("button", { name: /(?:Stage|Unstage).*selected/ })).toBeNull();
    rerender(<DiffView {...other} />);
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector<HTMLButtonElement>(".line-picker")!);
    fireEvent.click(screen.getByRole("button", { name: /(?:Stage|Unstage).*selected/ }));
    expect(action).toHaveBeenCalledExactlyOnceWith({
      kind: "hunk",
      id: "notes",
      staged: !staged,
      token: "same-patch",
      index: 0,
      page: 0,
      lines: [0],
    });
  },
);

it("preserves picked lines across unchanged refreshes and layout changes, but resets them after a changed patch", () => {
  const { props, rerender, container } = setup({
    selection: { kind: "file", id: "notes", staged: false },
    action: vi.fn(),
    diff: { text, truncated: false, hunkToken: "reviewed" },
  });
  const layout = within(screen.getByRole("group", { name: "Diff layout" }));
  expect(layout.getByRole("button", { name: "Unified diff", pressed: true })).toBeTruthy();
  expect(screen.getByText("Additions: 3, deletions: 3")).toBeTruthy();
  fireEvent.click(container.querySelector<HTMLButtonElement>(".line-picker")!);
  fireEvent.click(layout.getByRole("button", { name: "Split diff" }));
  expect(props.setSplit).toHaveBeenCalledExactlyOnceWith(true);
  rerender(<DiffView {...props} diff={{ ...props.diff! }} split />);
  expect(layout.getByRole("button", { name: "Split diff", pressed: true })).toBeTruthy();
  expect(container.querySelectorAll(".diff-line-selected")).toHaveLength(1);
  expect(screen.getByRole("button", { name: /Stage.*selected/ })).toBeTruthy();
  rerender(
    <DiffView
      {...props}
      diff={{
        ...props.diff!,
        hunkToken: "changed",
        text: text.replaceAll("needle", "updated needle"),
      }}
    />,
  );
  expect(container.querySelector(".diff-line-selected")).toBeNull();
  rerender(<DiffView {...props} />);
  expect(container.querySelector(".diff-line-selected")).toBeNull();
});

function setup(overrides: Partial<ComponentProps<typeof DiffView>> = {}) {
  const props: ComponentProps<typeof DiffView> = {
    title: "notes.txt",
    diff: { text, truncated: false, hunkToken: null },
    pending: false,
    error: null,
    split: false,
    busy: false,
    selection: { kind: "commit", id: "a".repeat(40) },
    setSplit: vi.fn(),
    page: 0,
    loadMore: vi.fn(),
    ignoreWhitespace: false,
    ...overrides,
  };
  const view = render(<DiffView {...props} />);
  const scroll = view.container.querySelector<HTMLElement>(".review-scroll")!;
  Object.defineProperty(scroll, "clientHeight", { value: 168 });
  fireEvent.scroll(scroll);
  const search = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" });
  fireEvent.change(search, { target: { value: "needle" } });
  return {
    ...view,
    props,
    scroll,
    search,
    current: () => view.container.querySelector(".current-diff-match"),
    next: () => fireEvent.click(screen.getByRole("button", { name: "Next match" })),
    previous: () => fireEvent.click(screen.getByRole("button", { name: "Previous match" })),
  };
}

it("focuses local Diff search from the keyboard and navigates matches from the scrollable content", () => {
  const { search, scroll, current, next } = setup();
  const modifier = { [mac ? "metaKey" : "ctrlKey"]: true };
  expect(screen.getByRole("region", { name: "Diff contents" })).toBe(scroll);
  expect(scroll.tabIndex).toBe(0);
  scroll.focus();
  scroll.scrollTop = 55;
  const find = createEvent.keyDown(scroll, { key: "f", ...modifier });
  fireEvent(scroll, find);
  expect(find.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(search);
  expect(search.selectionStart).toBe(0);
  expect(search.selectionEnd).toBe(search.value.length);
  expect(scroll.scrollTop).toBe(55);
  expect(current()).toBeNull();
  scroll.focus();
  fireEvent.keyDown(scroll, { key: "F3" });
  expect(current()?.querySelector("code")?.textContent).toBe("first needle");
  fireEvent.keyDown(scroll, { key: "g", ...modifier });
  expect(current()?.querySelector("code")?.textContent).toBe("second needle");
  fireEvent.keyDown(scroll, { key: "g", shiftKey: true, ...modifier });
  expect(current()?.querySelector("code")?.textContent).toBe("first needle");
  fireEvent.keyDown(scroll, { key: "F3", shiftKey: true });
  expect(current()?.querySelector("code")?.textContent).toBe("third needle changed");
  next();
  expect(current()?.querySelector("code")?.textContent).toBe("first needle");
});

it("keeps the commit shortcut available from Diff search without moving its match or line picks", () => {
  const { search, scroll, current, next } = setup({
    selection: { kind: "file", id: "notes", staged: false },
    action: vi.fn(),
    diff: { text: scrollablePatch, truncated: false, hunkToken: "reviewed" },
  });
  const onCommit = vi.fn();
  renderHook(() =>
    useWorkspaceShortcuts({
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
      onCommit,
      onSettings: vi.fn(),
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Select added line 1" }));
  next();
  search.focus();
  scroll.scrollTop = 55;
  const shortcut = createEvent.keyDown(search, { key: "Enter", metaKey: mac, ctrlKey: !mac });
  fireEvent(search, shortcut);
  expect(onCommit).toHaveBeenCalledOnce();
  expect(shortcut.defaultPrevented).toBe(true);
  expect(current()?.querySelector("code")?.textContent).toBe("first needle");
  expect(scroll.scrollTop).toBe(55);
  expect(search.value).toBe("needle");
  expect(document.activeElement === search).toBe(true);
  expect(screen.getByRole("button", { name: "Stage 1 selected" })).toBeTruthy();
});

it("does not navigate Diff matches for modified or already-consumed Enter keys", () => {
  const { search, current, next } = setup();
  next();
  for (const options of [
    { ctrlKey: true },
    { metaKey: true },
    { altKey: true },
    { consumed: true },
  ]) {
    const event = createEvent.keyDown(search, { key: "Enter", ...options });
    const consumed = "consumed" in options;
    if (consumed) event.preventDefault();
    fireEvent(search, event);
    expect(current()?.querySelector("code")?.textContent).toBe("first needle");
    expect(event.defaultPrevented).toBe(consumed);
  }
  fireEvent.keyDown(search, { key: "Enter" });
  expect(current()?.querySelector("code")?.textContent).toBe("second needle");
  fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
  expect(current()?.querySelector("code")?.textContent).toBe("first needle");
});

it("leaves unrelated, consumed, composing, empty-result, and image-preview shortcuts available", () => {
  const { props, rerender, search, scroll, current } = setup();
  const modifier = { [mac ? "metaKey" : "ctrlKey"]: true };
  const source = screen.getByRole("button", { name: "Unified diff" });
  source.focus();
  for (const options of [
    { altKey: true },
    { shiftKey: true },
    { isComposing: true },
    { keyCode: 229 },
    { [mac ? "ctrlKey" : "metaKey"]: true, [mac ? "metaKey" : "ctrlKey"]: false },
  ]) {
    const event = createEvent.keyDown(source, { key: "f", ...modifier, ...options });
    fireEvent(source, event);
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(source);
  }
  const consumed = createEvent.keyDown(source, { key: "f", ...modifier });
  consumed.preventDefault();
  fireEvent(source, consumed);
  expect(document.activeElement).toBe(source);
  const modal = render(<dialog open>Open dialog</dialog>);
  const behindDialog = createEvent.keyDown(source, { key: "f", ...modifier });
  fireEvent(source, behindDialog);
  expect(behindDialog.defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(source);
  modal.unmount();
  for (const key of ["F3", "g"]) {
    for (const options of [{ isComposing: true }, { keyCode: 229 }, { altKey: true }]) {
      fireEvent.keyDown(source, { key, ...(key === "g" ? modifier : {}), ...options });
      expect(current()).toBeNull();
    }
  }
  fireEvent.change(search, { target: { value: "missing" } });
  const empty = createEvent.keyDown(scroll, { key: "F3" });
  fireEvent(scroll, empty);
  expect(empty.defaultPrevented).toBe(false);
  rerender(
    <DiffView
      {...props}
      diff={{
        ...props.diff!,
        images: [
          {
            path: "image.png",
            originalPath: null,
            before: null,
            after: { dataUrl: null, size: null, error: "imageUnavailable" },
          },
        ],
      }}
    />,
  );
  expect(screen.queryByRole("searchbox", { name: "Find in diff" })).toBeNull();
  const imageFind = createEvent.keyDown(scroll, { key: "f", ...modifier });
  fireEvent(scroll, imageFind);
  expect(imageFind.defaultPrevented).toBe(false);
});

it.each(["selection", "patch", "layout"] as const)(
  "keeps the search query but resets its cursor when the %s changes",
  (change) => {
    const { props, rerender, search, current, next, previous } = setup();
    next();
    next();
    expect(current()?.querySelector("code")?.textContent).toBe("second needle");
    const updated = {
      ...props,
      ...(change === "selection"
        ? { selection: { kind: "commit" as const, id: "b".repeat(40) } }
        : change === "patch"
          ? { diff: { ...props.diff!, text: text.replaceAll("needle", "needle updated") } }
          : { split: true }),
    };
    rerender(<DiffView {...updated} />);
    expect(search.value).toBe("needle");
    expect(current()).toBeNull();
    rerender(<DiffView {...props} />);
    expect(current()).toBeNull();
    rerender(<DiffView {...updated} />);
    next();
    expect(current()?.querySelector("code")?.textContent).toBe(
      change === "patch" ? "first needle updated" : "first needle",
    );
    previous();
    expect(current()?.textContent).toContain("third needle");
  },
);

it("retains the cursor on an unchanged refresh and word highlighting changes", () => {
  const { props, rerender, current, next } = setup();
  next();
  next();
  rerender(<DiffView {...props} diff={{ ...props.diff! }} pending />);
  expect(current()?.querySelector("code")?.textContent).toBe("second needle");
  fireEvent.click(screen.getByRole("checkbox", { name: "Word changes" }));
  expect(current()?.querySelector("code")?.textContent).toBe("second needle");
  next();
  expect(current()?.querySelector("code")?.textContent).toBe("third needle");
});

it.each([false, true])(
  "matches case in Diff search while preserving picks, source, and review position (split: %s)",
  async (split) => {
    const original =
      "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1,3 @@\n-Needle first\n+needle first\n+Needle second\n+NEEDLE third\n";
    const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
    vi.spyOn(window, "navigator", "get").mockReturnValue(
      Object.create(navigator, { clipboard: { value: { writeText } } }),
    );
    const action = vi.fn();
    const { props, rerender, container, scroll, search, current, next } = setup({
      split,
      selection: { kind: "file", id: "notes", staged: false },
      diff: { text: original, truncated: false, hunkToken: "reviewed" },
      action,
    });
    const toggle = screen.getByRole<HTMLInputElement>("checkbox", { name: "Match case in diff" });
    expect(toggle.checked).toBe(false);
    expect(screen.getByText(`${split ? 3 : 4} matching lines`)).toBeTruthy();
    const picked = screen.getByRole("button", { name: "Select added line 1" });
    fireEvent.click(picked);
    next();
    expect(current()).toBeTruthy();
    scroll.scrollTop = 75;
    fireEvent.scroll(scroll);
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(search.value).toBe("needle");
    expect(current()).toBeNull();
    expect(scroll.scrollTop).toBe(75);
    expect(picked.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("1 matching lines")).toBeTruthy();
    expect([...container.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual([
      "needle",
    ]);
    next();
    expect(current()?.querySelector(".insert code")?.textContent).toBe("needle first");
    fireEvent.change(search, { target: { value: "NEEDLE" } });
    expect(current()).toBeNull();
    next();
    expect(current()?.querySelector(".insert code")?.textContent).toBe("NEEDLE third");
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByText("0 matching lines")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Next match" }).disabled).toBe(
      true,
    );
    fireEvent.change(search, { target: { value: "Needle" } });
    expect(screen.getByText("2 matching lines")).toBeTruthy();
    next();
    expect(current()?.querySelector(".delete code")?.textContent).toBe("Needle first");
    fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
    await screen.findByText("Diff copied");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(original);
    expect(action).not.toHaveBeenCalled();
    expect(props.loadMore).not.toHaveBeenCalled();
    rerender(<DiffView {...props} selection={{ kind: "file", id: "other", staged: false }} />);
    expect(toggle.checked).toBe(true);
    expect(search.value).toBe("Needle");
    expect(current()).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText(`${split ? 3 : 4} matching lines`)).toBeTruthy();
    expect(container.querySelectorAll("mark").length).toBe(4);
  },
);

it("finds both directions through virtual rows without treating IME confirmation as navigation", () => {
  const lines = Array.from({ length: 80 }, (_, index) =>
    [5, 45, 75].includes(index) ? `+needle ${index}` : `+line ${index}`,
  );
  const diff = {
    text: `diff --git a/notes.txt b/notes.txt\n--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,80 @@\n${lines.join("\n")}\n`,
    truncated: false,
    hunkToken: null,
  };
  const { current, previous, next, scroll, search } = setup({ diff });
  previous();
  expect(current()?.querySelector("code")?.textContent).toBe("needle 75");
  expect(scroll.scrollTop).toBeGreaterThan(1000);
  next();
  expect(current()?.querySelector("code")?.textContent).toBe("needle 5");
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    fireEvent.keyDown(search, { key: "Enter", ...composition });
    expect(current()?.querySelector("code")?.textContent).toBe("needle 5");
  }
  fireEvent.keyDown(search, { key: "Enter" });
  expect(current()?.querySelector("code")?.textContent).toBe("needle 45");
  fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
  expect(current()?.querySelector("code")?.textContent).toBe("needle 5");
  fireEvent.change(search, { target: { value: "75" } });
  expect(current()).toBeNull();
  next();
  expect(current()?.querySelector("code")?.textContent).toBe("needle 75");
});

it.each([
  ["İ needle needle", "needle", ["needle", "needle"]],
  ["İxİ", "i", ["İ", "İ"]],
  ["İ İx", "İ", ["İ", "İ"]],
  ["İ 한글 日本語 👩‍💻", "한글 日本語 👩‍💻", ["한글 日本語 👩‍💻"]],
  ["İ ΟΣ οσ", "ΟΣ", ["ΟΣ"]],
  ["İ .* +[note]?", ".*", [".*"]],
  ["Needle needle NEEDLE", "needle", ["Needle", "needle", "NEEDLE"]],
  ["  needle needle  ", " needle ", [" needle "]],
  ["  indentation  ", "  ", ["  ", "  "]],
  ["\tindented\tvalue", "\t", ["\t", "\t"]],
])("highlights original text when searching %s for %s", (line, query, expected) => {
  const diff = {
    text: `diff --git a/notes.txt b/notes.txt\n--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1 @@\n+${line}\n`,
    truncated: false,
    hunkToken: null,
  };
  const { search, current, next } = setup({ diff });
  fireEvent.change(search, { target: { value: query } });
  next();
  const code = current()?.querySelector("code");
  expect(code?.textContent).toBe(line);
  expect([...code!.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(expected);
  expect(screen.getByRole("status").textContent).toBe("1 matching lines");
});

it.each([false, true])("keeps search and word changes aligned in split=%s", (split) => {
  const before = "İ old needle";
  const after = "İ changed needle";
  const diff = {
    text: `diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-${before}\n+${after}\n`,
    truncated: false,
    hunkToken: null,
  };
  const { search, current, next, container } = setup({ diff, split });
  fireEvent.change(search, { target: { value: "changed needle" } });
  next();
  const code = current()?.querySelector(".insert code");
  expect(code?.textContent).toBe(after);
  expect([...code!.querySelectorAll("mark")].map((mark) => mark.textContent).join("")).toBe(
    "changed needle",
  );
  expect(container.querySelector(".delete code")?.textContent).toBe(before);
  fireEvent.click(screen.getByRole("checkbox", { name: "Word changes" }));
  expect(code?.textContent).toBe(after);
  expect(code?.querySelector("mark")?.textContent).toBe("changed needle");
});

it.each(["A", "İ"])(
  "renders dense %s search highlights as one mark while retaining the source",
  (character) => {
    const line = character.repeat(20_000);
    const { container, search, next } = setup({
      diff: {
        text: `diff --git a/notes.txt b/notes.txt\n--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1 @@\n+${line}\n`,
        truncated: false,
        hunkToken: null,
      },
    });
    fireEvent.change(search, { target: { value: character === "A" ? "a" : "i" } });
    next();
    const code = container.querySelector(".insert code")!;
    expect(code.querySelectorAll("mark").length).toBe(1);
    expect(code.querySelector("mark")?.textContent).toBe(line);
    expect(code.textContent).toBe(line);
    expect(screen.getByRole("status").textContent).toBe("1 matching lines");
  },
);

it.each([false, true])(
  "keeps long-line word highlighting around the changed code point (split: %s)",
  (split) => {
    const prefix = "p ".repeat(1000);
    const suffix = " z".repeat(1000);
    const before = `${prefix}😀${suffix}`;
    const after = `${prefix}😁${suffix}`;
    const { container } = setup({
      split,
      diff: {
        text: `diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-${before}\n+${after}\n`,
        truncated: false,
        hunkToken: null,
      },
    });
    const deleted = container.querySelector(".delete code")!;
    const added = container.querySelector(".insert code")!;
    expect(deleted.querySelector(".diff-word")?.textContent).toBe("😀");
    expect(added.querySelector(".diff-word")?.textContent).toBe("😁");
    expect(deleted.textContent).toBe(before);
    expect(added.textContent).toBe(after);
    fireEvent.click(screen.getByRole("checkbox", { name: "Word changes" }));
    expect(container.querySelector(".diff-word")).toBeNull();
    expect(deleted.textContent).toBe(before);
    expect(added.textContent).toBe(after);
  },
);

it.each([false, true])(
  "keeps missing-newline replacements paired for word review and original line staging in split=%s",
  (split) => {
    const action = vi.fn();
    const diff = {
      text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-same old ending\n\\ No newline at end of file\n+same new ending\n\\ No newline at end of file\n",
      truncated: false,
      hunkToken: "reviewed-newline-patch",
    };
    const { container, search } = setup({
      diff,
      split,
      selection: { kind: "file", id: "notes", staged: false },
      action,
    });
    fireEvent.change(search, { target: { value: "" } });
    expect(container.querySelector(".delete .diff-word")?.textContent).toBe("old");
    expect(container.querySelector(".insert .diff-word")?.textContent).toBe("new");
    const markers = container.querySelectorAll(".diff-line.meta");
    expect(markers).toHaveLength(2);
    for (const marker of markers) expect(marker.querySelector("button")).toBeNull();
    if (split) {
      const row = container.querySelector(".delete")!.parentElement!;
      expect(row.querySelector(".insert code")?.textContent).toBe("same new ending");
      expect(markers[0].parentElement).toBe(markers[1].parentElement);
    }
    fireEvent.click(container.querySelector(".insert .line-picker")!);
    fireEvent.click(screen.getByRole("button", { name: /Stage.*selected/ }));
    expect(action).toHaveBeenCalledExactlyOnceWith({
      kind: "hunk",
      id: "notes",
      index: 0,
      token: diff.hunkToken,
      page: 0,
      staged: false,
      lines: [2],
    });
  },
);

it("shows readable filenames and retains details for changes without text hunks", () => {
  const diff = {
    text: [
      "diff --git a/bin b/name.bin b/bin b/name.bin\nindex e7be1ea..f9e371f 100644\nBinary files a/bin b/name.bin and b/bin b/name.bin differ\n",
      "diff --git a/script name.sh b/script name.sh\nold mode 100644\nnew mode 100755\n",
      'diff --git a/old.txt "b/new\\tname.txt"\nsimilarity index 100%\nrename from old.txt\nrename to "new\\tname.txt"\n',
    ].join(""),
    truncated: false,
    hunkToken: null,
  };
  const { container } = setup({ diff, selection: { kind: "changes", id: "unstaged" } });
  expect([...container.querySelectorAll(".diff-file-row")].map((row) => row.textContent)).toEqual([
    "bin b/name.bin",
    "script name.sh",
    "new\tname.txt",
  ]);
  expect([...container.querySelectorAll(".diff-meta-row")].map((row) => row.textContent)).toEqual([
    "Binary files a/bin b/name.bin and b/bin b/name.bin differ",
    "old mode 100644",
    "new mode 100755",
    "similarity index 100%",
    "rename from old.txt",
    'rename to "new\\tname.txt"',
  ]);
  expect(container.querySelector(".review-empty")).toBeNull();
});
