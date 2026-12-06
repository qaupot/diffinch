import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { cloneElement } from "react";
import {
  git,
  mac,
  type Action,
  type Diff,
  type FileInspectionResult,
  type Snapshot,
} from "../lib/git";
import { deferred, fileChange, snapshot } from "../test/fixtures";
import RepositoryWorkspace from "./RepositoryWorkspace";
import * as signingPassphrases from "./useSigningPassphrase";
import { useRepositoryWatch } from "./useRepositoryWatch";

vi.mock("./useRepositoryWatch", () => ({ useRepositoryWatch: vi.fn() }));
vi.hoisted(() => vi.stubGlobal("CSS", { supports: () => false }));

beforeAll(() => {
  HTMLElement.prototype.scrollTo = vi.fn();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});

beforeEach(() => {
  vi.spyOn(git, "jsonDiff").mockResolvedValue({ text: "", truncated: false, hunkToken: null });
  vi.spyOn(git, "commitMessage").mockResolvedValue("Saved work\n\nOriginal description");
});

function repository() {
  const repo = snapshot();
  repo.commits = [
    {
      id: repo.status.head!,
      shortId: "aaaaaaa",
      parents: [],
      subject: "Saved work",
      author: "Test",
      email: "test@example.invalid",
      date: "2026-11-15T12:00:00Z",
    },
  ];
  repo.status.files = [fileChange("notes"), fileChange("other"), fileChange("ready", "M", ".")];
  return repo;
}

const portalHosts: HTMLElement[] = [];
afterEach(() => {
  for (const host of portalHosts.splice(0)) host.remove();
});
function portalHost() {
  const host = document.createElement("div");
  document.body.append(host);
  portalHosts.push(host);
  return host;
}

async function setup(repo: Snapshot = repository()) {
  const onActivate = vi.fn();
  const onUnsavedChange = vi.fn();
  const onOperationChange = vi.fn();
  const action = vi.spyOn(git, "action").mockResolvedValue("stagedFiles");
  vi.spyOn(git, "snapshot").mockResolvedValue(repo);
  const working = vi.spyOn(git, "workingState").mockResolvedValue(repo);
  const element = (
    <RepositoryWorkspace
      tab={{ snapshot: repo }}
      active
      restoring={false}
      acceptRepo={vi.fn()}
      forgetWorktree={vi.fn()}
      repositoryControls={portalHost()}
      syncControls={portalHost()}
      onActivate={onActivate}
      recents={[]}
      split={false}
      setLayout={vi.fn()}
      saveChangesWidth={vi.fn()}
      saveSidebarWidth={vi.fn()}
      saveFileSplit={vi.fn()}
      saveHistorySize={vi.fn()}
      theme="blue"
      setTheme={vi.fn()}
      locale="en"
      setLocale={vi.fn()}
      onAbout={vi.fn()}
      onUnsavedChange={onUnsavedChange}
      onOperationChange={onOperationChange}
    />
  );
  let rendered!: ReturnType<typeof render>;
  await act(async () => {
    rendered = render(element);
  });
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  const graph = within(await screen.findByRole("region", { name: "Commit graph" }));
  fireEvent.click(graph.getByRole("button", { name: /^Current changes,/ }));
  return {
    repo,
    action,
    working,
    graph,
    onUnsavedChange,
    onOperationChange,
    onActivate,
    setActive: (active: boolean) => rendered.rerender(cloneElement(element, { active })),
  };
}

function expectAction(action: MockInstance<typeof git.action>, request: Action) {
  expect(action).toHaveBeenLastCalledWith(
    "/repository",
    request,
    expect.any(String),
    expect.any(Function),
  );
}

const modifier = mac ? { metaKey: true } : { ctrlKey: true };

function openChanges() {
  fireEvent.click(screen.getByRole("button", { name: /^Changes\d+$/ }));
}

