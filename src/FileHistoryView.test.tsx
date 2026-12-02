import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { beforeAll, expect, it, vi } from "vitest";
import FileHistoryView from "./FileHistoryView";
import { git, type FileInspectionResult, type FileRevision } from "./lib/git";
import { deferred } from "./test/fixtures";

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

const old: FileRevision = {
  id: "a".repeat(40),
  shortId: "aaaaaaa",
  parents: [],
  subject: "Original file",
  author: "Avery",
  email: "avery@example.invalid",
  date: "2026-11-16T12:00:00Z",
  path: "old.txt",
  previousPath: null,
  deleted: false,
};
const renamed: FileRevision = {
  ...old,
  id: "b".repeat(40),
  shortId: "bbbbbbb",
  subject: "Rename file",
  path: "new.txt",
  previousPath: "old.txt",
};

it("copies the exact selected historical path and full SHA for renames and deletions without Git reads", async () => {
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { inspect, props } = setup(renamed.id, ["new.txt"]);
  const file = await screen.findByRole("button", { name: "new.txt" });
  expect(screen.queryByRole("button", { name: "Copy historical path" })).toBeNull();
  const original = inspect.getMockImplementation()!;
  const entries = [
    { ...renamed, path: "new.txt", previousPath: "source/한글\nold\t.txt" },
    { ...old, path: "source/한글\nold\t.txt" },
    { ...old, id: "c".repeat(40), subject: "Deleted file", path: "removed.txt", deleted: true },
  ];
  inspect.mockImplementation((...args) =>
    args[1].kind === "history"
      ? Promise.resolve({ kind: "history", data: { commits: entries, hasMore: false } })
      : original(...args),
  );
  fireEvent.click(file);
  await screen.findByRole("button", { name: /Rename file/ });
  for (const entry of entries) {
    fireEvent.click(screen.getByRole("button", { name: new RegExp(entry.subject) }));
    await act(async () => {});
    const reads = inspect.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Copy historical path" }));
    await screen.findByText("Historical path copied");
    expect(writeText).toHaveBeenLastCalledWith(entry.path);
    fireEvent.click(screen.getByRole("button", { name: "Copy commit SHA" }));
    await screen.findByText("Commit SHA copied");
    expect(writeText).toHaveBeenLastCalledWith(entry.id);
    expect(screen.queryByText("Historical path copied")).toBeNull();
    expect(inspect).toHaveBeenCalledTimes(reads);
    expect(
      screen.getByRole("button", { name: new RegExp(entry.subject) }).getAttribute("aria-pressed"),
    ).toBe("true");
  }
  expect(writeText).toHaveBeenCalledTimes(6);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Blame" }).disabled).toBe(true);
  expect(props.action).not.toHaveBeenCalled();
});

it("copies metadata in Blame while preserving its page, scroll, and edited path filter", async () => {
  const writeText = vi
    .fn<Clipboard["writeText"]>()
    .mockRejectedValueOnce(new Error("clipboard unavailable"))
    .mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { inspect, props, container } = await setupBlameNavigation();
  fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
  const source = await screen.findByText("source line 3");
  const scroll = container.querySelector<HTMLElement>(".blame-scroll")!;
  scroll.scrollTop = 140;
  const input = screen.getByRole<HTMLInputElement>("textbox", {
    name: "Repository-relative file path",
  });
  fireEvent.change(input, { target: { value: "unsubmitted path" } });
  const reads = inspect.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Copy historical path" }));
  expect((await screen.findByRole("alert")).textContent).toContain("clipboard unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Copy historical path" }));
  expect(screen.queryByRole("alert")).toBeNull();
  await screen.findByText("Historical path copied");
  expect(writeText).toHaveBeenLastCalledWith("old.txt");
  fireEvent.click(screen.getByRole("button", { name: "Copy commit SHA" }));
  await screen.findByText("Commit SHA copied");
  expect(writeText).toHaveBeenLastCalledWith(old.id);
  expect(screen.getByText("Lines 3–4 of 7")).toBeTruthy();
  expect(screen.getByText("source line 3") === source).toBe(true);
  expect(scroll.scrollTop).toBe(140);
  expect(input.value).toBe("unsubmitted path");
  expect(inspect).toHaveBeenCalledTimes(reads);
  expect(props.action).not.toHaveBeenCalled();
});

it.each(
  (["selection", "inactive", "busy"] as const).flatMap((change) =>
    (["success", "failure"] as const).map((outcome) => ({ change, outcome })),
  ),
)("ignores obsolete revision-metadata copy $outcome after $change", async ({ change, outcome }) => {
  const pending = deferred<void>();
  const writeText = vi
    .fn<Clipboard["writeText"]>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { inspect, props, rerender } = setup();
  const file = await screen.findByRole("button", { name: "old.txt" });
  const original = inspect.getMockImplementation()!;
  inspect.mockImplementation((...args) =>
    args[1].kind === "history"
      ? Promise.resolve({ kind: "history", data: { commits: [old, renamed], hasMore: false } })
      : original(...args),
  );
  fireEvent.click(file);
  fireEvent.click(await screen.findByRole("button", { name: "Copy historical path" }));
  if (change === "selection") {
    fireEvent.click(screen.getByRole("button", { name: /Rename file/ }));
    fireEvent.click(screen.getByRole("button", { name: /Original file/ }));
  } else {
    rerender(
      <FileHistoryView {...props} active={change !== "inactive"} busy={change === "busy"} />,
    );
    const copy = screen.getByRole<HTMLButtonElement>("button", { name: "Copy historical path" });
    expect(copy.disabled).toBe(true);
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledOnce();
    rerender(<FileHistoryView {...props} />);
  }
  await act(async () => {
    if (outcome === "success") pending.resolve();
    else pending.reject(new Error("obsolete clipboard failure"));
  });
  expect(screen.queryByText("Historical path copied")).toBeNull();
  expect(screen.queryByText("obsolete clipboard failure")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Copy commit SHA" }));
  await screen.findByText("Commit SHA copied");
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(writeText).toHaveBeenLastCalledWith(old.id);
  expect(props.action).not.toHaveBeenCalled();
});

it("moves keyboard focus and patch selection through file history using each revision's historical path", async () => {
  const latest = {
    ...renamed,
    id: "c".repeat(40),
    shortId: "ccccccc",
    subject: "Latest edit",
    previousPath: null,
  };
  const commits = [latest, renamed, old];
  vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
  const inspect = vi
    .spyOn(git, "inspectFile")
    .mockImplementation(async (_path, request): Promise<FileInspectionResult> => {
      switch (request.kind) {
        case "catalog":
          return { kind: "catalog", data: { revision: latest.id, files: ["new.txt"] } };
        case "history":
          return { kind: "history", data: { commits, hasMore: true } };
        case "diff":
          return { kind: "diff", data: { text: "", truncated: false, hunkToken: null } };
        case "blame":
          return {
            kind: "blame",
            data: { lines: [], pageSize: 300, totalLines: 0, page: 0, hasMore: false },
          };
      }
    });
  const action = vi.fn();
  render(
    <FileHistoryView
      path="/repo"
      head={latest.id}
      initialFile="new.txt"
      busy={false}
      split={false}
      setSplit={vi.fn()}
      action={action}
      onTools={vi.fn()}
      onCommit={vi.fn()}
    />,
  );
  await screen.findByRole("button", { name: /Latest edit/ });
  await act(async () => {});
  const list = screen.getByRole("group", {
    name: "File history",
    description: /Arrow Up\/Down.*Tab to leave/,
  });
  Object.defineProperty(list, "clientHeight", { value: 100 });
  const rows = commits.map((commit) =>
    screen.getByRole<HTMLButtonElement>("button", { name: new RegExp(commit.subject) }),
  );
  expect(rows.flatMap((row, index) => (row.tabIndex === 0 ? [index] : []))).toEqual([0]);
  [0, 80, 200].forEach((top, index) => {
    vi.spyOn(rows[index], "getBoundingClientRect").mockReturnValue({ top } as DOMRect);
  });
  rows[0].focus();
  for (const [key, index] of [
    ["ArrowDown", 1],
    ["ArrowDown", 2],
    ["PageUp", 1],
    ["Home", 0],
    ["End", 2],
    ["ArrowUp", 1],
    ["PageDown", 2],
  ] as const) {
    fireEvent.keyDown(document.activeElement!, { key });
    expect(document.activeElement).toBe(rows[index]);
    expect(rows[index].getAttribute("aria-pressed")).toBe("true");
    expect(rows.flatMap((row, index) => (row.tabIndex === 0 ? [index] : []))).toEqual([index]);
    await act(async () => {});
    expect(inspect).toHaveBeenLastCalledWith(
      "/repo",
      {
        kind: "diff",
        revision: commits[index].id,
        file: commits[index].path,
        previousPath: commits[index].previousPath,
        options: { page: 0, ignoreWhitespace: false },
      },
      expect.any(String),
      expect.any(Function),
    );
  }
  for (const modifiers of [
    { ctrlKey: true },
    { metaKey: true },
    { altKey: true },
    { shiftKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ]) {
    expect(fireEvent.keyDown(rows[2], { key: "Home", ...modifiers })).toBe(true);
    expect(document.activeElement).toBe(rows[2]);
  }
  fireEvent.keyDown(rows[2], { key: "ArrowDown" });
  expect(document.activeElement).toBe(rows[2]);
  expect(inspect.mock.calls.filter(([, request]) => request.kind === "history")).toHaveLength(1);
  expect(action).not.toHaveBeenCalled();
});

it("browses clean files, follows historical paths, pages blame, and opens the working file", async () => {
  vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
  const inspect = vi
    .spyOn(git, "inspectFile")
    .mockImplementation(async (_path, request, _id, progress): Promise<FileInspectionResult> => {
      progress(0);
      switch (request.kind) {
        case "catalog":
          return { kind: "catalog", data: { revision: renamed.id, files: ["new.txt"] } };
        case "history":
          return { kind: "history", data: { commits: [renamed, old], hasMore: false } };
        case "diff":
          return { kind: "diff", data: { text: "", truncated: false, hunkToken: null } };
        case "blame":
          return {
            kind: "blame",
            data: {
              page: request.page,
              pageSize: 300,
              totalLines: 301,
              hasMore: request.page === 0,
              lines: [
                {
                  id: old.id,
                  author: old.author,
                  email: old.email,
                  timestamp: 1_794_830_400,
                  summary: old.subject,
                  originalLine: 1,
                  line: request.page === 0 ? 1 : 301,
                  text: request.page === 0 ? "first source line" : "last source line",
                },
              ],
            },
          };
      }
    });
  const action = vi.fn().mockResolvedValue(undefined);
  const onCommit = vi.fn();
  render(
    <FileHistoryView
      path="/repo"
      head={renamed.id}
      busy={false}
      split={false}
      setSplit={vi.fn()}
      action={action}
      onTools={vi.fn()}
      onCommit={onCommit}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "new.txt" }));
  await screen.findByRole("button", { name: /Original file/ });
  fireEvent.click(screen.getByRole("button", { name: "Open in editor" }));
  expect(action).toHaveBeenCalledWith({
    kind: "openEditor",
    target: { kind: "path", path: "new.txt" },
    editor: { program: "code", args: [] },
  });
  fireEvent.click(screen.getByRole("button", { name: /Original file/ }));
  fireEvent.click(screen.getByRole("button", { name: "Blame" }));
  await screen.findByText("first source line");
  expect(
    inspect.mock.calls.some(
      (call) =>
        call[1].kind === "blame" && call[1].file === "old.txt" && call[1].revision === old.id,
    ),
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
  await screen.findByText("last source line");
  expect(screen.queryByText("first source line")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open commit aaaaaaaa for line 301" }));
  expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ id: old.id }));
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Next lines" }).disabled).toBe(
      true,
    ),
  );
});

