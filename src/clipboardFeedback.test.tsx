import { useLayoutEffect, useRef, useState, type PropsWithChildren } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";
import ComparisonView from "./ComparisonView";
import ConflictView, { type ConflictDrafts } from "./ConflictView";
import DiffView from "./DiffView";
import { git } from "./lib/git";
import { deferred, fileChange, snapshot } from "./test/fixtures";
import ConflictDraftsView from "./workspace/ConflictDraftsView";
import FileSection from "./workspace/FileSection";
import { selectFile } from "./workspace/selection";

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollTo = function (options?: number | ScrollToOptions, y?: number) {
    this.scrollTop = typeof options === "number" ? (y ?? 0) : (options?.top ?? this.scrollTop);
  };
});

// Click against the newly committed view before passive effects clean up its
// previous scope. This makes the rendering/clipboard race deterministic.
function CopyOnLayout({
  copy,
  label,
  children,
}: PropsWithChildren<{ copy: boolean; label: string }>) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (copy) within(root.current!).getByRole("button", { name: label }).click();
  }, [copy, label]);
  return <div ref={root}>{children}</div>;
}

function clipboard() {
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return writeText;
}

const patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n";
const conflict = {
  base: null,
  current: "before\r\n",
  incoming: null,
  result: "before\r\n",
  token: "reviewed",
  markerSize: 7,
};

it.each(
  (["paths", "diff", "conflict"] as const).flatMap((surface) =>
    (["success", "failure"] as const).map((outcome) => ({ surface, outcome })),
  ),
)(
  "ignores late $surface clipboard $outcome after leaving and returning to the tab",
  async ({ surface, outcome }) => {
    const pending = deferred<void>();
    const writeText = clipboard().mockReturnValueOnce(pending.promise);
    const action = vi.fn().mockResolvedValue(undefined);
    const select = vi.fn();
    const read = vi.spyOn(git, "conflict").mockResolvedValue(conflict);
    const drafts: ConflictDrafts = new Map();
    const files = [fileChange("a")];
    const selection = selectFile("a", false);
    const collapsed = new Set<string>();
    const loadMore = vi.fn();
    const view = (active: boolean) =>
      surface === "paths" ? (
        <FileSection
          id="files"
          kind="unstaged"
          files={files}
          expanded
          onToggle={vi.fn()}
          query=""
          collapsed={collapsed}
          onCollapse={vi.fn()}
          selection={selection}
          onSelect={select}
          busy={false}
          inFlight={{ current: false }}
          action={action}
          active={active}
        />
      ) : surface === "conflict" ? (
        <ConflictView
          path="/repo"
          file={files[0]}
          busy={false}
          action={action}
          onEditor={vi.fn()}
          onTools={vi.fn()}
          drafts={drafts}
          active={active}
        />
      ) : (
        <DiffView
          title="a.txt"
          diff={{ text: patch, truncated: false, hunkToken: null }}
          error={null}
          pending={false}
          selection={{ kind: "commit", id: "a".repeat(40) }}
          split={false}
          setSplit={vi.fn()}
          busy={false}
          page={0}
          loadMore={loadMore}
          ignoreWhitespace={false}
          active={active}
        />
      );
    const label =
      surface === "paths"
        ? "Copy selected paths (1)"
        : surface === "conflict"
          ? "Copy result"
          : "Copy diff";
    const success =
      surface === "paths" ? "Paths copied: 1" : surface === "conflict" ? "Copied" : "Diff copied";
    const { rerender } = render(view(true));
    const copy = await screen.findByRole<HTMLButtonElement>("button", { name: label });
    const input =
      surface === "conflict"
        ? screen.getByRole<HTMLTextAreaElement>("textbox")
        : surface === "diff"
          ? screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" })
          : null;
    if (input) {
      fireEvent.change(input, {
        target: { value: surface === "conflict" ? "retained conflict draft" : "new" },
      });
      input.scrollTop = 120;
    }
    fireEvent.click(copy);
    const original = [...drafts];
    const text = writeText.mock.calls[0][0];
    rerender(view(false));
    expect(copy.disabled).toBe(true);
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledOnce();
    rerender(view(true));
    await act(async () => {
      if (outcome === "success") pending.resolve();
      else pending.reject(new Error("obsolete clipboard failure"));
    });
    expect(screen.queryByText(success)).toBeNull();
    expect(screen.queryByText("obsolete clipboard failure")).toBeNull();
    expect(screen.getByRole("button", { name: label }) === copy).toBe(true);
    if (input) {
      expect(input.isConnected).toBe(true);
      expect(input.value).toBe(surface === "conflict" ? "retained conflict draft" : "new");
      expect(input.scrollTop).toBe(120);
    }
    writeText.mockResolvedValueOnce(undefined);
    fireEvent.click(copy);
    await screen.findByText(success);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(text);
    expect([...drafts]).toEqual(original);
    expect(action).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(loadMore).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(surface === "conflict" ? 1 : 0);
  },
);