it.each([false, true])(
  "hides working diffs in the graph while retaining Changes and commit previews (staged: %s)",
  async (staged) => {
    const { graph, repo } = await setup();
    const read = vi.mocked(git.jsonDiff).mockClear();
    fireEvent.click(
      graph.getByRole("button", {
        name: staged ? /^Staged changes,/ : /^Current changes,/,
      }),
    );
    expect(screen.getByRole("region", { name: "Working tree files" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Diff contents" })).toBeNull();
    fireEvent.click(screen.getByTitle(staged ? "ready.txt" : "notes.txt"));
    expect(screen.queryByRole("searchbox", { name: "Find in diff" })).toBeNull();
    expect(screen.queryByRole("separator", { name: "Changes pane width" })).toBeNull();
    fireEvent.click(graph.getByRole("button", { name: "Hide changes panel" }));
    fireEvent.click(graph.getByRole("button", { name: "Show changes panel" }));
    expect(screen.getByRole("region", { name: "Working tree files" })).toBeTruthy();
    expect(read).not.toHaveBeenCalled();

    openChanges();
    await waitFor(() =>
      expect(read).toHaveBeenLastCalledWith(
        repo.path,
        { kind: "file", id: staged ? "ready" : "notes", staged },
        { ignoreWhitespace: false, page: 0 },
        expect.any(AbortSignal),
      ),
    );
    expect(screen.getByRole("region", { name: "Diff contents" })).toBeTruthy();
    read.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
    expect(screen.queryByRole("region", { name: "Diff contents" })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    const returnedGraph = within(screen.getByRole("region", { name: "Commit graph" }));
    fireEvent.click(returnedGraph.getByRole("button", { name: /^Saved work,/ }));
    await waitFor(() =>
      expect(read).toHaveBeenLastCalledWith(
        repo.path,
        { kind: "commit", id: repo.status.head },
        { ignoreWhitespace: false, page: 0 },
        expect.any(AbortSignal),
      ),
    );
    expect(screen.getByRole("region", { name: "Diff contents" })).toBeTruthy();
    fireEvent.click(returnedGraph.getByRole("button", { name: "Hide diff panel" }));
    expect(screen.queryByRole("region", { name: "Diff contents" })).toBeNull();
    fireEvent.click(returnedGraph.getByRole("button", { name: "Show diff panel" }));
    expect(screen.getByRole("region", { name: "Diff contents" })).toBeTruthy();
    read.mockClear();
    fireEvent.click(returnedGraph.getByRole("button", { name: /^Current changes,/ }));
    expect(screen.queryByRole("region", { name: "Diff contents" })).toBeNull();
    expect(read).not.toHaveBeenCalled();
  },
);

it("cancels an in-flight working diff when entering the graph", async () => {
  await setup();
  const pending = deferred<Diff>();
  const read = vi.mocked(git.jsonDiff).mockClear().mockReturnValueOnce(pending.promise);
  openChanges();
  const signal = read.mock.calls.at(-1)![3]!;
  expect(signal.aborted).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  expect(signal.aborted).toBe(true);
  await act(async () => pending.reject({ key: "operationInterrupted" }));
  expect(read).toHaveBeenCalledOnce();
  expect(screen.queryByRole("region", { name: "Diff contents" })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["success", "failure"] as const)(
  "ignores an old commit-message copy's %s after leaving and returning to the workspace",
  async (outcome) => {
    vi.stubGlobal("ClipboardItem", undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { graph, setActive, action, working } = await setup();
    fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
      target: { value: "Retained clipboard draft" },
    });
    const row = graph.getByRole("button", { name: /^Saved work,/ });
    fireEvent.click(row);
    await screen.findByText("Original description");
    const pending = deferred<string>();
    const read = vi.mocked(git.commitMessage).mockClear().mockReturnValueOnce(pending.promise);
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy full commit message" }));
    expect(read).toHaveBeenCalledOnce();
    setActive(false);
    await navigator.clipboard.writeText("Copied from the other tab");
    setActive(true);
    await act(async () => {
      if (outcome === "success") pending.resolve("Obsolete message");
      else pending.reject({ key: "gitOutput", detail: "Obsolete read failure" });
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Copied from the other tab");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Commit message copied")).toBeNull();

    read.mockResolvedValueOnce("Current message");
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy full commit message" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith("Current message"));
    expect(screen.getByText("Commit message copied")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    expect(action).not.toHaveBeenCalled();
    expect(working).not.toHaveBeenCalled();
    fireEvent.click(graph.getByRole("button", { name: /^Current changes,/ }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "Retained clipboard draft",
    );
  },
);

it.each(["diff", "blame"] as const)(
  "focuses the file-history path filter without losing its selected revision or %s review",
  async (mode) => {
    const repo = repository();
    const original = {
      ...repo.commits[0],
      id: "c".repeat(40),
      subject: "Original file",
      path: "old.txt",
      previousPath: null,
      deleted: false,
    };
    const renamed = {
      ...original,
      id: "b".repeat(40),
      subject: "Renamed file",
      path: "new.txt",
      previousPath: "old.txt",
    };
    const inspect = vi
      .spyOn(git, "inspectFile")
      .mockImplementation(async (_path, request): Promise<FileInspectionResult> => {
        if (request.kind === "catalog")
          return {
            kind: "catalog",
            data: { revision: repo.status.head!, files: ["new.txt", "other.txt"] },
          };
        if (request.kind === "history")
          return { kind: "history", data: { commits: [renamed, original], hasMore: false } };
        if (request.kind === "blame")
          return {
            kind: "blame",
            data: {
              page: request.page,
              pageSize: 2,
              totalLines: 6,
              hasMore: request.page < 2,
              lines: Array.from({ length: 2 }, (_, index) => ({
                id: original.id,
                author: original.author,
                email: original.email,
                timestamp: 1_794_830_400,
                summary: original.subject,
                originalLine: request.page * 2 + index + 1,
                line: request.page * 2 + index + 1,
                text: `source line ${request.page * 2 + index + 1}`,
              })),
            },
          };
        return {
          kind: "diff",
          data: {
            text: "diff --git a/old.txt b/old.txt\n--- a/old.txt\n+++ b/old.txt\n@@ -1 +1 @@\n-before\n+reviewed\n",
            truncated: true,
            hunkToken: null,
          },
        };
      });
    const { action } = await setup(repo);
    fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
      target: { value: "Retained commit draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "File history" }));
    fireEvent.click(await screen.findByRole("button", { name: "new.txt" }));
    const row = await screen.findByRole("button", { name: /^Original file/ });
    fireEvent.click(row);
    await screen.findByText("reviewed");
    const context = screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" });
    fireEvent.change(context, { target: { value: "10" } });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
    await act(async () => {});
    const diffSearch = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" });
    fireEvent.change(diffSearch, { target: { value: "reviewed" } });
    const pane = screen.getByRole("region", { name: "File history" });
    let preview = screen.getByRole("region", { name: "Diff contents" });
    let source = screen.getByText("reviewed");
    let trigger = row;
    if (mode === "blame") {
      fireEvent.click(screen.getByRole("button", { name: "Blame" }));
      await screen.findByText("source line 1");
      fireEvent.click(screen.getByRole("button", { name: "Next lines" }));
      source = await screen.findByText("source line 3");
      preview = pane.querySelector<HTMLElement>(".blame-scroll")!;
      trigger = screen.getByRole("button", { name: "Open commit cccccccc for line 3" });
    }
    preview.scrollTop = 125;
    const filter = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Repository-relative file path",
    });
    const revision = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Revision (branch, tag, or commit)",
    });
    fireEvent.change(filter, { target: { value: "unsubmitted path" } });
    fireEvent.change(revision, { target: { value: "unsubmitted revision" } });
    const reads = inspect.mock.calls.length;
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "f", ...modifier });

    expect(filter.isConnected).toBe(true);
    expect(document.activeElement === filter).toBe(true);
    expect(filter.selectionStart).toBe(0);
    expect(filter.selectionEnd).toBe(filter.value.length);
    expect(filter.value).toBe("unsubmitted path");
    expect(revision.value).toBe("unsubmitted revision");
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(source.isConnected).toBe(true);
    expect(preview.scrollTop).toBe(125);
    expect(context.value).toBe("10");
    expect(diffSearch.value).toBe("reviewed");
    if (mode === "blame") expect(screen.getByText("Lines 3–4 of 6")).toBeTruthy();
    else {
      fireEvent.keyDown(preview, { key: "f", ...modifier });
      expect(document.activeElement === diffSearch).toBe(true);
    }
    expect(inspect).toHaveBeenCalledTimes(reads);
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "Retained commit draft",
    );
  },
);

it("focuses comparison filtering while preserving the loaded patch and its separate Diff search", async () => {
  const repo = repository();
  repo.status.upstream = "origin/main";
  const comparison = {
    base: "a".repeat(40),
    target: "b".repeat(40),
    files: ["notes", "other"].map((id) => ({
      id,
      path: `${id}.txt`,
      originalPath: null,
      additions: 1,
      deletions: 1,
    })),
  };
  const pending = deferred<typeof comparison>();
  const compare = vi.spyOn(git, "compare").mockReturnValue(pending.promise);
  const read = vi.spyOn(git, "compareFile").mockResolvedValue({
    text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-before\n+reviewed\n",
    truncated: true,
    hunkToken: null,
  });
  const { action } = await setup(repo);
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  const base = await screen.findByRole("combobox", { name: "Base" });
  base.focus();
  fireEvent.keyDown(base, { key: "f", ...modifier });
  expect(base.isConnected).toBe(true);
  expect(compare).not.toHaveBeenCalled();
  fireEvent.submit(base.closest("form")!);
  await screen.findByRole("button", { name: "Cancel" });
  fireEvent.keyDown(base, { key: "f", ...modifier });
  expect(base.isConnected).toBe(true);
  expect(compare.mock.calls[0][4]?.aborted).toBe(false);
  await act(async () => pending.resolve(comparison));
  await screen.findByText("reviewed");
  const context = screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" });
  fireEvent.change(context, { target: { value: "10" } });
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
  await act(async () => {});
  const filter = screen.getByRole<HTMLInputElement>("searchbox", {
    name: "Filter comparison files",
  });
  fireEvent.change(filter, { target: { value: "notes" } });
  const diffSearch = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" });
  fireEvent.change(diffSearch, { target: { value: "reviewed" } });
  const patch = screen.getByText("reviewed");
  const preview = screen.getByRole("region", { name: "Diff contents" });
  preview.scrollTop = 125;
  const reads = read.mock.calls.length;
  const row = screen.getByRole("button", { name: /^notes\.txt/ });
  act(() => row.focus());
  fireEvent.keyDown(row, { key: "f", ...modifier });

  expect(filter.isConnected).toBe(true);
  expect(document.activeElement === filter).toBe(true);
  expect(filter.selectionStart).toBe(0);
  expect(filter.selectionEnd).toBe(filter.value.length);
  expect(filter.value).toBe("notes");
  expect(row.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("reviewed") === patch).toBe(true);
  expect(context.value).toBe("10");
  expect(preview.scrollTop).toBe(125);
  fireEvent.keyDown(preview, { key: "f", ...modifier });
  expect(document.activeElement === diffSearch).toBe(true);
  expect(diffSearch.value).toBe("reviewed");
  expect(diffSearch.selectionEnd).toBe(diffSearch.value.length);
  expect(compare).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(reads);
  expect(action).not.toHaveBeenCalled();
});

it.each(["sync", "reflog"] as const)(
  "focuses the %s filter without rereading its selected commit or resetting the Diff",
  async (kind) => {
    const repo = repository();
    repo.status.upstream = "origin/main";
    const item = {
      commit: { ...repo.commits[0], id: "b".repeat(40), subject: "Review target" },
      message: null,
      selector: kind === "reflog" ? "HEAD@{0}" : null,
      eventDate: null,
    };
    const read = vi.spyOn(git, "inspectRepository").mockImplementation(async (_path, request) => {
      if (request.kind === "diff")
        return {
          kind: "diff",
          data: {
            text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-before\n+reviewed\n",
            truncated: true,
            hunkToken: null,
          },
        };
      if (request.kind === "sync" || request.kind === "reflog")
        return { kind: request.kind, data: { entries: [item], reference: "HEAD", hasMore: false } };
      throw new Error("Unexpected review request");
    });
    const { action } = await setup(repo);
    fireEvent.click(
      screen.getByRole("button", { name: kind === "sync" ? "Sync preview" : "Reflog" }),
    );
    const row = await screen.findByRole("button", { name: /^Review target/ });
    fireEvent.click(row);
    await screen.findByText("reviewed");
    const context = screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" });
    fireEvent.change(context, { target: { value: "10" } });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
    await act(async () => {});
    const filter = screen.getByRole<HTMLInputElement>("searchbox", {
      name: "Filter loaded entries",
    });
    fireEvent.change(filter, { target: { value: "Review" } });
    const diffSearch = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" });
    fireEvent.change(diffSearch, { target: { value: "reviewed" } });
    const patch = screen.getByText("reviewed");
    const preview = screen.getByRole("region", { name: "Diff contents" });
    const list = screen.getByRole("group", { name: "Loaded history entries" });
    preview.scrollTop = 125;
    list.scrollTop = 80;
    const reads = read.mock.calls.length;
    row.focus();
    fireEvent.keyDown(row, { key: "f", ...modifier });

    expect(filter.isConnected).toBe(true);
    expect(document.activeElement === filter).toBe(true);
    expect(filter.selectionStart).toBe(0);
    expect(filter.selectionEnd).toBe(filter.value.length);
    expect(filter.value).toBe("Review");
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(context.value).toBe("10");
    expect(screen.getByText("reviewed") === patch).toBe(true);
    expect(preview.scrollTop).toBe(125);
    expect(list.scrollTop).toBe(80);
    fireEvent.keyDown(preview, { key: "f", ...modifier });
    expect(document.activeElement === diffSearch).toBe(true);
    expect(diffSearch.value).toBe("reviewed");
    expect(read).toHaveBeenCalledTimes(reads);
    expect(read.mock.calls.filter(([, request]) => request.kind === kind)).toHaveLength(1);
    expect(action).not.toHaveBeenCalled();
  },
);

it("focuses session activity search while retaining its filter, details, and commit draft", async () => {
  const { action } = await setup();
  fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
    target: { value: "Retained commit draft" },
  });
  action.mockRejectedValueOnce(new Error("retained activity detail"));
  fireEvent.click(screen.getByRole("button", { name: "Stage all" }));
  await screen.findByText("retained activity detail");
  fireEvent.click(screen.getByRole("button", { name: "Session activity" }));
  const search = await screen.findByRole<HTMLInputElement>("searchbox", {
    name: "Search session activity",
  });
  fireEvent.change(search, { target: { value: "retained" } });
  const failures = screen.getByRole<HTMLInputElement>("checkbox", { name: "Failed only" });
  fireEvent.click(failures);
  const details = screen
    .getByText("retained activity detail", { selector: "pre" })
    .closest("details")!;
  details.open = true;
  const reads = vi.mocked(git.jsonDiff).mock.calls.length;
  const trigger = screen.getByRole("button", { name: "Session activity" });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "f", ...modifier });

  expect(search.isConnected).toBe(true);
  expect(document.activeElement === search).toBe(true);
  expect(search.selectionStart).toBe(0);
  expect(search.selectionEnd).toBe(search.value.length);
  expect(search.value).toBe("retained");
  expect(failures.checked).toBe(true);
  expect(details.isConnected && details.open).toBe(true);
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(action).toHaveBeenCalledOnce();
  expect(git.jsonDiff).toHaveBeenCalledTimes(reads);
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
    "Retained commit draft",
  );
});