function setup(
  head: string | null = renamed.id,
  catalogFiles = ["old.txt"],
  onRender?: () => void,
) {
  vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
  const inspect = vi
    .spyOn(git, "inspectFile")
    .mockImplementation(async (_path, request, _id, progress): Promise<FileInspectionResult> => {
      progress(0);
      if (request.kind === "catalog")
        return {
          kind: "catalog",
          data: {
            revision: request.revision === "release" ? old.id : request.revision,
            files: catalogFiles,
          },
        };
      if (request.kind === "history")
        return { kind: "history", data: { commits: [old], hasMore: false } };
      if (request.kind === "blame")
        return {
          kind: "blame",
          data: { lines: [], hasMore: false, page: 0, pageSize: 300, totalLines: 0 },
        };
      return { kind: "diff", data: { text: "", truncated: false, hunkToken: null } };
    });
  const props = {
    path: "/repo",
    head,
    busy: false,
    split: false,
    setSplit: vi.fn(),
    action: vi.fn().mockResolvedValue(undefined),
    onTools: vi.fn(),
    onCommit: vi.fn(),
  };
  const view = <FileHistoryView {...props} />;
  return {
    ...render(
      onRender ? (
        <Profiler id="file-history" onRender={onRender}>
          {view}
        </Profiler>
      ) : (
        view
      ),
    ),
    props,
    inspect,
  };
}

async function setupBlameNavigation(totalLines = 7, onRender?: () => void) {
  const view = setup(renamed.id, ["old.txt"], onRender);
  const file = await screen.findByRole("button", { name: "old.txt" });
  const original = view.inspect.getMockImplementation()!;
  // Use a small server-supplied page size to expose hard-coded client offsets.
  function pageResult(page: number): FileInspectionResult {
    return {
      kind: "blame",
      data: {
        page,
        pageSize: 2,
        totalLines,
        hasMore: (page + 1) * 2 < totalLines,
        lines: Array.from(
          { length: Math.max(0, Math.min(2, totalLines - page * 2)) },
          (_, index) => ({
            id: old.id,
            author: old.author,
            email: old.email,
            timestamp: 1_794_830_400,
            summary: old.subject,
            originalLine: page * 2 + index + 1,
            line: page * 2 + index + 1,
            text: `source line ${page * 2 + index + 1}`,
          }),
        ),
      },
    };
  }
  view.inspect.mockImplementation((...args) =>
    args[1].kind === "blame" ? Promise.resolve(pageResult(args[1].page)) : original(...args),
  );
  fireEvent.click(file);
  await screen.findByRole("button", { name: /Original file/ });
  fireEvent.click(screen.getByRole("button", { name: "Blame" }));
  await screen.findByText(`Lines ${totalLines ? "1–2" : "0–0"} of ${totalLines}`);
  return { ...view, pageResult };
}

it.each(["inactive", "busy"])(
  "keeps blame navigation pending from the first render after becoming %s and returning",
  async (reason) => {
    let recording = false;
    const observations: boolean[] = [];
    const onRender = () => {
      if (!recording) return;
      const button = screen.queryByRole<HTMLButtonElement>("button", { name: "Next lines" });
      if (button) observations.push(button.disabled);
    };
    const { props, inspect, rerender, pageResult, container } = await setupBlameNavigation(
      7,
      onRender,
    );
    fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
    await screen.findByText("source line 3");
    const row = screen.getByRole("button", { name: "Open commit aaaaaaaa for line 4" });
    act(() => row.focus());
    const scroll = container.querySelector<HTMLElement>(".blame-scroll")!;
    scroll.scrollTop = 140;
    const input = screen.getByRole<HTMLInputElement>("spinbutton", { name: "Line number" });
    fireEvent.change(input, { target: { value: "4" } });
    const show = (active: boolean, busy: boolean) => (
      <Profiler id="file-history" onRender={onRender}>
        <FileHistoryView {...props} active={active} busy={busy} />
      </Profiler>
    );
    rerender(show(reason !== "inactive", reason === "busy"));
    const resumed = deferred<FileInspectionResult>();
    const original = inspect.getMockImplementation()!;
    inspect.mockImplementation((...args) =>
      args[1].kind === "blame" ? resumed.promise : original(...args),
    );
    recording = true;
    rerender(show(true, false));
    await act(async () => {});
    expect(observations.length).toBeGreaterThan(0);
    expect(observations.every(Boolean)).toBe(true);
    const next = screen.getByRole("button", { name: "Next lines" });
    const reads = inspect.mock.calls.length;
    fireEvent.click(next);
    expect(inspect).toHaveBeenCalledTimes(reads);
    expect(screen.getByText("source line 3")).toBeTruthy();
    expect(scroll.scrollTop).toBe(140);
    expect(input.value).toBe("4");
    recording = false;
    await act(async () => resumed.resolve(pageResult(1)));
    expect(next).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Open commit aaaaaaaa for line 4" }) === row).toBe(
      true,
    );
    expect(row.tabIndex).toBe(0);
    expect(scroll.scrollTop).toBe(140);
    expect(input.value).toBe("4");
    expect(props.onCommit).not.toHaveBeenCalled();
    expect(props.action).not.toHaveBeenCalled();
  },
);