it("keeps feedback when copying a Diff as its pending read completes", async () => {
  const writeText = clipboard();
  const action = vi.fn();
  const props = {
    title: "a.txt",
    diff: { text: patch, truncated: false, hunkToken: null },
    error: null,
    selection: { kind: "commit" as const, id: "a".repeat(40) },
    split: false,
    setSplit: vi.fn(),
    busy: false,
    page: 0,
    loadMore: vi.fn(),
    ignoreWhitespace: false,
    action,
  };
  const contents = (copy: boolean) => (
    <CopyOnLayout copy={copy} label="Copy diff">
      <DiffView {...props} pending={!copy} />
    </CopyOnLayout>
  );
  const { rerender } = render(contents(false));
  rerender(contents(true));
  await act(async () => {});
  expect(writeText).toHaveBeenCalledExactlyOnceWith(patch);
  expect(screen.queryByText("Diff copied") !== null).toBe(true);
  expect(action).not.toHaveBeenCalled();
  expect(props.loadMore).not.toHaveBeenCalled();
});

it("keeps feedback when copying a newly selected file path", async () => {
  const writeText = clipboard();
  const props = {
    id: "files",
    kind: "unstaged" as const,
    files: [fileChange("a", ".", "M")],
    expanded: true,
    onToggle: vi.fn(),
    query: "",
    collapsed: new Set<string>(),
    onCollapse: vi.fn(),
    onSelect: vi.fn(),
    busy: false,
    inFlight: { current: false },
    action: vi.fn(),
  };
  const selected = selectFile("a", false);
  const contents = (copy: boolean) => (
    <CopyOnLayout copy={copy} label="Copy selected paths (1)">
      <FileSection {...props} selection={copy ? selected : null} />
    </CopyOnLayout>
  );
  const { rerender } = render(contents(false));
  rerender(contents(true));
  await act(async () => {});
  expect(writeText).toHaveBeenCalledExactlyOnceWith("a.txt");
  expect(screen.queryByText("Paths copied: 1") !== null).toBe(true);
  expect(props.action).not.toHaveBeenCalled();
  expect(props.onSelect).not.toHaveBeenCalled();
});

it("keeps feedback when copying an updated saved conflict draft", async () => {
  const writeText = clipboard();
  const onChange = vi.fn();
  const drafts: ConflictDrafts = new Map([
    ["a", { path: "a.txt", conflict, result: "first draft" }],
  ]);
  const contents = (copy: boolean) => (
    <CopyOnLayout copy={copy} label="Copy draft">
      <ConflictDraftsView drafts={drafts} onChange={onChange} />
    </CopyOnLayout>
  );
  const { rerender } = render(contents(false));
  drafts.set("a", { path: "a.txt", conflict, result: "updated\r\ndraft" });
  rerender(contents(true));
  await act(async () => {});
  expect(writeText).toHaveBeenCalledExactlyOnceWith("updated\r\ndraft");
  expect(screen.queryByText("Copied") !== null).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
});

it("keeps feedback when copying a newly edited conflict result", async () => {
  const writeText = clipboard();
  const read = vi.spyOn(git, "conflict").mockResolvedValue(conflict);
  const drafts: ConflictDrafts = new Map();
  const props = {
    path: "/repo",
    file: { ...fileChange("a"), conflict: true },
    busy: false,
    action: vi.fn(),
    onEditor: vi.fn(),
    onTools: vi.fn(),
    drafts,
  };
  function Harness() {
    const [copy, setCopy] = useState(false);
    return (
      <CopyOnLayout copy={copy} label="Copy result">
        <ConflictView {...props} onDraftChange={() => setCopy(true)} />
      </CopyOnLayout>
    );
  }
  render(<Harness />);
  fireEvent.change(await screen.findByRole("textbox"), { target: { value: "updated\n" } });
  await act(async () => {});
  expect(writeText).toHaveBeenCalledExactlyOnceWith("updated\r\n");
  expect(screen.queryByText("Copied") !== null).toBe(true);
  expect(drafts.get("a")?.result).toBe("updated\r\n");
  expect(read).toHaveBeenCalledTimes(1);
  expect(props.action).not.toHaveBeenCalled();
});

it("keeps feedback when copying paths immediately after reactivating a comparison", async () => {
  const writeText = clipboard();
  const repo = snapshot();
  repo.status.upstream = "origin/main";
  const compare = vi.spyOn(git, "compare").mockResolvedValue({
    base: "a".repeat(40),
    target: "b".repeat(40),
    files: [{ id: "a", path: "a.txt", originalPath: null, additions: 1, deletions: 1 }],
  });
  vi.spyOn(git, "compareFile").mockResolvedValue({
    text: patch,
    truncated: false,
    hunkToken: null,
  });
  const action = vi.spyOn(git, "action");
  const props = { repo, revision: 0, split: false, setSplit: vi.fn() };
  const contents = (active: boolean, copy = false) => (
    <CopyOnLayout copy={copy} label="Copy file paths (1)">
      <ComparisonView {...props} active={active} />
    </CopyOnLayout>
  );
  const { rerender } = render(contents(true));
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  await screen.findByRole("button", { name: "Copy file paths (1)" });
  await act(async () => {});
  rerender(contents(false));
  rerender(contents(true, true));
  await act(async () => {});
  expect(writeText).toHaveBeenCalledExactlyOnceWith("a.txt");
  expect(screen.queryByText("Paths copied: 1") !== null).toBe(true);
  expect(compare).toHaveBeenCalledTimes(1);
  expect(action).not.toHaveBeenCalled();
});