it("focuses the saved draft filter without changing its selection, text, or preview position", async () => {
  const repo = repository();
  repo.status.files[0] = { ...fileChange("notes", "U", "U"), conflict: true };
  const read = vi.spyOn(git, "conflict").mockResolvedValue({
    base: "base\n",
    current: "current\n",
    incoming: "incoming\n",
    result: "working\n",
    token: "reviewed-conflict",
    markerSize: 7,
  });
  const { action, onUnsavedChange } = await setup(repo);
  openChanges();
  const result = await screen.findByRole("textbox", { name: "Resolved text" });
  fireEvent.change(result, { target: { value: "Retained conflict draft\n" } });
  fireEvent.click(screen.getByRole("button", { name: /^Conflict drafts/ }));
  const search = await screen.findByRole<HTMLInputElement>("searchbox", {
    name: "Filter draft paths",
  });
  fireEvent.change(search, { target: { value: "notes" } });
  const selection = screen.getByRole<HTMLSelectElement>("combobox", { name: "Draft file" });
  const preview = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Draft contents" });
  preview.scrollTop = 125;
  const reads = read.mock.calls.length;
  preview.focus();
  fireEvent.keyDown(preview, { key: "f", ...modifier });

  expect(search.isConnected).toBe(true);
  expect(document.activeElement === search).toBe(true);
  expect(search.selectionStart).toBe(0);
  expect(search.selectionEnd).toBe(search.value.length);
  expect(search.value).toBe("notes");
  expect(selection.value).toBe("notes");
  expect(preview.isConnected).toBe(true);
  expect(preview.value).toBe("Retained conflict draft\n");
  expect(preview.scrollTop).toBe(125);
  expect(read).toHaveBeenCalledTimes(reads);
  expect(action).not.toHaveBeenCalled();
  expect(onUnsavedChange).toHaveBeenLastCalledWith(repo.path, true);
});

it("keeps an untitled selected commit distinct from an unselected graph preview", async () => {
  const repo = repository();
  repo.commits[0].subject = "";
  const { graph, action } = await setup(repo);
  fireEvent.click(graph.getByRole("button", { name: /^\(No subject\),/ }));
  await act(async () => {});
  expect(screen.getByRole("heading", { name: "(No subject)" })).toBeTruthy();
  expect(git.jsonDiff).toHaveBeenLastCalledWith(
    repo.path,
    { kind: "commit", id: repo.commits[0].id },
    { page: 0, ignoreWhitespace: false },
    expect.any(AbortSignal),
  );
  expect(repo.commits[0].subject).toBe("");
  expect(action).not.toHaveBeenCalled();
});