it("keeps diff and blame review state when switching modes without rereading completed text", async () => {
  const { inspect, props, container } = await setupBlameNavigation();
  fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
  await screen.findByText("source line 3");
  const blameScroll = container.querySelector<HTMLElement>(".blame-scroll")!;
  blameScroll.scrollTop = 140;
  const line = screen.getByRole("button", { name: "Open commit aaaaaaaa for line 4" });
  act(() => line.focus());
  fireEvent.change(screen.getByRole("spinbutton", { name: "Line number" }), {
    target: { value: "4" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  await act(async () => {});
  const original = inspect.getMockImplementation()!;
  const text =
    "diff --git a/old.txt b/old.txt\n--- a/old.txt\n+++ b/old.txt\n@@ -0,0 +1,400 @@\n" +
    Array.from({ length: 400 }, (_, index) => `+needle line ${index}\n`).join("");
  inspect.mockImplementation((...args) =>
    args[1].kind === "diff"
      ? Promise.resolve({ kind: "diff", data: { text, truncated: true, hunkToken: null } })
      : original(...args),
  );
  fireEvent.change(screen.getByRole("combobox", { name: "Context" }), { target: { value: "10" } });
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
  await act(async () => {});
  const search = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" });
  fireEvent.change(search, { target: { value: "needle" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Match case in diff" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Word changes" }));
  const scroll = screen.getByRole("region", { name: "Diff contents" });
  scroll.scrollTop = 420;
  scroll.scrollLeft = 26;
  fireEvent.scroll(scroll);
  const reads = inspect.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Blame" }));
  await act(async () => {});
  const diffPanel = document.getElementById(
    screen.getByRole("button", { name: "Changes" }).getAttribute("aria-controls")!,
  )!;
  const blamePanel = document.getElementById(
    screen.getByRole("button", { name: "Blame" }).getAttribute("aria-controls")!,
  )!;
  expect(diffPanel.getAttribute("aria-hidden")).toBe("true");
  expect(diffPanel.hasAttribute("inert")).toBe(true);
  expect(blamePanel.hasAttribute("inert")).toBe(false);
  expect(container.querySelector(".blame-scroll")).toBe(blameScroll);
  expect(blameScroll.scrollTop).toBe(140);
  expect(screen.getByRole("spinbutton", { name: "Line number" })).toHaveProperty("value", "4");
  expect(screen.getByRole("button", { name: "Open commit aaaaaaaa for line 4" })).toBe(line);
  expect(line.tabIndex).toBe(0);
  expect(screen.queryByRole("searchbox", { name: "Find in diff" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  await act(async () => {});
  expect(blamePanel.getAttribute("aria-hidden")).toBe("true");
  expect(blamePanel.hasAttribute("inert")).toBe(true);
  expect(diffPanel.hasAttribute("inert")).toBe(false);
  expect(screen.getByRole("region", { name: "Diff contents" })).toBe(scroll);
  expect(scroll.scrollTop).toBe(420);
  expect(scroll.scrollLeft).toBe(26);
  expect(screen.getByRole("searchbox", { name: "Find in diff" })).toBe(search);
  expect(search.value).toBe("needle");
  expect(screen.getByRole("checkbox", { name: "Match case in diff" })).toHaveProperty(
    "checked",
    true,
  );
  expect(screen.getByRole("checkbox", { name: "Word changes" })).toHaveProperty("checked", false);
  expect(screen.getByRole("combobox", { name: "Context" })).toHaveProperty("value", "10");
  expect(screen.queryByRole("spinbutton", { name: "Line number" })).toBeNull();
  expect(inspect).toHaveBeenCalledTimes(reads);
  expect(props.onCommit).not.toHaveBeenCalled();
  expect(props.action).not.toHaveBeenCalled();
});

it("jumps to blame lines using the response page size and reuses lines already on screen", async () => {
  const { inspect, props, container, pageResult } = await setupBlameNavigation();
  const input = screen.getByRole<HTMLInputElement>("spinbutton", { name: "Line number" });
  const go = screen.getByRole<HTMLButtonElement>("button", { name: "Go to line" });
  const form = input.closest("form")!;
  const reads = inspect.mock.calls.length;
  for (const value of ["", "0", "-1", "1.5", "8"]) {
    fireEvent.change(input, { target: { value } });
    expect(go.disabled).toBe(true);
    fireEvent.submit(form);
    expect(inspect).toHaveBeenCalledTimes(reads);
  }
  fireEvent.change(input, { target: { value: "2" } });
  fireEvent.submit(form);
  expect(document.activeElement?.getAttribute("aria-label")).toBe(
    "Open commit aaaaaaaa for line 2",
  );
  expect(inspect).toHaveBeenCalledTimes(reads);
  const source = screen.getByText("source line 2");
  const scroll = container.querySelector<HTMLElement>(".blame-scroll")!;
  scroll.scrollTop = 77;
  input.focus();
  const next = deferred<FileInspectionResult>();
  inspect.mockReturnValueOnce(next.promise);
  fireEvent.change(input, { target: { value: "7" } });
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    expect(fireEvent.keyDown(input, { key: "Enter", ...composition })).toBe(false);
    expect(inspect).toHaveBeenCalledTimes(reads);
  }
  fireEvent.click(go);
  expect(inspect.mock.calls.at(-1)?.[1]).toMatchObject({ kind: "blame", page: 3 });
  expect(screen.getByText("source line 2")).toBe(source);
  expect(scroll.scrollTop).toBe(77);
  expect(go.disabled).toBe(true);
  await act(async () => next.resolve(pageResult(3)));
  expect(document.activeElement?.getAttribute("aria-label")).toBe(
    "Open commit aaaaaaaa for line 7",
  );
  expect((document.activeElement as HTMLButtonElement).tabIndex).toBe(0);
  expect(scroll.scrollTop).toBe(0);
  fireEvent.change(input, { target: { value: "1" } });
  fireEvent.submit(form);
  await screen.findByText("source line 1");
  expect(inspect.mock.calls.at(-1)?.[1]).toMatchObject({ kind: "blame", page: 0 });
  expect(document.activeElement?.getAttribute("aria-label")).toBe(
    "Open commit aaaaaaaa for line 1",
  );
  expect(props.onCommit).not.toHaveBeenCalled();
  expect(props.action).not.toHaveBeenCalled();
});

it("keeps the reviewed blame page on a failed line jump and focuses the destination after retry", async () => {
  const { inspect, container, pageResult } = await setupBlameNavigation();
  const source = screen.getByText("source line 2");
  const scroll = container.querySelector<HTMLElement>(".blame-scroll")!;
  scroll.scrollTop = 77;
  inspect.mockRejectedValueOnce({ key: "gitOutput", detail: "Line lookup failed" });
  fireEvent.change(screen.getByRole("spinbutton", { name: "Line number" }), {
    target: { value: "5" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Go to line" }));
  await screen.findByText("Line lookup failed");
  expect(screen.getByText("source line 2")).toBe(source);
  expect(scroll.scrollTop).toBe(77);
  const retry = screen.getByRole("button", { name: "Retry" });
  retry.focus();
  const next = deferred<FileInspectionResult>();
  inspect.mockReturnValueOnce(next.promise);
  fireEvent.click(retry);
  expect(document.activeElement === screen.getByRole("spinbutton", { name: "Line number" })).toBe(
    true,
  );
  await act(async () => next.resolve(pageResult(2)));
  await screen.findByText("source line 5");
  expect(inspect.mock.calls.at(-1)?.[1]).toMatchObject({ kind: "blame", page: 2 });
  expect(document.activeElement?.getAttribute("aria-label")).toBe(
    "Open commit aaaaaaaa for line 5",
  );
});

it.each(["input", "row", "mode", "inactive"])(
  "does not apply an obsolete blame jump focus after changing %s",
  async (change) => {
    const { inspect, props, rerender, pageResult } = await setupBlameNavigation();
    const input = screen.getByRole("spinbutton", { name: "Line number" });
    const next = deferred<FileInspectionResult>();
    inspect.mockReturnValueOnce(next.promise);
    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Go to line" }));
    if (change === "input") {
      input.focus();
      fireEvent.change(input, { target: { value: "6" } });
    } else if (change === "row") {
      act(() => screen.getByRole("button", { name: "Open commit aaaaaaaa for line 2" }).focus());
    } else if (change === "mode") {
      fireEvent.click(screen.getByRole("button", { name: "Changes" }));
    } else rerender(<FileHistoryView {...props} active={false} />);
    await act(async () => next.resolve(pageResult(2)));
    if (change === "input") expect(document.activeElement).toBe(input);
    if (change === "mode") fireEvent.click(screen.getByRole("button", { name: "Blame" }));
    if (change === "inactive") rerender(<FileHistoryView {...props} active />);
    await screen.findByText("source line 5");
    expect(document.activeElement?.getAttribute("aria-label")).not.toBe(
      "Open commit aaaaaaaa for line 5",
    );
    expect(props.onCommit).not.toHaveBeenCalled();
  },
);

it.each(["path", "tools", "blur", "dialog", "hidden", "inert", "aria-hidden"])(
  "preserves focus after leaving a pending blame line jump for %s",
  async (destination) => {
    const { inspect, props, container, pageResult } = await setupBlameNavigation();
    const input = screen.getByRole<HTMLInputElement>("spinbutton", { name: "Line number" });
    input.focus();
    fireEvent.change(input, { target: { value: "5" } });
    const next = deferred<FileInspectionResult>();
    inspect.mockReturnValueOnce(next.promise);
    fireEvent.click(screen.getByRole("button", { name: "Go to line" }));
    const dialog = document.createElement("dialog");
    if (destination === "path") {
      screen.getByRole("textbox", { name: "Repository-relative file path" }).focus();
    } else if (destination === "tools") {
      screen.getByRole("button", { name: "External tools" }).focus();
    } else if (destination === "blur") input.blur();
    else if (destination === "dialog") {
      dialog.setAttribute("open", "");
      document.body.append(dialog);
    } else container.setAttribute(destination, destination === "aria-hidden" ? "true" : "");
    const focused = document.activeElement;
    try {
      await act(async () => next.resolve(pageResult(2)));
      // A browser may clear focus when its ancestor becomes hidden or inert.
      const clearedHiddenFocus =
        ["hidden", "inert", "aria-hidden"].includes(destination) &&
        document.activeElement === document.body;
      expect(
        document.activeElement === focused || clearedHiddenFocus,
        `Focus moved to ${document.activeElement?.tagName} ${document.activeElement?.getAttribute("aria-label") ?? ""}`,
      ).toBe(true);
      expect(screen.getByText("source line 5")).toBeTruthy();
      expect(inspect.mock.calls.filter(([, request]) => request.kind === "blame")).toHaveLength(2);
      expect(props.onCommit).not.toHaveBeenCalled();
      expect(props.action).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
      container.removeAttribute(destination);
    }
  },
);

it("does not request a blame line for an empty file", async () => {
  const { inspect } = await setupBlameNavigation(0);
  const reads = inspect.mock.calls.length;
  const input = screen.getByRole<HTMLInputElement>("spinbutton", { name: "Line number" });
  expect(input.disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Go to line" }).disabled).toBe(true);
  fireEvent.change(input, { target: { value: "1" } });
  fireEvent.submit(input.closest("form")!);
  expect(inspect).toHaveBeenCalledTimes(reads);
});

it.each(["diff", "blame"] as const)(
  "keeps the selected revision and %s page when the current catalog file is activated again",
  async (mode) => {
    const { inspect, props } = setup(renamed.id, ["old.txt", "other.txt"]);
    const file = await screen.findByRole("button", { name: "old.txt" });
    const original = inspect.getMockImplementation()!;
    inspect.mockImplementation(async (...args): Promise<FileInspectionResult> => {
      const request = args[1];
      if (request.kind === "history")
        return {
          kind: "history",
          data: {
            commits: [
              {
                ...old,
                id: renamed.id,
                shortId: renamed.shortId,
                subject: "Latest edit",
                path: request.file,
              },
              { ...old, path: request.file },
            ],
            hasMore: true,
          },
        };
      if (request.kind === "diff")
        return {
          kind: "diff",
          data: {
            text: `diff --git a/${request.file} b/${request.file}\n--- a/${request.file}\n+++ b/${request.file}\n@@ -1 +1 @@\n-before\n+reviewed content\n`,
            truncated: true,
            hunkToken: null,
          },
        };
      if (request.kind === "blame")
        return {
          kind: "blame",
          data: {
            page: request.page,
            pageSize: 300,
            totalLines: 600,
            hasMore: request.page === 0,
            lines: [
              {
                id: old.id,
                author: old.author,
                email: old.email,
                summary: old.subject,
                timestamp: 1_794_830_400,
                originalLine: request.page * 300 + 1,
                line: request.page * 300 + 1,
                text: `reviewed blame page ${request.page}`,
              },
            ],
          },
        };
      return original(...args);
    });
    fireEvent.click(file);
    const revision = await screen.findByRole("button", { name: /Original file/ });
    fireEvent.click(screen.getByRole("button", { name: "Load older file history" }));
    await act(async () => {});
    fireEvent.click(revision);
    await act(async () => {});
    if (mode === "diff") {
      fireEvent.change(screen.getByRole("combobox", { name: "Context" }), {
        target: { value: "10" },
      });
      await act(async () => {});
      fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Blame" }));
      await screen.findByText("reviewed blame page 0");
      fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
    }
    await act(async () => {});
    const reads = inspect.mock.calls.length;
    const contents =
      mode === "diff"
        ? screen.getByText("reviewed content")
        : screen.getByText("reviewed blame page 1");
    fireEvent.click(file);
    await act(async () => {});
    expect(revision.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(contents.textContent!)).toBe(contents);
    expect(document.activeElement).toBe(file);
    expect(inspect).toHaveBeenCalledTimes(reads);
    if (mode === "diff")
      expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("10");

    fireEvent.change(screen.getByRole("textbox", { name: "Repository-relative file path" }), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "other.txt" }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: /Latest edit/ }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "Changes" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(inspect).toHaveBeenCalledWith(
      "/repo",
      { kind: "history", revision: renamed.id, file: "other.txt", limit: 100 },
      expect.any(String),
      expect.any(Function),
    );
    expect(props.action).not.toHaveBeenCalled();
  },
);

async function setupCatalog() {
  const files = Array.from(
    { length: 10000 },
    (_, index) => `file-${String(index).padStart(5, "0")}.txt`,
  );
  files[files.length - 1] = 'folder/"한글"\t끝.txt';
  const result = setup(renamed.id, files);
  const first = await screen.findByRole("button", { name: files[0] });
  const scroll = result.container.querySelector<HTMLElement>(".file-catalog-list")!;
  Object.defineProperty(scroll, "clientHeight", { value: 320 });
  fireEvent.scroll(scroll);
  return { ...result, files, first, scroll };
}

it("navigates the full virtual file catalog without querying history until activation", async () => {
  const { first, files, scroll, inspect } = await setupCatalog();
  first.focus();
  fireEvent.keyDown(first, { key: "PageDown" });
  expect(document.activeElement?.getAttribute("title")).toBe(files[10]);
  fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
  expect(document.activeElement).toBe(first);
  for (let index = 0; index < 40; index++)
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement?.getAttribute("title")).toBe(files[40]);
  expect(scroll.scrollTop).toBeGreaterThan(0);
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(document.activeElement?.getAttribute("title")).toBe(files.at(-1));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement?.getAttribute("title")).toBe(files.at(-1));
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement?.getAttribute("title")).toBe(files[0]);
  fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
  expect(document.activeElement?.getAttribute("title")).toBe(files[0]);
  expect(scroll.querySelectorAll("button").length).toBeLessThan(50);
  expect(inspect.mock.calls.every(([, request]) => request.kind === "catalog")).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  fireEvent.click(document.activeElement!);
  await waitFor(() =>
    expect(inspect).toHaveBeenCalledWith(
      "/repo",
      { kind: "history", revision: renamed.id, file: files.at(-1), limit: 100 },
      expect.any(String),
      expect.any(Function),
    ),
  );
  expect(document.activeElement?.getAttribute("title")).toBe(files.at(-1));
  expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
});

it("resets catalog filtering to its first result without taking focus from the input", async () => {
  const { files, scroll, inspect } = await setupCatalog();
  expect(screen.getByText("Files: 10,000 of 10,000")).toBeTruthy();
  scroll.scrollTop = 250000;
  fireEvent.scroll(scroll);
  expect(screen.queryByRole("button", { name: files[0] })).toBeNull();
  const input = screen.getByRole("textbox", { name: "Repository-relative file path" });
  input.focus();
  fireEvent.change(input, { target: { value: "file-000" } });
  expect(scroll.scrollTop).toBe(0);
  expect(screen.getByRole("button", { name: files[0] })).toBeTruthy();
  expect(screen.getByText("Files: 100 of 10,000")).toBeTruthy();
  expect(document.activeElement).toBe(input);
  expect(inspect).toHaveBeenCalledTimes(1);
});

it("keeps one catalog tab stop and falls back to a visible row after scrolling", async () => {
  const { first, files, scroll, inspect, props } = await setupCatalog();
  const tabStops = () =>
    [...scroll.querySelectorAll<HTMLButtonElement>("button")]
      .filter((button) => button.tabIndex === 0)
      .map((button) => button.title);
  expect(tabStops()).toEqual([files[0]]);
  expect(screen.getByRole("group", { name: "Committed files" })).toBe(scroll);
  expect(document.getElementById(scroll.getAttribute("aria-describedby")!)?.textContent).toContain(
    "Press Enter or Space to open file history.",
  );
  act(() => first.focus());
  fireEvent.keyDown(first, { key: "ArrowDown" });
  expect(document.activeElement?.getAttribute("title")).toBe(files[1]);
  expect(tabStops()).toEqual([files[1]]);
  expect(scroll.querySelector('[aria-pressed="true"]')).toBeNull();
  const tools = screen.getByRole("button", { name: "External tools" });
  tools.focus();
  scroll.scrollTop = 8000 * 32;
  fireEvent.scroll(scroll);
  expect(tabStops()).toEqual([files[8000]]);
  expect(document.activeElement === tools).toBe(true);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(props.action).not.toHaveBeenCalled();
});

it.each([0, 20])("excludes overscan row %i from the catalog Tab entry point", async (index) => {
  const { files, scroll, inspect, props } = await setupCatalog();
  scroll.scrollTop = 32 * index;
  fireEvent.scroll(scroll);
  const previous = screen.getByRole<HTMLButtonElement>("button", { name: files[index] });
  act(() => previous.focus());
  const input = screen.getByRole("textbox", { name: "Repository-relative file path" });
  act(() => input.focus());
  scroll.scrollTop = 32 * 10;
  fireEvent.scroll(scroll);
  expect(previous.isConnected).toBe(true);
  expect(previous.tabIndex).toBe(-1);
  expect(scroll.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
  expect(scroll.querySelector('button[tabindex="0"]')?.getAttribute("title")).toBe(files[10]);
  expect(document.activeElement).toBe(input);
  expect(scroll.scrollTop).toBe(32 * 10);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(props.action).not.toHaveBeenCalled();
});

it("keeps catalog keyboard focus when scrolling removes its focused virtual row", async () => {
  const { first, files, scroll, inspect, props } = await setupCatalog();
  act(() => first.focus());
  scroll.scrollTop = 8000 * 32;
  fireEvent.scroll(scroll);
  expect(first.isConnected).toBe(false);
  expect(document.activeElement?.getAttribute("title")).toBe(files[8000]);
  expect(scroll.scrollTop).toBe(8000 * 32);
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement?.getAttribute("title")).toBe(files[8001]);
  expect(scroll.querySelector('[aria-pressed="true"]')).toBeNull();
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(props.action).not.toHaveBeenCalled();
});

it.each(["input", "blur", "dialog", "hidden", "inert", "aria-hidden", "inactive"])(
  "does not restore a removed catalog row's focus after %s takes precedence",
  async (destination) => {
    const { first, scroll, container, inspect, props, rerender } = await setupCatalog();
    act(() => first.focus());
    const input = screen.getByRole("textbox", { name: "Repository-relative file path" });
    const dialog = document.createElement("dialog");
    if (destination === "input") input.focus();
    else if (destination === "blur") first.blur();
    else if (destination === "dialog") {
      dialog.setAttribute("open", "");
      document.body.append(dialog);
    } else if (destination === "inactive") rerender(<FileHistoryView {...props} active={false} />);
    else container.setAttribute(destination, destination === "aria-hidden" ? "true" : "");
    try {
      scroll.scrollTop = 8000 * 32;
      fireEvent.scroll(scroll);
      expect(first.isConnected).toBe(false);
      expect(document.activeElement === (destination === "input" ? input : document.body)).toBe(
        true,
      );
      expect(scroll.scrollTop).toBe(8000 * 32);
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(props.action).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
      container.removeAttribute(destination);
    }
  },
);

it("keeps the chosen catalog file as the tab stop when its path filter is cleared", async () => {
  const { inspect, props, container } = setup(renamed.id, ["old.txt", "other.txt"]);
  const other = await screen.findByRole("button", { name: "other.txt" });
  const scroll = container.querySelector<HTMLElement>(".file-catalog-list")!;
  Object.defineProperty(scroll, "clientHeight", { value: 320 });
  fireEvent.scroll(scroll);
  fireEvent.click(other);
  await screen.findByRole("button", { name: /Original file/ });
  await act(async () => {});
  const reads = inspect.mock.calls.length;
  const input = screen.getByRole("textbox", { name: "Repository-relative file path" });
  input.focus();
  fireEvent.change(input, { target: { value: "" } });
  const buttons = [...container.querySelectorAll<HTMLButtonElement>(".file-catalog-list button")];
  expect(buttons.filter((button) => button.tabIndex === 0).map((button) => button.title)).toEqual([
    "other.txt",
  ]);
  expect(other.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement === input).toBe(true);
  expect(inspect).toHaveBeenCalledTimes(reads);
  expect(props.action).not.toHaveBeenCalled();
});

it("explains an empty catalog filter without losing the reviewed revision or querying Git", async () => {
  const { inspect, props } = setup(renamed.id, ["old.txt", "other.txt"]);
  fireEvent.click(await screen.findByRole("button", { name: "old.txt" }));
  const revision = await screen.findByRole("button", { name: /Original file/ });
  await act(async () => {});
  const reads = inspect.mock.calls.length;
  const input = screen.getByRole("textbox", { name: "Repository-relative file path" });
  input.focus();
  fireEvent.change(input, { target: { value: "missing" } });
  expect(screen.getByText("Files: 0 of 2")).toBeTruthy();
  expect(screen.getByText("No matching files")).toBeTruthy();
  expect(screen.queryByText("No files at this revision.")).toBeNull();
  expect(revision.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "" } });
  expect(screen.getByText("Files: 2 of 2")).toBeTruthy();
  expect(screen.queryByText("No matching files")).toBeNull();
  expect(screen.getByRole("button", { name: "old.txt" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: /Original file/ })).toBe(revision);
  expect(inspect).toHaveBeenCalledTimes(reads);
  expect(props.action).not.toHaveBeenCalled();
});

it("distinguishes an empty revision from a pending, failed, or unavailable catalog", async () => {
  const { inspect, props, container, rerender } = setup(null, []);
  const list = container.querySelector(".file-catalog-list")!;
  expect(screen.queryByText("No files at this revision.")).toBeNull();
  const failed = deferred<FileInspectionResult>();
  inspect.mockReturnValueOnce(failed.promise);
  rerender(<FileHistoryView {...props} head={renamed.id} />);
  expect(list.getAttribute("aria-busy")).toBe("true");
  expect(screen.queryByText("No files at this revision.")).toBeNull();
  expect(screen.queryByText("Files: 0 of 0")).toBeNull();
  await act(async () => failed.reject({ key: "operationInterrupted" }));
  expect(list.getAttribute("aria-busy")).toBe("false");
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.queryByText("No files at this revision.")).toBeNull();
  const empty = deferred<FileInspectionResult>();
  inspect.mockReturnValueOnce(empty.promise);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(list.getAttribute("aria-busy")).toBe("true");
  await act(async () =>
    empty.resolve({ kind: "catalog", data: { revision: renamed.id, files: [] } }),
  );
  expect(screen.getByText("No files at this revision.")).toBeTruthy();
  expect(screen.getByText("Files: 0 of 0")).toBeTruthy();
  expect(list.getAttribute("aria-busy")).toBe("false");
  const next = deferred<FileInspectionResult>();
  inspect.mockReturnValueOnce(next.promise);
  rerender(<FileHistoryView {...props} head={old.id} />);
  expect(screen.queryByText("No files at this revision.")).toBeNull();
  expect(screen.queryByText("Files: 0 of 0")).toBeNull();
  await act(async () =>
    next.resolve({ kind: "catalog", data: { revision: old.id, files: ["old.txt"] } }),
  );
  expect(screen.getByText("Files: 1 of 1")).toBeTruthy();
  expect(screen.queryByText("No files at this revision.")).toBeNull();
});

it("sizes catalog page movement to rendered rows and leaves modified or composing keys alone", async () => {
  const { files, first, scroll } = await setupCatalog();
  const bounds = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const rect = bounds.call(this);
    return this.matches("[data-virtual-row]") ? { ...rect, height: 64 } : rect;
  });
  fireEvent.scroll(scroll);
  first.focus();
  for (const modifier of [
    { ctrlKey: true },
    { altKey: true },
    { metaKey: true },
    { shiftKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ]) {
    expect(fireEvent.keyDown(first, { key: "End", ...modifier })).toBe(true);
    expect(document.activeElement).toBe(first);
  }
  fireEvent.keyDown(first, { key: "PageDown" });
  expect(document.activeElement?.getAttribute("title")).toBe(files[5]);
  fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
  expect(document.activeElement).toBe(first);
});

it("keeps blame source and commit navigation usable when author dates cannot be displayed", async () => {
  const { inspect, props } = setup();
  const file = await screen.findByRole("button", { name: "old.txt" });
  const original = inspect.getMockImplementation()!;
  const lines = [9e12, -9e12, 1_794_830_400].map((timestamp, index) => ({
    id: old.id,
    author: old.author,
    email: old.email,
    timestamp,
    summary: old.subject,
    originalLine: index + 1,
    line: index + 1,
    text: `source line ${index + 1}`,
  }));
  inspect.mockImplementation((...args) => {
    if (args[1].kind === "history")
      return Promise.resolve({
        kind: "history",
        data: {
          commits: [{ ...old, date: "287168-08-24T16:00:00Z" }],
          hasMore: false,
        },
      });
    if (args[1].kind === "blame")
      return Promise.resolve({
        kind: "blame",
        data: { lines, page: 0, pageSize: 300, totalLines: 3, hasMore: false },
      });
    return original(...args);
  });
  fireEvent.click(file);
  const revision = await screen.findByRole("button", { name: /Original file/ });
  expect(revision.textContent).toContain("Date unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Blame" }));
  await screen.findByText("source line 3");
  for (const line of lines) expect(screen.getByText(line.text)).toBeTruthy();
  const commits = screen.getAllByRole("button", { name: /^Open commit aaaaaaaa for line / });
  expect(commits[0].title).toContain("Date unavailable");
  expect(commits[1].title).toContain("Date unavailable");
  expect(commits[2].title).not.toContain("Date unavailable");
  fireEvent.click(commits[0]);
  expect(props.onCommit).toHaveBeenCalledWith(lines[0]);
});

