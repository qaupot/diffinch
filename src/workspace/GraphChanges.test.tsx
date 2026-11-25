import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { git, mac, type Action, type Snapshot } from "../lib/git";
import { deferred, fileChange, snapshot } from "../test/fixtures";
import RepositoryWorkspace from "./RepositoryWorkspace";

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

async function setup(repo: Snapshot = repository()) {
  const action = vi.spyOn(git, "action").mockResolvedValue("stagedFiles");
  vi.spyOn(git, "snapshot").mockResolvedValue(repo);
  const working = vi.spyOn(git, "workingState").mockResolvedValue(repo);
  await act(async () =>
    render(
      <RepositoryWorkspace
        tab={{ snapshot: repo }}
        active
        restoring={false}
        acceptRepo={vi.fn()}
        forgetWorktree={vi.fn()}
        repositoryTabs={null}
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
      />,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  const graph = within(await screen.findByRole("region", { name: "Commit graph" }));
  fireEvent.click(graph.getByRole("button", { name: /^Current changes,/ }));
  return { repo, action, working, graph };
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
  await waitFor(() =>
    expect(git.jsonDiff).toHaveBeenLastCalledWith(
      repo.path,
      { kind: "file", id: "other", staged: true },
      { ignoreWhitespace: false, page: 0 },
    ),
  );
  fireEvent.click(staged.getByRole("button", { name: "Unstage other.txt" }));
  await waitFor(() => expectAction(action, { kind: "unstage", id: "other" }));
});

it("stages and unstages hunks with the reviewed file token", async () => {
  const { action, graph } = await setup();
  vi.mocked(git.jsonDiff).mockResolvedValue({
    text: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+new\n",
    truncated: false,
    hunkToken: "reviewed-patch",
  });
  fireEvent.click(screen.getByTitle("notes.txt"));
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
  fireEvent.click(graph.getByRole("button", { name: /^Staged changes,/ }));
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

it("commits with the shortcut, freezes the draft while busy, and preserves it on failure", async () => {
  const { action } = await setup();
  const pending = deferred<never>();
  action.mockReturnValue(pending.promise);
  const summary = screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" });
  fireEvent.change(summary, { target: { value: "Graph commit" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Sign commit" }));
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
  await act(async () => pending.reject({ key: "signingFailed" }));
  expect(summary.disabled).toBe(false);
  expect(summary.value).toBe("Graph commit");
});

it("offers the conflict editor from a graph file selection", async () => {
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
  const { repo, action } = await setup();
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
});

it("hides the Changes workspace with the preview and disables its commit shortcut", async () => {
  const { action, graph } = await setup();
  fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
    target: { value: "Keep this draft" },
  });
  fireEvent.click(graph.getByRole("button", { name: "Hide diff panel" }));
  expect(screen.queryByRole("region", { name: "Working tree files" })).toBeNull();
  fireEvent.keyDown(window, { key: "Enter", ...modifier });
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(graph.getByRole("button", { name: /^Current changes,/ }));
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
    "Keep this draft",
  );
});