it("recovers a scrolled graph row without rereading the Diff or changing its review state", async () => {
  const repo = repository();
  const original = repo.commits[0];
  repo.commits = Array.from({ length: 1000 }, (_, index) => ({
    ...original,
    id: index === 0 ? original.id : index.toString(16).padStart(40, "0"),
    subject: `Commit ${index}`,
  }));
  const read = vi.mocked(git.jsonDiff).mockResolvedValue({
    text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-before\n+reviewed\n",
    truncated: true,
    hunkToken: null,
  });
  const { graph, action } = await setup(repo);
  fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
    target: { value: "Retained draft" },
  });
  fireEvent.click(graph.getByRole("button", { name: /^Commit 2,/ }));
  await act(async () => {});
  fireEvent.change(screen.getByRole("combobox", { name: "Context" }), {
    target: { value: "10" },
  });
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
  await act(async () => {});
  const search = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" });
  fireEvent.change(search, { target: { value: "reviewed" } });
  const patch = screen.getByText("reviewed");
  const diffScroll = screen.getByRole("region", { name: "Diff contents" });
  diffScroll.scrollTop = 125;
  const scroll = screen.getByRole("group", { name: "Commits", description: /Tab to leave/ });
  Object.defineProperty(scroll, "clientHeight", { value: 448 });
  scroll.scrollTop = 0;
  fireEvent.scroll(scroll);
  const row = graph.getByRole("button", { name: /^Commit 2,/ });
  act(() => row.focus());
  const reads = read.mock.calls.length;
  scroll.scrollTop = 42 * 500;
  fireEvent.scroll(scroll);
  expect(row.isConnected).toBe(false);
  expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Commit 498,/);
  expect(document.activeElement?.getAttribute("aria-pressed")).toBe("false");
  expect(scroll.scrollTop).toBe(42 * 500);
  expect(screen.getByRole("heading", { name: "Commit 2" })).toBeTruthy();
  expect(screen.getByText("reviewed") === patch).toBe(true);
  expect(diffScroll.scrollTop).toBe(125);
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("10");
  expect(search.value).toBe("reviewed");
  expect(read).toHaveBeenCalledTimes(reads);
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  await act(async () => {});
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
    "Retained draft",
  );
  expect(action).not.toHaveBeenCalled();
});

it("keeps Find inside the focused Diff without opening workspace search or changing the draft", async () => {
  const { action } = await setup();
  openChanges();
  const summary = screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" });
  fireEvent.change(summary, { target: { value: "Unsubmitted draft" } });
  const search = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" });
  fireEvent.change(search, { target: { value: "current diff query" } });
  const split = screen.getByRole("button", { name: "Split diff" });
  split.focus();
  fireEvent.keyDown(split, { key: "f", ...modifier });
  expect(document.activeElement).toBe(search);
  expect(search.selectionEnd).toBe(search.value.length);
  expect(summary.value).toBe("Unsubmitted draft");
  expect(action).not.toHaveBeenCalled();
});

it("does not rebuild a large file tree when typing a draft or moving the selection", async () => {
  const repo = repository();
  let pathReads = 0;
  repo.status.files = Array.from({ length: 10000 }, (_, index) => ({
    ...fileChange(`f${index}`),
    get path() {
      pathReads++;
      return `src/group-${Math.floor(index / 100)}/file-${index}.txt`;
    },
  }));
  const { working, action } = await setup(repo);
  fireEvent.click(screen.getByRole("button", { name: "Flat list" }));
  await act(async () => {});
  // Count reads rather than elapsed time so the performance budget is stable
  // across machines. Unchanged lists should touch only their rendered rows.
  pathReads = 0;
  fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
    target: { value: "Keep typing without rebuilding the tree" },
  });
  await act(async () => {});
  expect(pathReads).toBeLessThan(1000);
  pathReads = 0;
  fireEvent.click(screen.getByTitle("src/group-0/file-0.txt"));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  await act(async () => {});
  expect(pathReads).toBeLessThan(1000);
  expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
    "Keep typing without rebuilding the tree",
  );
  expect(working).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
});

it("refreshes the selected search result's Diff with its new message and keeps the search and draft", async () => {
  const { repo, action, working } = await setup();
  fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
    target: { value: "Keep draft during search refresh" },
  });
  const found = { ...repo.commits[0], description: "Original search message", references: "main" };
  const search = vi
    .spyOn(git, "searchCommits")
    .mockResolvedValue({ commits: [found], hasMore: false });
  const patch: Diff = {
    text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-before\n+reviewed\n",
    truncated: true,
    hunkToken: null,
  };
  const read = vi.mocked(git.jsonDiff).mockResolvedValue(patch);
  fireEvent.keyDown(window, { key: "f", shiftKey: true, ...modifier });
  const query = await screen.findByRole<HTMLInputElement>("textbox", { name: "Find a commit" });
  fireEvent.change(query, { target: { value: "Saved" } });
  await screen.findByText("reviewed", { selector: "code, code *" });
  expect(screen.getByText("Original search message", { selector: "p" })).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "Context" }), { target: { value: "10" } });
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
  await act(async () => {});
  const filter = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" });
  fireEvent.change(filter, { target: { value: "reviewed" } });
  const preview = screen.getByRole("region", { name: "Diff contents" });
  preview.scrollTop = 125;
  const refreshed = deferred<Diff>();
  read.mockClear().mockReturnValueOnce(refreshed.promise);
  search.mockResolvedValueOnce({
    commits: [{ ...found, description: "Refreshed search message" }],
    hasMore: false,
  });
  vi.mocked(git.snapshot).mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Refresh results" }));
  await screen.findByText("Refreshed search message", { selector: "p" });
  expect(read).toHaveBeenCalledExactlyOnceWith(
    repo.path,
    { kind: "commit", id: found.id },
    { page: 1, context: "10", ignoreWhitespace: false },
    expect.any(AbortSignal),
  );
  expect(preview.getAttribute("aria-busy")).toBe("true");
  expect(preview.textContent).toContain("reviewed");
  expect(preview.scrollTop).toBe(125);
  await act(async () =>
    refreshed.resolve({ ...patch, text: patch.text.replace("+reviewed", "+reviewed replacement") }),
  );
  expect(preview.getAttribute("aria-busy")).toBe("false");
  expect(preview.textContent).toContain("reviewed replacement");
  expect(query.value).toBe("Saved");
  expect(filter.value).toBe("reviewed");
  expect(search).toHaveBeenCalledTimes(2);
  expect(git.snapshot).not.toHaveBeenCalled();
  expect(working).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
    "Keep draft during search refresh",
  );
});