it("navigates blame rows without opening commits and exposes one named tab stop", async () => {
  const { inspect, props, container } = setup();
  const file = await screen.findByRole("button", { name: "old.txt" });
  const original = inspect.getMockImplementation()!;
  const lines = Array.from({ length: 5 }, (_, index) => ({
    id: old.id,
    author: old.author,
    email: old.email,
    timestamp: 1_794_830_400,
    summary: old.subject,
    originalLine: index + 10,
    line: index + 1,
    text: `source line ${index + 1}`,
  }));
  inspect.mockImplementation((...args) =>
    args[1].kind === "blame"
      ? Promise.resolve({
          kind: "blame",
          data: { lines, page: 0, pageSize: 300, totalLines: 5, hasMore: false },
        })
      : original(...args),
  );
  fireEvent.click(file);
  await screen.findByRole("button", { name: /Original file/ });
  fireEvent.click(screen.getByRole("button", { name: "Blame" }));
  await screen.findByText("source line 5");
  const scroll = container.querySelector<HTMLElement>(".blame-scroll")!;
  Object.defineProperty(scroll, "clientHeight", { value: 100 });
  const buttons = lines.map((line) =>
    screen.getByRole<HTMLButtonElement>("button", {
      name: `Open commit aaaaaaaa for line ${line.line}`,
    }),
  );
  [0, 30, 90, 140, 200].forEach((top, index) => {
    vi.spyOn(buttons[index], "getBoundingClientRect").mockReturnValue({ top } as DOMRect);
  });
  const reads = inspect.mock.calls.length;
  expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1, -1, -1, -1]);
  act(() => buttons[0].focus());
  for (const [key, index] of [
    ["ArrowDown", 1],
    ["ArrowUp", 0],
    ["PageDown", 3],
    ["PageUp", 2],
    ["End", 4],
    ["ArrowDown", 4],
    ["Home", 0],
    ["ArrowUp", 0],
  ] as const) {
    expect(fireEvent.keyDown(document.activeElement!, { key })).toBe(false);
    expect(document.activeElement).toBe(buttons[index]);
    expect(buttons.map((button) => button.tabIndex)).toEqual(
      buttons.map((_, position) => (position === index ? 0 : -1)),
    );
    expect(props.onCommit).not.toHaveBeenCalled();
  }
  for (const extra of [
    { ctrlKey: true },
    { metaKey: true },
    { altKey: true },
    { shiftKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ]) {
    expect(fireEvent.keyDown(buttons[0], { key: "End", ...extra })).toBe(true);
    expect(document.activeElement).toBe(buttons[0]);
  }
  const consumed = new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true });
  consumed.preventDefault();
  fireEvent(buttons[0], consumed);
  expect(document.activeElement).toBe(buttons[0]);
  expect(inspect).toHaveBeenCalledTimes(reads);
  expect(props.onCommit).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(buttons[0], { key: "Enter" })).toBe(true);
  fireEvent.click(buttons[0]);
  expect(props.onCommit).toHaveBeenCalledExactlyOnceWith(lines[0]);
  expect(props.action).not.toHaveBeenCalled();
});