it.each(["shortcut", "watch"] as const)(
  "refreshes a selected commit's cached patch after a full %s refresh while preserving the review and draft",
  async (trigger) => {
    const { graph, repo, action, working } = await setup();
    fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
      target: { value: "Retained commit draft" },
    });
    const reviewed: Diff = {
      text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-before\n+reviewed\n",
      truncated: true,
      hunkToken: null,
    };
    const read = vi.mocked(git.jsonDiff).mockResolvedValue(reviewed);
    fireEvent.click(graph.getByRole("button", { name: /^Saved work,/ }));
    await screen.findByText("reviewed", { selector: "code, code *" });
    const context = screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" });
    fireEvent.change(context, { target: { value: "10" } });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
    await act(async () => {});
    const search = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find in diff" });
    fireEvent.change(search, { target: { value: "reviewed" } });
    const preview = screen.getByRole("region", { name: "Diff contents" });
    preview.scrollTop = 125;
    const refresh = deferred<Diff>();
    read.mockClear().mockReturnValueOnce(refresh.promise);
    const description = deferred<string>();
    const message = vi
      .mocked(git.commitMessage)
      .mockClear()
      .mockReturnValueOnce(description.promise);
    vi.mocked(git.snapshot).mockResolvedValueOnce({
      ...repo,
      commits: repo.commits.map((commit) => ({ ...commit, subject: "Replaced work" })),
    });

    if (trigger === "shortcut") fireEvent.keyDown(window, { key: "r", ...modifier });
    else {
      act(() => {
        expect(vi.mocked(useRepositoryWatch).mock.calls.at(-1)![2]("full")).toBe(true);
      });
    }
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(message).toHaveBeenCalledExactlyOnceWith(repo.path, repo.status.head);
    expect(screen.queryByText("Original description")).toBeNull();
    expect(read).toHaveBeenLastCalledWith(
      repo.path,
      { kind: "commit", id: repo.status.head },
      { ignoreWhitespace: false, context: "10", page: 1 },
      expect.any(AbortSignal),
    );
    expect(preview.getAttribute("aria-busy")).toBe("true");
    expect(preview.textContent).toContain("reviewed");
    expect(preview.scrollTop).toBe(125);
    expect(search.isConnected).toBe(true);
    expect(search.value).toBe("reviewed");
    expect(context.value).toBe("10");
    expect(
      graph.getByRole("button", { name: /^Replaced work,/ }).getAttribute("aria-pressed"),
    ).toBe("true");

    await act(async () => {
      refresh.resolve({
        ...reviewed,
        text: reviewed.text.replace("+reviewed", "+reviewed replacement"),
      });
      description.resolve("Replaced work\n\nRefreshed description");
    });
    expect(screen.getByText("Refreshed description")).toBeTruthy();
    expect(preview.getAttribute("aria-busy")).toBe("false");
    expect(preview.textContent).toContain("reviewed replacement");
    expect(search.value).toBe("reviewed");
    expect(read).toHaveBeenCalledOnce();
    expect(working).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(graph.getByRole("button", { name: /^Current changes,/ }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "Retained commit draft",
    );
  },
);

it.each(["file", "commit"] as const)(
  "retries a failed %s diff without refreshing repository state or losing the commit draft",
  async (kind) => {
    const { graph, action, working, repo } = await setup();
    fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
      target: { value: "Keep this draft" },
    });
    const read = vi.mocked(git.jsonDiff);
    read.mockRejectedValueOnce({ key: "operationInterrupted" });
    if (kind === "file") openChanges();
    else fireEvent.click(graph.getByRole("button", { name: /^Saved work,/ }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    const snapshotRead = vi.mocked(git.snapshot);
    snapshotRead.mockClear();
    working.mockClear();
    read.mockResolvedValueOnce({
      text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+restored patch\n",
      truncated: false,
      hunkToken: kind === "file" ? "fresh" : null,
    });
    fireEvent.click(retry);
    await screen.findByText("restored patch", { selector: "code, code *" });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(read).toHaveBeenLastCalledWith(
      repo.path,
      kind === "file" ? { kind, id: "notes", staged: false } : { kind, id: repo.status.head },
      { ignoreWhitespace: false, page: 0 },
      expect.any(AbortSignal),
    );
    expect(snapshotRead).not.toHaveBeenCalled();
    expect(working).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    if (kind === "commit")
      fireEvent.click(graph.getByRole("button", { name: /^Current changes,/ }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "Keep this draft",
    );
  },
);

it("opens the full Changes panel and preserves the draft across graph selections and navigation", async () => {
  const { graph } = await setup();
  expect(screen.getByRole("region", { name: "Working tree files" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Stage all" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Unstage all" })).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
    target: { value: "Shared draft" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Commit description" }), {
    target: { value: "Details" },
  });
  fireEvent.click(graph.getByRole("button", { name: /^Saved work,/ }));
  expect(screen.queryByRole("textbox", { name: "Commit summary" })).toBeNull();
  fireEvent.click(graph.getByRole("button", { name: /^Staged changes,/ }));
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
    "Shared draft",
  );
  fireEvent.click(screen.getByRole("button", { name: "Changes3" }));
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Commit description" }).value,
  ).toBe("Details");
});

it("keeps graph search and file filtering independent, including the focused filter shortcut", async () => {
  const { graph } = await setup();
  const graphSearch = graph.getByRole("textbox", { name: "Find a commit" });
  fireEvent.change(graphSearch, { target: { value: "Saved" } });
  const notes = screen.getByTitle("notes.txt");
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    fireEvent.keyDown(notes, { key: "f", ...modifier, ...composition });
    expect(screen.queryByRole("textbox", { name: "Filter files" })).toBeNull();
  }
  fireEvent.keyDown(notes, { key: "f", ...modifier });
  const filter = await screen.findByRole("textbox", { name: "Filter files" });
  await waitFor(() => expect(document.activeElement).toBe(filter));
  fireEvent.change(filter, { target: { value: "notes" } });
  expect(screen.queryByTitle("other.txt")).toBeNull();
  expect((graphSearch as HTMLInputElement).value).toBe("Saved");
  fireEvent.keyDown(graphSearch, { key: "f", ...modifier });
  expect(document.activeElement).toBe(graphSearch);
});

it("stages selected files and keeps the selected file and graph row in sync after refresh", async () => {
  const { repo, action, working, graph } = await setup();
  const read = vi.mocked(git.jsonDiff).mockClear();
  fireEvent.click(screen.getByTitle("notes.txt"));
  fireEvent.click(screen.getByTitle("other.txt"), { shiftKey: true });
  working.mockResolvedValue({
    ...repo,
    status: {
      ...repo.status,
      files: [
        fileChange("notes", "M", "."),
        fileChange("other", "M", "."),
        fileChange("ready", "M", "."),
      ],
    },
  });
  fireEvent.keyDown(
    within(screen.getByRole("region", { name: "Unstaged files" })).getByTitle("other.txt"),
    { key: "Enter", shiftKey: true, ...modifier },
  );
  await waitFor(() => expectAction(action, { kind: "stageFiles", ids: ["notes", "other"] }));
  await waitFor(() =>
    expect(
      graph.getByRole("button", { name: /^Staged changes,/ }).getAttribute("aria-pressed"),
    ).toBe("true"),
  );
  const staged = within(screen.getByRole("region", { name: "Staged files" }));
  expect(staged.getByTitle("other.txt").getAttribute("aria-pressed")).toBe("true");
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(staged.getByRole("button", { name: "Unstage other.txt" }));
  await waitFor(() => expectAction(action, { kind: "unstage", id: "other" }));
});

it.each(["working", "staged", "conflict"] as const)(
  "opens the selected %s file by identity when displayed paths collide",
  async (mode) => {
    const repo = repository();
    repo.status.files = ["first", "second"].map((id) => ({
      ...fileChange(id, mode === "conflict" ? "U" : "M", "M"),
      path: "same\ufffd.txt",
      conflict: mode === "conflict",
    }));
    vi.spyOn(git, "conflict").mockResolvedValue({
      base: "base\n",
      current: "current\n",
      incoming: "incoming\n",
      result: "working\n",
      token: "reviewed-conflict",
      markerSize: 7,
    });
    const { action, graph } = await setup(repo);
    if (mode === "staged") fireEvent.click(graph.getByRole("button", { name: /^Staged changes,/ }));
    openChanges();
    const files = within(
      screen.getByRole("region", {
        name: mode === "staged" ? "Staged files" : "Unstaged files",
      }),
    ).getAllByTitle("same\ufffd.txt");
    fireEvent.click(files.at(-1)!);
    if (mode !== "conflict")
      fireEvent.click(screen.getByRole("button", { name: "External tools" }));
    fireEvent.click(
      await screen.findByRole(mode === "conflict" ? "button" : "menuitem", {
        name: "Open in editor",
      }),
    );
    await waitFor(() =>
      expect(action).toHaveBeenCalledWith(
        repo.path,
        {
          kind: "openEditor",
          target: { kind: "change", id: "second" },
          editor: { program: "code", args: [] },
        },
        expect.any(String),
        expect.any(Function),
      ),
    );
  },
);

it("does not open another file's history when the selected display path is lossy", async () => {
  const repo = repository();
  repo.status.files = [{ ...fileChange("invalid"), path: "same\ufffd.txt", historyPath: null }];
  const inspect = vi.spyOn(git, "inspectFile");
  const { action } = await setup(repo);
  openChanges();
  const summary = screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" });
  fireEvent.change(summary, { target: { value: "Keep my draft" } });
  fireEvent.click(screen.getByRole("button", { name: "External tools" }));
  const history = screen.getByRole<HTMLButtonElement>("menuitem", { name: "File history" });
  expect(history.disabled).toBe(true);
  expect(history.title).toContain("UTF-8");
  fireEvent.click(history);
  expect(screen.queryByRole("region", { name: "File history" })).toBeNull();
  expect(inspect).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
  expect(summary.value).toBe("Keep my draft");
});

it.each(["current", "renamed"] as const)(
  "uses the exact %s history path even when its name contains a replacement character",
  async (kind) => {
    const repo = repository();
    const historyPath = kind === "renamed" ? "old\ufffd.txt" : "same\ufffd.txt";
    repo.status.files = [
      {
        ...fileChange("valid", kind === "renamed" ? "R" : "."),
        path: "same\ufffd.txt",
        originalPath: kind === "renamed" ? historyPath : null,
        historyPath,
      },
    ];
    const inspect = vi.spyOn(git, "inspectFile").mockImplementation(async (_path, request) => {
      if (request.kind === "catalog")
        return {
          kind: "catalog",
          data: { revision: repo.status.head!, files: [historyPath] },
        };
      if (request.kind === "history")
        return { kind: "history", data: { commits: [], hasMore: false } };
      throw new Error("Unexpected file inspection");
    });
    const { graph } = await setup(repo);
    if (kind === "renamed")
      fireEvent.click(graph.getByRole("button", { name: /^Staged changes,/ }));
    openChanges();
    fireEvent.click(
      within(
        screen.getByRole("region", {
          name: kind === "renamed" ? "Staged files" : "Unstaged files",
        }),
      ).getByRole("button", { name: /^same�\.txt/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "External tools" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "File history" }));
    await waitFor(() =>
      expect(inspect).toHaveBeenCalledWith(
        repo.path,
        { kind: "history", revision: repo.status.head, file: historyPath, limit: 100 },
        expect.any(String),
        expect.any(Function),
      ),
    );
  },
);

it("stages and unstages hunks with the reviewed file token", async () => {
  const { action } = await setup();
  vi.mocked(git.jsonDiff).mockResolvedValue({
    text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+new\n",
    truncated: false,
    hunkToken: "reviewed-patch",
  });
  openChanges();
  fireEvent.click(await screen.findByRole("button", { name: "Stage hunk" }));
  await waitFor(() =>
    expectAction(action, {
      kind: "hunk",
      id: "notes",
      staged: false,
      token: "reviewed-patch",
      index: 0,
      page: 0,
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stage hunk" }).disabled).toBe(
      false,
    ),
  );
  fireEvent.click(screen.getByTitle("ready.txt"));
  fireEvent.click(await screen.findByRole("button", { name: "Unstage hunk" }));
  await waitFor(() =>
    expectAction(action, {
      kind: "hunk",
      id: "ready",
      staged: true,
      token: "reviewed-patch",
      index: 0,
      page: 0,
    }),
  );
});

it.each([false, true])(
  "blocks partial staging when a reopened patch is still being read (staged: %s)",
  async (staged) => {
    const { action, graph } = await setup();
    const reviewed: Diff = {
      text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+new\n",
      truncated: false,
      hunkToken: "previous-token",
    };
    vi.mocked(git.jsonDiff).mockResolvedValue(reviewed);
    if (staged) fireEvent.click(graph.getByRole("button", { name: /^Staged changes,/ }));
    openChanges();
    if (staged) fireEvent.click(screen.getByTitle("ready.txt"));
    const label = staged ? "Unstage hunk" : "Stage hunk";
    await screen.findByRole("button", { name: label });
    fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
    const resumed = deferred<Diff>();
    vi.mocked(git.jsonDiff).mockReturnValueOnce(resumed.promise);
    openChanges();
    const button = await screen.findByRole<HTMLButtonElement>("button", { name: label });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(action).not.toHaveBeenCalled();
    await act(async () => resumed.resolve({ ...reviewed, hunkToken: "current-token" }));
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() =>
      expectAction(action, {
        kind: "hunk",
        id: staged ? "ready" : "notes",
        staged,
        token: "current-token",
        index: 0,
        page: 0,
      }),
    );
  },
);