it("previews renamed and deleted historical images while keeping the text patch available", async () => {
  const { inspect, props } = setup(renamed.id, ["new.svg"]);
  const file = await screen.findByRole("button", { name: "new.svg" });
  const original = inspect.getMockImplementation()!;
  const moved = { ...renamed, path: "new.svg", previousPath: "old.svg" };
  const deleted = {
    ...moved,
    id: "c".repeat(40),
    subject: "Delete image",
    previousPath: null,
    deleted: true,
  };
  const dataUrl = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg"/>')}`;
  const image = { dataUrl, size: 41, error: null };
  let imageReads = 0;
  inspect.mockImplementation(async (...args): Promise<FileInspectionResult> => {
    const request = args[1];
    if (request.kind === "history")
      return { kind: "history", data: { commits: [deleted, moved], hasMore: false } };
    if (request.kind === "diff") {
      imageReads++;
      return {
        kind: "diff",
        data: {
          text: "diff --git a/old.svg b/new.svg\nsimilarity index 100%\nrename from old.svg\nrename to new.svg\n",
          truncated: false,
          hunkToken: null,
          images: [
            {
              path: request.file,
              originalPath: request.previousPath,
              before:
                imageReads === 1 ? { dataUrl: null, size: 41, error: "lfsImageMissing" } : image,
              after: request.revision === deleted.id ? null : image,
            },
          ],
        },
      };
    }
    return original(...args);
  });
  fireEvent.click(file);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(
    (await screen.findByRole("img", { name: "new.svg before changes" })).getAttribute("src"),
  ).toBe(dataUrl);
  expect(screen.getAllByRole("img")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Blame" }).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /^Rename file/ }));
  expect(
    (await screen.findByRole("img", { name: "old.svg before changes" })).getAttribute("src"),
  ).toBe(dataUrl);
  expect(screen.getByRole("img", { name: "new.svg after changes" }).getAttribute("src")).toBe(
    dataUrl,
  );
  expect(inspect.mock.calls.at(-1)?.[1]).toMatchObject({
    kind: "diff",
    file: "new.svg",
    previousPath: "old.svg",
    revision: moved.id,
  });
  fireEvent.click(screen.getByRole("button", { name: "Text diff" }));
  expect(screen.getByText("rename from old.svg")).toBeTruthy();
  expect(screen.queryByRole("img")).toBeNull();
  expect(props.action).not.toHaveBeenCalled();
});

it("retains the reviewed patch and scroll position while expanding, failing, and retrying", async () => {
  const { inspect, container } = setup();
  const file = await screen.findByRole("button", { name: "old.txt" });
  const original = inspect.getMockImplementation()!;
  const patch = (count: number) => ({
    text: `diff --git a/old.txt b/old.txt\n--- /dev/null\n+++ b/old.txt\n@@ -0,0 +1,${count} @@\n${Array.from({ length: count }, (_, i) => `+line ${i}`).join("\n")}\n`,
    truncated: count === 80,
    hunkToken: null,
  });
  inspect.mockImplementation(async (...args) =>
    args[1].kind === "diff" ? { kind: "diff", data: patch(80) } : original(...args),
  );
  fireEvent.click(file);
  await screen.findByText("line 0");
  const scroll = container.querySelector<HTMLElement>(".review-scroll")!;
  Object.defineProperty(scroll, "clientHeight", { value: 168 });
  scroll.scrollTop = 420;
  fireEvent.scroll(scroll);
  const line = screen.getByText("line 20");
  const more = deferred<FileInspectionResult>();
  const retry = deferred<FileInspectionResult>();
  inspect.mockReturnValueOnce(more.promise).mockReturnValueOnce(retry.promise);
  fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
  expect(screen.getByText("line 20")).toBe(line);
  expect(scroll.scrollTop).toBe(420);
  expect(scroll.getAttribute("aria-busy")).toBe("true");
  await act(async () => more.reject({ key: "operationInterrupted" }));
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByText("line 20")).toBe(line);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Load more diff" }).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("line 20")).toBe(line);
  expect(inspect.mock.calls.at(-1)![1]).toMatchObject({ kind: "diff", options: { page: 1 } });
  await act(async () => retry.resolve({ kind: "diff", data: patch(160) }));
  expect(scroll.scrollTop).toBe(420);
  expect(screen.getByText("line 20")).toBe(line);
  expect(screen.queryByRole("button", { name: "Load more diff" })).toBeNull();
  inspect.mockReturnValue(new Promise(() => {}));
  fireEvent.change(screen.getByRole("combobox", { name: "Context" }), { target: { value: "all" } });
  expect(screen.queryByText("line 20")).toBeNull();
});