it("preserves discard review and confirmation in the graph", async () => {
  const { action } = await setup();
  const plan = { id: "notes", token: "reviewed-file" };
  vi.spyOn(git, "discardPlan").mockResolvedValue(plan);
  fireEvent.click(screen.getByTitle("notes.txt"));
  fireEvent.click(screen.getByRole("button", { name: "Discard…" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(git.discardPlan).toHaveBeenCalledWith("/repository", "notes");
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expectAction(action, { kind: "discard", ...plan }));
});

it("offers deletion for the selected untracked file from the discard button", async () => {
  const repo = repository();
  repo.status.files.push(fileChange("new", ".", "?"));
  const { action } = await setup(repo);
  const plan = { id: "new", token: "reviewed-new-file" };
  vi.spyOn(git, "discardPlan").mockResolvedValue(plan);
  fireEvent.click(screen.getByTitle("new.txt"));
  fireEvent.click(screen.getByRole("button", { name: "Discard…" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(git.discardPlan).toHaveBeenCalledWith("/repository", "new");
  expect(dialog.getByText(/new.txt will be permanently deleted/)).toBeTruthy();
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Delete file" }));
  await waitFor(() => expectAction(action, { kind: "discard", ...plan }));
});

it("commits with the shortcut, freezes the draft while busy, and preserves it on failure", async () => {
  const { action, onUnsavedChange, onOperationChange } = await setup();
  expect(onOperationChange).toHaveBeenLastCalledWith("/repository", false);
  const pending = deferred<never>();
  action.mockReturnValue(pending.promise);
  const summary = screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" });
  fireEvent.change(summary, { target: { value: "Graph commit" } });
  expect(onUnsavedChange).toHaveBeenLastCalledWith("/repository", true);
  fireEvent.click(screen.getByRole("checkbox", { name: "Sign commit" }));
  for (const composition of [{ isComposing: true }, { keyCode: 229 }])
    fireEvent.keyDown(summary, { key: "Enter", ...modifier, ...composition });
  expect(action).not.toHaveBeenCalled();
  expect(summary.value).toBe("Graph commit");
  fireEvent.keyDown(summary, { key: "Enter", ...modifier });
  await waitFor(() =>
    expectAction(action, {
      kind: "commit",
      summary: "Graph commit",
      description: "",
      sign: true,
      amend: null,
    }),
  );
  expect(summary.disabled).toBe(true);
  expect(onOperationChange).toHaveBeenLastCalledWith("/repository", true);
  await act(async () => pending.reject({ key: "signingFailed" }));
  expect(summary.disabled).toBe(false);
  expect(summary.value).toBe("Graph commit");
  expect(onUnsavedChange).toHaveBeenLastCalledWith("/repository", true);
  expect(onOperationChange).toHaveBeenLastCalledWith("/repository", false);
});

it("commits from graph search without switching to a matching historical commit", async () => {
  const { action, graph } = await setup();
  fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
    target: { value: "Commit from graph search" },
  });
  const search = graph.getByRole<HTMLInputElement>("textbox", { name: "Find a commit" });
  fireEvent.change(search, { target: { value: "Saved" } });
  search.focus();
  await act(async () => fireEvent.keyDown(search, { key: "Enter", ...modifier }));
  expectAction(action, {
    kind: "commit",
    summary: "Commit from graph search",
    description: "",
    sign: false,
    amend: null,
  });
  expect(action).toHaveBeenCalledOnce();
  expect(
    graph.getByRole("button", { name: /^Current changes,/ }).getAttribute("aria-pressed"),
  ).toBe("true");
  expect(search.value).toBe("Saved");
  expect(document.activeElement === search).toBe(true);
});

it.each(["success", "cancelled"] as const)(
  "keeps close protection through cancellation failures until the operation ends with %s",
  async (outcome) => {
    const { action, onOperationChange } = await setup();
    const pending = deferred<Awaited<ReturnType<typeof git.action>>>();
    const cancellation = deferred<void>();
    const cancel = vi
      .spyOn(git, "cancelTransfer")
      .mockReturnValueOnce(cancellation.promise)
      .mockResolvedValue(undefined);
    action.mockImplementation((_path, _request, _id, progress) => {
      progress?.(0);
      return pending.promise;
    });
    fireEvent.click(screen.getByTitle("notes.txt"));
    fireEvent.click(screen.getByRole("button", { name: "Stage notes.txt" }));
    await waitFor(() => expect(onOperationChange).toHaveBeenLastCalledWith("/repository", true));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(onOperationChange).toHaveBeenLastCalledWith("/repository", true);
    await act(async () => cancellation.reject(new Error("cannot cancel yet")));
    expect(screen.getByRole("alert").textContent).toContain("cannot cancel yet");
    expect(onOperationChange).toHaveBeenLastCalledWith("/repository", true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => {});
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(onOperationChange).toHaveBeenLastCalledWith("/repository", true);
    await act(async () => {
      if (outcome === "success") pending.resolve("stagedFiles");
      else pending.reject({ key: "operationInterrupted" });
    });
    expect(onOperationChange).toHaveBeenLastCalledWith("/repository", false);
  },
);

it("opens the graph's selected conflict in the Changes view", async () => {
  const repo = repository();
  repo.status.files[0] = { ...fileChange("notes", "U", "U"), conflict: true };
  vi.spyOn(git, "conflict").mockResolvedValue({
    base: "base\n",
    current: "current\n",
    incoming: "incoming\n",
    result: "<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n",
    token: "reviewed-conflict",
    markerSize: 7,
  });
  const { action } = await setup(repo);
  fireEvent.click(screen.getByTitle("notes.txt"));
  expect(screen.queryByRole("textbox", { name: "Resolved text" })).toBeNull();
  openChanges();
  fireEvent.click(await screen.findByRole("button", { name: "Accept current" }));
  fireEvent.click(screen.getByRole("button", { name: "Save and stage" }));
  await waitFor(() =>
    expectAction(action, {
      kind: "resolveConflict",
      id: "notes",
      token: "reviewed-conflict",
      text: "current\n",
    }),
  );
});

it("reviews an amend before submitting and clears the shared draft only after success", async () => {
  const { repo, action, onUnsavedChange } = await setup();
  fireEvent.click(screen.getByRole("checkbox", { name: "Amend last commit" }));
  await waitFor(() =>
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "Saved work",
    ),
  );
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Commit description" }).value,
  ).toBe("Original description");
  fireEvent.click(screen.getByRole("button", { name: /^Amend commit/ }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Amend commit" }));
  await waitFor(() =>
    expectAction(action, {
      kind: "commit",
      summary: "Saved work",
      description: "Original description",
      sign: false,
      amend: { branch: repo.status.branch, head: repo.status.head },
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "",
    ),
  );
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", { name: "Amend last commit" }).checked,
  ).toBe(false);
  expect(onUnsavedChange).toHaveBeenLastCalledWith("/repository", false);
});

it("protects a description-only draft and clears protection when both fields are empty", async () => {
  const { onUnsavedChange } = await setup();
  const description = screen.getByRole("textbox", { name: "Commit description" });
  fireEvent.change(description, { target: { value: "Details without a title" } });
  expect(onUnsavedChange).toHaveBeenLastCalledWith("/repository", true);
  fireEvent.change(description, { target: { value: "" } });
  expect(onUnsavedChange).toHaveBeenLastCalledWith("/repository", false);
});

it("retains tree, type filter, and folded folders when the Changes inspector remounts", async () => {
  const repo = repository();
  repo.status.files[0].path = "src/notes.txt";
  const { graph } = await setup(repo);
  fireEvent.click(screen.getByRole("button", { name: "Flat list" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Change type" }), {
    target: { value: "M" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Folder src" }));
  expect(screen.queryByTitle("src/notes.txt")).toBeNull();
  fireEvent.click(graph.getByRole("button", { name: /^Saved work,/ }));
  expect(screen.queryByRole("combobox", { name: "Change type" })).toBeNull();
  fireEvent.click(graph.getByRole("button", { name: /^Current changes,/ }));
  expect((screen.getByRole("combobox", { name: "Change type" }) as HTMLSelectElement).value).toBe(
    "M",
  );
  expect(screen.getByRole("button", { name: "Folder tree" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(screen.getByRole("button", { name: "Folder src" }).getAttribute("aria-expanded")).toBe(
    "false",
  );
  expect(screen.queryByTitle("src/notes.txt")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Folder src" }));
  expect(screen.getByTitle("src/notes.txt")).toBeTruthy();
});

it("cancels a slow preview when staging starts so it cannot hold up the mutation", async () => {
  const { action } = await setup();
  const preview = deferred<Awaited<ReturnType<typeof git.jsonDiff>>>();
  vi.mocked(git.jsonDiff).mockReturnValueOnce(preview.promise);
  openChanges();
  const signal = vi.mocked(git.jsonDiff).mock.calls.at(-1)![3]!;
  expect(signal.aborted).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Stage notes.txt" }));
  expect(signal.aborted).toBe(true);
  await waitFor(() => expectAction(action, { kind: "stage", id: "notes" }));
  await act(async () => preview.reject({ key: "operationInterrupted" }));
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["retained", "reordered", "moved-later", "removed", "replaced"] as const)(
  "keeps a reviewed merge parent by its commit ID when refreshed parents are %s",
  async (change) => {
    const repo = repository();
    const first = "b".repeat(40);
    const second = "c".repeat(40);
    repo.commits[0].parents = [first, second];
    const { graph, action, working } = await setup(repo);
    fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
      target: { value: "Keep draft while parents change" },
    });
    const patch: Diff = {
      text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-before\n+reviewed\n",
      truncated: true,
      hunkToken: null,
    };
    const read = vi.mocked(git.jsonDiff).mockResolvedValue(patch);
    fireEvent.click(graph.getByRole("button", { name: /^Saved work,/ }));
    await screen.findByText("reviewed", { selector: "code, code *" });
    fireEvent.change(screen.getByRole("combobox", { name: "Compare parent" }), {
      target: { value: "2" },
    });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
    await act(async () => {});
    expect(read.mock.calls.at(-1)![2]).toEqual({ page: 1, parent: 2, ignoreWhitespace: false });

    const parents =
      change === "retained"
        ? [first, second]
        : change === "reordered"
          ? [second, first]
          : change === "moved-later"
            ? [first, "d".repeat(40), second]
            : change === "removed"
              ? [first]
              : [first, "d".repeat(40)];
    vi.mocked(git.snapshot).mockResolvedValueOnce({
      ...repo,
      commits: [{ ...repo.commits[0], parents }],
    });
    read.mockClear().mockImplementation(async (_path, _selection, options) => {
      if (options.parent && options.parent > parents.length) throw { key: "invalidDiffParent" };
      return { ...patch, text: patch.text.replace("+reviewed", "+refreshed") };
    });
    act(() => {
      expect(vi.mocked(useRepositoryWatch).mock.calls.at(-1)![2]("full")).toBe(true);
    });
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(read).toHaveBeenLastCalledWith(
      repo.path,
      { kind: "commit", id: repo.status.head },
      change === "retained"
        ? { page: 1, parent: 2, ignoreWhitespace: false }
        : change === "moved-later"
          ? { page: 0, parent: 3, ignoreWhitespace: false }
          : { page: 0, ignoreWhitespace: false },
      expect.any(AbortSignal),
    );
    await screen.findByText("refreshed", { selector: "code, code *" });
    expect(screen.queryByRole("alert")).toBeNull();
    if (change === "removed") {
      expect(screen.queryByRole("combobox", { name: "Compare parent" })).toBeNull();
    } else {
      expect(
        screen.getByRole<HTMLSelectElement>("combobox", { name: "Compare parent" }).value,
      ).toBe(change === "retained" ? "2" : change === "moved-later" ? "3" : "1");
    }
    expect(action).not.toHaveBeenCalled();
    expect(working).not.toHaveBeenCalled();
    fireEvent.click(graph.getByRole("button", { name: /^Current changes,/ }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "Keep draft while parents change",
    );
  },
);

it("uses the selected context for hunk staging and chooses a merge parent independently of the next commit", async () => {
  const repo = repository();
  repo.commits[0].parents = ["b".repeat(40), "c".repeat(40)];
  repo.commits.push({
    ...repo.commits[0],
    id: "b".repeat(40),
    shortId: "bbbbbbb",
    subject: "Other commit",
    parents: [],
  });
  const { action } = await setup(repo);
  vi.mocked(git.jsonDiff).mockResolvedValue({
    text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+new\n",
    truncated: false,
    hunkToken: "expanded-patch",
  });
  openChanges();
  fireEvent.change(screen.getByRole("combobox", { name: "Context" }), { target: { value: "10" } });
  await waitFor(() =>
    expect(git.jsonDiff).toHaveBeenLastCalledWith(
      repo.path,
      { kind: "file", id: "notes", staged: false },
      { page: 0, ignoreWhitespace: false, context: "10" },
      expect.any(AbortSignal),
    ),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Stage hunk" }));
  await waitFor(() =>
    expectAction(action, {
      kind: "hunk",
      id: "notes",
      staged: false,
      token: "expanded-patch",
      index: 0,
      page: 0,
      context: "10",
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  const graph = within(screen.getByRole("region", { name: "Commit graph" }));
  fireEvent.click(graph.getByRole("button", { name: /^Saved work,/ }));
  fireEvent.change(screen.getByRole("combobox", { name: "Compare parent" }), {
    target: { value: "2" },
  });
  await waitFor(() =>
    expect(git.jsonDiff).toHaveBeenLastCalledWith(
      repo.path,
      { kind: "commit", id: repo.commits[0].id },
      { page: 0, ignoreWhitespace: false, context: "10", parent: 2 },
      expect.any(AbortSignal),
    ),
  );
  fireEvent.click(graph.getByRole("button", { name: /^Other commit,/ }));
  await waitFor(() =>
    expect(git.jsonDiff).toHaveBeenLastCalledWith(
      repo.path,
      { kind: "commit", id: repo.commits[1].id },
      { page: 0, ignoreWhitespace: false, context: "10" },
      expect.any(AbortSignal),
    ),
  );
  expect(screen.queryByRole("combobox", { name: "Compare parent" })).toBeNull();
});

it("hides the Changes workspace with the preview and disables its commit shortcut", async () => {
  const { action, graph } = await setup();
  fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
    target: { value: "Keep this draft" },
  });
  fireEvent.click(graph.getByRole("button", { name: "Hide changes panel" }));
  expect(screen.queryByRole("region", { name: "Working tree files" })).toBeNull();
  fireEvent.keyDown(window, { key: "Enter", ...modifier });
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(graph.getByRole("button", { name: /^Current changes,/ }));
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
    "Keep this draft",
  );
});

it("reveals the repository when a signing prompt arrives as the workspace becomes inactive", async () => {
  let prompt: ReturnType<typeof signingPassphrases.useSigningPassphrase>["prompt"] = null;
  vi.spyOn(signingPassphrases, "useSigningPassphrase").mockImplementation(() => ({
    prompt,
    answer: vi.fn(),
    run: async (_id, _key, start) => start(() => {}),
  }));
  const { onActivate, setActive } = await setup();
  expect(onActivate).not.toHaveBeenCalled();
  prompt = { signingKey: "key", busy: false, error: null };
  setActive(false);
  expect(onActivate).toHaveBeenCalledWith("/repository");
  setActive(true);
  expect(screen.getByRole("dialog", { name: "Sign commit" })).toBeTruthy();
});

it("removes inactive external-tools dialogs from the shared document", async () => {
  const { setActive } = await setup();
  openChanges();
  fireEvent.click(await screen.findByRole("button", { name: "External tools" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "External tools" }));
  expect(screen.getByRole("dialog", { name: "External tools" })).toBeTruthy();
  setActive(false);
  expect(document.querySelector("dialog[open]")).toBeNull();
  setActive(true);
  expect(screen.getByRole("dialog", { name: "External tools" })).toBeTruthy();
});