it("retains blame on failed navigation and retries the adjacent page without skipping lines", async () => {
  const { inspect, container } = setup();
  const file = await screen.findByRole("button", { name: "old.txt" });
  const original = inspect.getMockImplementation()!;
  function blamePage(page: number): FileInspectionResult {
    return {
      kind: "blame",
      data: {
        page,
        pageSize: 300,
        totalLines: 901,
        hasMore: page < 3,
        lines: Array.from({ length: 2 }, (_, index) => ({
          id: old.id,
          author: old.author,
          email: old.email,
          timestamp: 1_794_830_400,
          summary: old.subject,
          originalLine: index + 1,
          line: 300 * page + index + 1,
          text: `source page ${page}${index ? " second line" : ""}`,
        })),
      },
    };
  }
  inspect.mockImplementation((...args) =>
    args[1].kind === "blame" ? Promise.resolve(blamePage(args[1].page)) : original(...args),
  );
  fireEvent.click(file);
  await screen.findByRole("button", { name: /Original file/ });
  fireEvent.click(screen.getByRole("button", { name: "Blame" }));
  const first = await screen.findByText("source page 0");
  const scroll = container.querySelector<HTMLElement>(".blame-scroll")!;
  const tabStops = () =>
    [...scroll.querySelectorAll<HTMLButtonElement>("[data-blame-commit]")]
      .filter((button) => button.tabIndex === 0)
      .map((button) => button.getAttribute("aria-label"));
  act(() => screen.getByRole("button", { name: "Open commit aaaaaaaa for line 2" }).focus());
  expect(tabStops()).toEqual(["Open commit aaaaaaaa for line 2"]);
  scroll.scrollTop = 200;
  const forward = deferred<FileInspectionResult>();
  inspect.mockReturnValueOnce(forward.promise);
  fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
  expect(screen.getByText("source page 0")).toBe(first);
  expect(scroll.scrollTop).toBe(200);
  expect(scroll.getAttribute("aria-busy")).toBe("true");
  expect(tabStops()).toEqual(["Open commit aaaaaaaa for line 2"]);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Next lines" }).disabled).toBe(true);
  await act(async () => forward.reject({ key: "operationInterrupted" }));
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByText("source page 0")).toBe(first);
  expect(tabStops()).toEqual(["Open commit aaaaaaaa for line 2"]);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Previous lines" }).disabled).toBe(
    true,
  );
  // A focus request made as the new viewport becomes visible must survive
  // its page initialization, even before passive effects have finished.
  vi.spyOn(scroll, "scrollTo").mockImplementationOnce(() => {
    scroll.scrollTop = 0;
    screen.getByRole("button", { name: "Open commit aaaaaaaa for line 302" }).focus();
  });
  fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
  await screen.findByText("source page 1");
  expect(tabStops()).toEqual(["Open commit aaaaaaaa for line 302"]);
  expect(scroll.scrollTop).toBe(0);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(inspect.mock.calls.at(-1)?.[1]).toMatchObject({ kind: "blame", page: 1 });
  const backward = deferred<FileInspectionResult>();
  inspect.mockReturnValueOnce(backward.promise);
  fireEvent.click(screen.getByRole("button", { name: "Previous lines" }));
  expect(screen.getByText("source page 1")).toBeTruthy();
  await act(async () => backward.reject({ key: "operationInterrupted" }));
  expect(tabStops()).toEqual(["Open commit aaaaaaaa for line 302"]);
  fireEvent.click(screen.getByRole("button", { name: "Previous lines" }));
  await screen.findByText("source page 0");
  expect(tabStops()).toEqual(["Open commit aaaaaaaa for line 1"]);
  expect(inspect.mock.calls.at(-1)?.[1]).toMatchObject({ kind: "blame", page: 0 });
  fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
  await screen.findByText("source page 1");
  expect(tabStops()).toEqual(["Open commit aaaaaaaa for line 301"]);
  inspect.mockRejectedValueOnce({ key: "operationInterrupted" });
  fireEvent.click(screen.getByRole("button", { name: "Previous lines" }));
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
  await screen.findByText("source page 2");
  expect(inspect.mock.calls.at(-1)?.[1]).toMatchObject({ kind: "blame", page: 2 });
});

it("preserves the selected revision and blame page while loading older file history", async () => {
  const { inspect, container } = setup();
  const file = await screen.findByRole("button", { name: "old.txt" });
  const latest = { ...old, id: "b".repeat(40), subject: "Latest edit" };
  inspect.mockImplementation(async (_path, request): Promise<FileInspectionResult> => {
    if (request.kind === "history")
      return { kind: "history", data: { commits: [latest, old], hasMore: true } };
    if (request.kind === "blame")
      return {
        kind: "blame",
        data: {
          page: request.page,
          pageSize: 300,
          totalLines: 301,
          hasMore: request.page === 0,
          lines: [
            {
              id: old.id,
              author: old.author,
              email: old.email,
              timestamp: 1_794_830_400,
              summary: old.subject,
              originalLine: 1,
              line: request.page === 0 ? 1 : 301,
              text: request.page === 0 ? "first page" : "retained blame page",
            },
          ],
        },
      };
    return { kind: "diff", data: { text: "", truncated: false, hunkToken: null } };
  });
  fireEvent.click(file);
  fireEvent.click(await screen.findByRole("button", { name: /Original file/ }));
  fireEvent.click(screen.getByRole("button", { name: "Blame" }));
  await screen.findByText("first page");
  fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
  const source = await screen.findByText("retained blame page");
  const list = container.querySelector<HTMLElement>(".file-revisions-list")!;
  list.scrollTop = 200;
  const more = deferred<FileInspectionResult>();
  inspect.mockReturnValueOnce(more.promise);
  fireEvent.click(screen.getByRole("button", { name: "Load older file history" }));
  const focused = screen.getByRole<HTMLButtonElement>("button", { name: /Original file/ });
  focused.focus();
  expect(screen.getByText("retained blame page")).toBe(source);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Load older file history" }).disabled,
  ).toBe(true);
  expect(list.scrollTop).toBe(200);
  expect(focused.tabIndex).toBe(0);
  await act(async () =>
    more.resolve({
      kind: "history",
      data: {
        commits: [latest, old, { ...old, id: "c".repeat(40), subject: "Even older" }],
        hasMore: false,
      },
    }),
  );
  expect(screen.getByRole("button", { name: /Original file/ }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(screen.getByText("retained blame page")).toBe(source);
  expect(screen.getByRole("button", { name: /Even older/ })).toBeTruthy();
  expect(document.activeElement === focused).toBe(true);
  expect(list.querySelector('[data-file-revision][tabindex="0"]') === focused).toBe(true);
  expect(list.querySelectorAll('[data-file-revision][tabindex="0"]')).toHaveLength(1);
  expect(list.scrollTop).toBe(200);
  expect(inspect.mock.calls.filter(([, request]) => request.kind === "blame")).toHaveLength(2);
});

it("labels an untitled file revision without changing the commit or historical path used for inspection", async () => {
  const { inspect, props } = setup();
  const file = await screen.findByRole("button", { name: "old.txt" });
  const original = inspect.getMockImplementation()!;
  inspect.mockImplementation(async (...args): Promise<FileInspectionResult> =>
    args[1].kind === "history"
      ? { kind: "history", data: { commits: [{ ...old, subject: "" }], hasMore: false } }
      : original(...args),
  );
  fireEvent.click(file);
  const row = await screen.findByRole<HTMLButtonElement>("button", { name: /^\(No subject\)/ });
  expect(row.tabIndex).toBe(0);
  expect(row.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("aaaaaaa · (No subject)")).toBeTruthy();
  await act(async () => {});
  expect(
    inspect.mock.calls
      .filter(([, request]) => request.kind === "diff")
      .map(([, request]) => request),
  ).toEqual([
    {
      kind: "diff",
      revision: old.id,
      file: old.path,
      previousPath: null,
      options: { page: 0, ignoreWhitespace: false },
    },
  ]);
  expect(props.action).not.toHaveBeenCalled();
});

it("does not report the file-history limit while its final read is pending or failed", async () => {
  const { inspect } = setup();
  const file = await screen.findByRole("button", { name: "old.txt" });
  const original = inspect.getMockImplementation()!;
  inspect.mockImplementation((...args) =>
    args[1].kind === "history"
      ? Promise.resolve({ kind: "history", data: { commits: [old], hasMore: true } })
      : original(...args),
  );
  fireEvent.click(file);
  await screen.findByRole("button", { name: /Original file/ });
  for (let page = 1; page < 19; page++) {
    fireEvent.click(screen.getByRole("button", { name: "Load older file history" }));
    await act(async () => {});
  }
  const last = deferred<FileInspectionResult>();
  inspect.mockReturnValueOnce(last.promise);
  fireEvent.click(screen.getByRole("button", { name: "Load older file history" }));
  expect(screen.queryByText(/2,000/)).toBeNull();
  await act(async () => last.reject({ key: "operationInterrupted" }));
  expect(screen.queryByText(/2,000/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText(/2,000/)).toBeTruthy();
});

it("browses an explicit revision with no HEAD and pins history to its resolved commit", async () => {
  const { inspect, props } = setup(null);
  expect(inspect).not.toHaveBeenCalled();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Show file history" }).disabled,
  ).toBe(true);
  expect(screen.getByText(/HEAD has no commit yet/)).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Revision (branch, tag, or commit)" }), {
    target: { value: "release" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Show file history" }));
  fireEvent.click(await screen.findByRole("button", { name: "old.txt" }));
  await screen.findByRole("button", { name: /Original file/ });
  expect(screen.queryByText(/HEAD has no commit yet/)).toBeNull();
  expect(screen.getByText("Files at release:").textContent).toContain(old.id);
  expect(inspect).toHaveBeenCalledWith(
    "/repo",
    { kind: "catalog", revision: "release" },
    expect.any(String),
    expect.any(Function),
  );
  expect(inspect).toHaveBeenCalledWith(
    "/repo",
    { kind: "history", revision: old.id, file: "old.txt", limit: 100 },
    expect.any(String),
    expect.any(Function),
  );
  expect(props.action).not.toHaveBeenCalled();
});

it("follows HEAD after an explicit HEAD query and ignores an obsolete catalog reply", async () => {
  const { props, inspect, rerender } = setup();
  await screen.findByRole("button", { name: "old.txt" });
  fireEvent.click(screen.getByRole("button", { name: "Show file history" }));
  await act(async () => {});
  expect(inspect).toHaveBeenLastCalledWith(
    "/repo",
    { kind: "catalog", revision: renamed.id },
    expect.any(String),
    expect.any(Function),
  );
  const obsolete = deferred<FileInspectionResult>();
  inspect.mockImplementationOnce((_path, _request, _id, progress) => {
    progress(0);
    return obsolete.promise;
  });
  rerender(<FileHistoryView {...props} head={"c".repeat(40)} />);
  const cancelledId = inspect.mock.calls.at(-1)![2];
  rerender(<FileHistoryView {...props} head={"d".repeat(40)} />);
  await act(async () => {});
  expect(git.cancelTransfer).toHaveBeenCalledWith(cancelledId);
  expect(inspect).toHaveBeenLastCalledWith(
    "/repo",
    { kind: "catalog", revision: "d".repeat(40) },
    expect.any(String),
    expect.any(Function),
  );
  expect(screen.getByText("Files at HEAD:").textContent).toContain("d".repeat(40));
  await act(async () =>
    obsolete.resolve({
      kind: "catalog",
      data: { revision: "c".repeat(40), files: ["obsolete.txt"] },
    }),
  );
  expect(screen.queryByRole("button", { name: "obsolete.txt" })).toBeNull();
});

it("retains an explicit branch snapshot across HEAD changes and blocks submits while busy", async () => {
  const { props, inspect, rerender } = setup();
  await screen.findByRole("button", { name: "old.txt" });
  const revision = screen.getByRole("textbox", { name: "Revision (branch, tag, or commit)" });
  fireEvent.change(revision, { target: { value: "release" } });
  fireEvent.click(screen.getByRole("button", { name: "Show file history" }));
  await act(async () => {});
  inspect.mockClear();
  rerender(<FileHistoryView {...props} head={null} />);
  await act(async () => {});
  expect(inspect).not.toHaveBeenCalled();
  expect(screen.getByText("Files at release:").textContent).toContain(old.id);
  rerender(<FileHistoryView {...props} head={null} busy />);
  fireEvent.change(revision, { target: { value: "other" } });
  fireEvent.submit(revision.closest("form")!);
  await act(async () => {});
  expect(inspect).not.toHaveBeenCalled();
  rerender(<FileHistoryView {...props} head={null} />);
  await act(async () => {});
  expect(inspect).toHaveBeenLastCalledWith(
    "/repo",
    { kind: "catalog", revision: "release" },
    expect.any(String),
    expect.any(Function),
  );
  expect(screen.getByText("Files at release:").textContent).toContain(old.id);
});
