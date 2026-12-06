import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { git, type Action, type RemoteRefs, type Snapshot } from "../lib/git";
import { deferred, fileChange, snapshot } from "../test/fixtures";
import RepositoryWorkspace from "./RepositoryWorkspace";
import { useRepositoryWatch } from "./useRepositoryWatch";

vi.mock("./useRepositoryWatch", () => ({ useRepositoryWatch: vi.fn() }));
vi.hoisted(() => {
  vi.stubGlobal("CSS", { supports: () => false });
});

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
  vi.stubGlobal("ClipboardItem", undefined);
  vi.spyOn(git, "jsonDiff").mockResolvedValue({ text: "", truncated: false, hunkToken: null });
  vi.spyOn(git, "commitMessage").mockResolvedValue("Saved work\n");
});

function repository() {
  const repo = snapshot();
  const tip = repo.status.head!;
  repo.commits = [
    {
      id: tip,
      shortId: tip.slice(0, 7),
      parents: [],
      subject: "Saved work",
      author: "Test",
      email: "test@example.invalid",
      date: "2026-11-15T12:00:00Z",
    },
  ];
  repo.branches = [
    { name: "main", tip, current: true, remote: false, upstream: "" },
    { name: "feature/sidebar", tip, current: false, remote: false, upstream: "" },
    { name: "origin/main", tip, current: false, remote: true, upstream: "" },
  ];
  repo.tags = [{ name: "v1.0", tip, objectId: "b".repeat(40) }];
  repo.remotes = [{ name: "origin", url: "https://example.invalid/repo.git" }];
  repo.stashes = [{ id: "stash@{0}", tip, subject: "On main: saved draft" }];
  repo.status.files = [fileChange("notes")];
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

async function setup(repo: Snapshot = repository(), restoring = false, recents: string[] = []) {
  const action = vi.spyOn(git, "action").mockResolvedValue("tagCreated");
  const acceptRepo = vi.fn();
  vi.spyOn(git, "snapshot").mockResolvedValue(repo);
  await act(async () =>
    render(
      <RepositoryWorkspace
        tab={{ snapshot: repo }}
        active
        restoring={restoring}
        acceptRepo={acceptRepo}
        forgetWorktree={vi.fn()}
        repositoryControls={portalHost()}
        syncControls={portalHost()}
        onActivate={() => {}}
        recents={recents}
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
  return { repo, action, acceptRepo };
}

function branchGroup(scope: "Local" | "Remote", expanded: boolean) {
  return within(screen.getByRole("region", { name: `${scope} branches` })).getByRole("button", {
    name: new RegExp(`^${scope}`),
    expanded,
  });
}

function expand(name: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name, expanded: false }));
}

it.each(["menu", "start"])(
  "keeps exact recent-repository names and opens the untouched path from the %s view",
  async (surface) => {
    const entries = [
      ["/repos/name\\suffix", "name\\suffix"],
      ["/repos/suffix", "suffix"],
      ["/repos/folder/", "folder"],
      ["C:\\repos\\windows", "windows"],
      ["/", "/"],
      ["C:\\", "C:\\"],
      ["\\\\host\\share", "\\\\host\\share"],
    ];
    const initial = surface === "start" ? snapshot("") : repository();
    const { action, acceptRepo } = await setup(
      initial,
      false,
      entries.map(([path]) => path),
    );
    const choose = vi.spyOn(git, "chooseFolder");
    if (surface === "menu") fireEvent.click(screen.getByRole("button", { name: "Add repository" }));
    const region = within(
      surface === "menu"
        ? screen.getByRole("menu", { name: "Add repository" })
        : screen.getByRole("region", { name: "Recent repositories" }),
    );
    for (const [path, name] of entries) {
      const button = region.getByTitle(path);
      const label =
        surface === "start" ? button.querySelector("strong") : button.querySelector("span");
      expect(label?.textContent, path).toBe(name);
    }
    const [path] = entries[0];
    const opened = snapshot(path);
    vi.mocked(git.snapshot).mockResolvedValueOnce(opened);
    fireEvent.click(region.getByTitle(path));
    await waitFor(() => expect(acceptRepo).toHaveBeenCalledWith(opened, undefined, initial.path));
    expect(git.snapshot).toHaveBeenCalledWith(path, undefined, []);
    expect(choose).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(["open", "init"] as const)(
  "does not resume %s when the native folder picker outlives its workspace",
  async (kind) => {
    const pending = deferred<string | null>();
    vi.spyOn(git, "chooseFolder").mockReturnValue(pending.promise);
    const init = vi.spyOn(git, "init").mockResolvedValue(snapshot("/late"));
    const { acceptRepo } = await setup();
    vi.mocked(git.snapshot).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Add repository" }));
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: kind === "open" ? /^Open Repository/ : "Initialize Repository",
      }),
    );
    expect(git.chooseFolder).toHaveBeenCalledOnce();
    cleanup();
    await act(async () => pending.resolve("/late"));
    expect(init).not.toHaveBeenCalled();
    expect(git.snapshot).not.toHaveBeenCalled();
    expect(acceptRepo).not.toHaveBeenCalled();
  },
);

async function openFolderDialog(kind: "clone" | "worktree") {
  if (kind === "clone") {
    fireEvent.click(screen.getByRole("button", { name: "Add repository" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Clone Repository" }));
  } else {
    fireEvent.click(screen.getByRole("button", { name: "Worktrees" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create worktree" }));
  }
  return within(screen.getByRole("dialog"));
}

it.each([
  ["/repository", "/"],
  ["C:/repository", "C:/"],
  ["C:\\Users\\dev\\repository", "C:\\Users\\dev"],
  ["\\\\server\\share\\repository", "\\\\server\\share"],
  ["/projects/strange\\name/repository", "/projects/strange\\name"],
])("uses the containing directory of %s for a new worktree", async (path, parent) => {
  const repo = { ...repository(), path };
  const choose = vi.spyOn(git, "chooseFolder");
  const { action } = await setup(repo);
  const dialog = await openFolderDialog("worktree");
  expect(dialog.getByRole<HTMLInputElement>("textbox", { name: /^Destination folder/ }).value).toBe(
    parent,
  );
  fireEvent.change(dialog.getByRole("textbox", { name: "Folder name" }), {
    target: { value: "next-checkout" },
  });
  fireEvent.change(dialog.getByRole("textbox", { name: "New Branch" }), {
    target: { value: "next-branch" },
  });
  fireEvent.submit(dialog.getByRole("button", { name: "Create worktree" }).closest("form")!);
  await waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      path,
      {
        kind: "createWorktree",
        parent,
        name: "next-checkout",
        mode: "newBranch",
        branch: "next-branch",
        start: "HEAD",
      },
      expect.any(String),
      expect.any(Function),
    ),
  );
  expect(choose).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it.each(["clone", "worktree"] as const)(
  "ignores an old folder choice after reopening a %s dialog",
  async (kind) => {
    const pending = deferred<string | null>();
    vi.spyOn(git, "chooseFolder")
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce("/current");
    const { action } = await setup();
    let dialog = await openFolderDialog("clone");
    fireEvent.click(dialog.getByRole("button", { name: "Choose…" }));
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    dialog = await openFolderDialog(kind);
    fireEvent.change(dialog.getByRole("textbox", { name: "Folder name" }), {
      target: { value: "draft-name" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Choose…" }));
    await waitFor(() =>
      expect(
        dialog.getByRole<HTMLInputElement>("textbox", { name: /^Destination folder/ }).value,
      ).toBe("/current"),
    );
    await act(async () => pending.resolve("/obsolete"));
    expect(
      dialog.getByRole<HTMLInputElement>("textbox", { name: /^Destination folder/ }).value,
    ).toBe("/current");
    expect(dialog.getByRole<HTMLInputElement>("textbox", { name: "Folder name" }).value).toBe(
      "draft-name",
    );
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(["clone", "worktree"] as const)(
  "ignores an old folder-picker error after opening a new %s dialog",
  async (kind) => {
    const pending = deferred<string | null>();
    vi.spyOn(git, "chooseFolder").mockReturnValueOnce(pending.promise);
    const { action } = await setup();
    let dialog = await openFolderDialog("clone");
    fireEvent.click(dialog.getByRole("button", { name: "Choose…" }));
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    dialog = await openFolderDialog(kind);
    fireEvent.change(dialog.getByRole("textbox", { name: "Folder name" }), {
      target: { value: "draft-name" },
    });
    await act(async () => pending.reject({ key: "gitOutput", detail: "Obsolete folder error" }));
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(dialog.getByRole<HTMLInputElement>("textbox", { name: "Folder name" }).value).toBe(
      "draft-name",
    );
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(["clone", "worktree"] as const)(
  "serializes %s folder choices and waits before submission without losing form values",
  async (kind) => {
    const pending = deferred<string | null>();
    const retry = deferred<string | null>();
    const choose = vi
      .spyOn(git, "chooseFolder")
      .mockResolvedValueOnce("/selected")
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce({ key: "gitOutput", detail: "Folder lookup failed" })
      .mockReturnValueOnce(retry.promise);
    const clone = vi.spyOn(git, "clone").mockResolvedValue(snapshot("/final/draft-name"));
    const { repo, action } = await setup();
    const dialog = await openFolderDialog(kind);
    if (kind === "clone")
      fireEvent.change(dialog.getByRole("textbox", { name: "Repository URL" }), {
        target: { value: "https://example.invalid/repo.git" },
      });
    else
      fireEvent.change(dialog.getByRole("textbox", { name: "New Branch" }), {
        target: { value: "new-checkout" },
      });
    fireEvent.change(dialog.getByRole("textbox", { name: "Folder name" }), {
      target: { value: "draft-name" },
    });
    const folder = dialog.getByRole<HTMLInputElement>("textbox", { name: /^Destination folder/ });
    const pick = dialog.getByRole<HTMLButtonElement>("button", { name: "Choose…" });
    const submit = dialog.getByRole<HTMLButtonElement>("button", {
      name: kind === "clone" ? "Clone" : "Create worktree",
    });
    fireEvent.click(pick);
    await waitFor(() => expect(folder.value).toBe("/selected"));
    fireEvent.click(pick);
    expect(pick.disabled).toBe(true);
    expect(submit.disabled).toBe(true);
    fireEvent.click(pick);
    fireEvent.submit(submit.closest("form")!);
    expect(choose).toHaveBeenCalledTimes(2);
    expect(clone).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    await act(async () => pending.resolve(null));
    expect(pick.disabled).toBe(false);
    expect(submit.disabled).toBe(false);
    expect(folder.value).toBe("/selected");
    fireEvent.click(pick);
    expect((await dialog.findByRole("alert")).textContent).toBe("Folder lookup failed");
    expect(folder.value).toBe("/selected");
    fireEvent.click(pick);
    expect(dialog.queryByRole("alert")).toBeNull();
    await act(async () => retry.resolve("/final"));
    expect(folder.value).toBe("/final");
    expect(dialog.getByRole<HTMLInputElement>("textbox", { name: "Folder name" }).value).toBe(
      "draft-name",
    );
    fireEvent.submit(submit.closest("form")!);
    if (kind === "clone") {
      await waitFor(() =>
        expect(clone).toHaveBeenCalledWith(
          "https://example.invalid/repo.git",
          "/final",
          "draft-name",
          expect.any(String),
          expect.any(Function),
        ),
      );
      expect(action).not.toHaveBeenCalled();
    } else {
      await waitFor(() =>
        expect(action).toHaveBeenCalledWith(
          repo.path,
          {
            kind: "createWorktree",
            parent: "/final",
            name: "draft-name",
            mode: "newBranch",
            branch: "new-checkout",
            start: "HEAD",
          },
          expect.any(String),
          expect.any(Function),
        ),
      );
      expect(clone).not.toHaveBeenCalled();
    }
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  },
);

function supportDeferredClipboard() {
  vi.stubGlobal(
    "ClipboardItem",
    class {
      constructor(private data: Record<string, Promise<Blob>>) {}
      getType(type: string) {
        return this.data[type];
      }
    },
  );
  return vi.fn<Clipboard["write"]>().mockImplementation(async (items) => {
    await items[0].getType("text/plain");
  });
}

it("reserves the Add repository button's width when space for tabs runs out", async () => {
  render(<style>{readFileSync("src/styles.css", "utf8")}</style>);
  await setup();
  const add = screen.getByRole("button", { name: "Add repository" });
  const anchor = getComputedStyle(add.parentElement!);
  expect(anchor.flexBasis).toBe("auto");
  expect(anchor.flexShrink).toBe("0");
  fireEvent.click(add);
  expect(screen.getByRole("menuitem", { name: /Open Repository/ })).toBeTruthy();
});

it("opens the branch sections and folds each slash-delimited path independently", async () => {
  const repo = repository();
  repo.branches.push({ ...repo.branches[1], name: "feature/ui/buttons" });
  repo.branches.push({ ...repo.branches[2], name: "origin/feature/sidebar" });
  await setup(repo);
  expect(branchGroup("Local", true)).toBeTruthy();
  expect(branchGroup("Remote", true)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Show main in the commit graph · Current branch" }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Show feature/sidebar in the commit graph" }),
  ).toBeNull();
  expand("Branch folder feature");
  expand("Branch folder feature/ui");
  expect(
    screen.getByRole("button", { name: "Show feature/ui/buttons in the commit graph" }),
  ).toBeTruthy();
  expand("Remote origin");
  expect(
    screen.getByRole("button", { name: "Branch folder origin/feature", expanded: false }),
  ).toBeTruthy();
  cleanup();
  repo.branches.push({ ...repo.branches[1], name: "feature/new/work" });
  await setup(repo);
  expect(
    screen.getByRole("button", { name: "Show feature/ui/buttons in the commit graph" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Branch folder feature/new", expanded: false }),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remote origin", expanded: true })).toBeTruthy();
  cleanup();
  await setup({ ...repo, path: "/other" });
  expect(
    screen.getByRole("button", { name: "Branch folder feature", expanded: false }),
  ).toBeTruthy();
});

it("keeps previously saved collapsed sections when reading the older branch preference", async () => {
  const repo = repository();
  localStorage.setItem(
    `diffinch.branchFolders:${repo.path}`,
    JSON.stringify(["remote", "local/feature"]),
  );
  await setup(repo);
  expect(branchGroup("Local", true)).toBeTruthy();
  expect(branchGroup("Remote", false)).toBeTruthy();
  expand("Branch folder feature");
  cleanup();
  await setup(repo);
  expect(branchGroup("Remote", false)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Branch folder feature", expanded: true }),
  ).toBeTruthy();
});

it("starts Tags and Stashes folded and remembers their separate choices per repository", async () => {
  const { repo } = await setup();
  expect(screen.getByRole("button", { name: "Tags 1", expanded: false })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Stashes 1", expanded: false })).toBeTruthy();
  expand("Tags 1");
  expect(screen.getByRole("button", { name: "Show v1.0 in the commit graph" })).toBeTruthy();
  cleanup();
  await setup(repo);
  expect(screen.getByRole("button", { name: "Tags 1", expanded: true })).toBeTruthy();
  expand("Stashes 1");
  fireEvent.click(screen.getByRole("button", { name: "Tags 1", expanded: true }));
  cleanup();
  await setup(repo);
  expect(screen.getByRole("button", { name: "Tags 1", expanded: false })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Stashes 1", expanded: true })).toBeTruthy();
  cleanup();
  await setup({ ...repo, path: "/other" });
  expect(screen.getByRole("button", { name: "Stashes 1", expanded: false })).toBeTruthy();
});

it("confirms discard for the right-clicked file while another file is selected", async () => {
  const repo = repository();
  const target = fileChange("src/target", "M", "M");
  repo.status.files.push(target);
  const { action } = await setup(repo);
  const plan = { id: target.id, token: "reviewed-state" };
  const prepare = vi.spyOn(git, "discardPlan").mockResolvedValue(plan);
  const unstaged = within(screen.getByRole("region", { name: "Unstaged files" }));
  const selected = unstaged.getByTitle("notes.txt");
  const row = unstaged.getByTitle(target.path);
  const menuLabel = "Discard changes to src/target.txt…";

  fireEvent.contextMenu(row, { clientX: 180, clientY: 300 });
  expect(selected.getAttribute("aria-pressed")).toBe("true");
  expect(prepare).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("menuitem", { name: menuLabel }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(prepare).toHaveBeenCalledWith(repo.path, target.id);
  expect(dialog.getByText(/working copy of src\/target\.txt/)).toBeTruthy();
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(action).not.toHaveBeenCalled();

  fireEvent.keyDown(row, { key: "F10", shiftKey: true });
  const item = screen.getByRole("menuitem", { name: menuLabel });
  expect(document.activeElement).toBe(item);
  fireEvent.keyDown(item, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(row);
  fireEvent.keyDown(row, { key: "ContextMenu" });
  fireEvent.click(screen.getByRole("menuitem", { name: menuLabel }));
  fireEvent.click(
    within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard changes" }),
  );
  await waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      repo.path,
      { kind: "discard", ...plan },
      expect.any(String),
      expect.any(Function),
    ),
  );
});

it("confirms permanent deletion of only the right-clicked untracked file", async () => {
  const repo = repository();
  const target = fileChange("new", ".", "?");
  repo.status.files.push(target);
  const { action } = await setup(repo);
  const plan = { id: target.id, token: "reviewed-new-file" };
  const prepare = vi.spyOn(git, "discardPlan").mockResolvedValue(plan);
  const files = within(screen.getByRole("region", { name: "Unstaged files" }));
  const row = files.getByTitle(target.path);
  fireEvent.contextMenu(row);
  fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes to new.txt…" }));
  let dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByRole("heading", { name: "Delete untracked file?" })).toBeTruthy();
  expect(dialog.getByText(/new.txt will be permanently deleted/)).toBeTruthy();
  expect(dialog.getByText(/cannot be undone/)).toBeTruthy();
  expect(files.getByTitle("notes.txt").getAttribute("aria-pressed")).toBe("true");
  expect(prepare).toHaveBeenCalledWith(repo.path, target.id);
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(action).not.toHaveBeenCalled();

  fireEvent.keyDown(row, { key: "ContextMenu" });
  fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes to new.txt…" }));
  dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Delete file" }));
  await waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      repo.path,
      { kind: "discard", ...plan },
      expect.any(String),
      expect.any(Function),
    ),
  );
});

it("offers no discard menu on staged, conflicted, or submodule rows", async () => {
  const repo = repository();
  repo.status.files = [
    fileChange("partial", "M", "M"),
    { ...fileChange("conflict", "U", "U"), conflict: true },
    { ...fileChange("module"), submodule: true },
  ];
  await setup(repo);
  const staged = within(screen.getByRole("region", { name: "Staged files" }));
  const unstaged = within(screen.getByRole("region", { name: "Unstaged files" }));
  for (const row of [
    staged.getByTitle("partial.txt"),
    unstaged.getByTitle("conflict.txt"),
    unstaged.getByTitle("module.txt"),
  ]) {
    fireEvent.contextMenu(row);
    expect(screen.queryByRole("menu")).toBeNull();
  }
});

it.each(["M", "?"])(
  "blocks the %s file discard menu while the repository is busy",
  async (worktree) => {
    const repo = repository();
    repo.status.files = [fileChange("notes", ".", worktree)];
    await setup(repo, true);
    const unstaged = within(screen.getByRole("region", { name: "Unstaged files" }));
    fireEvent.contextMenu(unstaged.getByTitle("notes.txt"));
    expect(screen.queryByRole("menu")).toBeNull();
  },
);

it.each(["loaded message", "existing draft"])(
  "does not retarget an amend %s when HEAD refreshes before confirmation",
  async (mode) => {
    const message = vi
      .spyOn(git, "commitMessage")
      .mockResolvedValue(" \t\r\nOriginal\r\nA\r\n\r\n    Original body\r\n");
    const { repo, action } = await setup();
    if (mode === "existing draft") {
      fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
        target: { value: "Original A" },
      });
    }
    fireEvent.click(screen.getByRole("checkbox", { name: "Amend last commit" }));
    await waitFor(() =>
      expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
        "Original A",
      ),
    );
    if (mode === "loaded message")
      expect(message).toHaveBeenCalledWith(repo.path, repo.status.head);
    else expect(message).not.toHaveBeenCalled();
    const later = { ...repo, status: { ...repo.status, head: "b".repeat(40) } };
    vi.mocked(git.snapshot).mockResolvedValue(later);
    await act(async () => {
      expect(vi.mocked(useRepositoryWatch).mock.lastCall![2]("full")).toBe(true);
    });
    fireEvent.click(screen.getByRole("button", { name: /^Amend commit/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("amendment target changed");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "Original A",
    );

    // Explicitly selecting the new target preserves the user's draft.
    fireEvent.click(screen.getByRole("checkbox", { name: "Amend last commit" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Amend last commit" }));
    fireEvent.click(screen.getByRole("button", { name: /^Amend commit/ }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Amend commit" }),
    );
    await waitFor(() =>
      expect(action).toHaveBeenCalledWith(
        repo.path,
        expect.objectContaining({
          kind: "commit",
          summary: "Original A",
          description: mode === "loaded message" ? "    Original body" : "",
          amend: { branch: "main", head: later.status.head },
        }),
        expect.any(String),
        expect.any(Function),
      ),
    );
  },
);

it.each([
  ["Merge into current branch…", "Merge branch", "merge"],
  ["Rebase current branch…", "Rebase branch", "rebase"],
  ["Cherry-pick…", "Cherry-pick", "cherryPick"],
  ["Revert…", "Revert commit", "revert"],
])("keeps the reviewed branch when confirming %s after a refresh", async (menu, label, kind) => {
  const initial = repository();
  // Selecting a commit on another branch offers merge and rebase actions.
  initial.commits.unshift({
    ...initial.commits[0],
    id: "b".repeat(40),
    shortId: "bbbbbbb",
    subject: "Source commit",
  });
  initial.branches[1].tip = "b".repeat(40);
  const { repo, action } = await setup(initial);
  action.mockRejectedValue({ key: "staleHistoryAction" });
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  await screen.findByRole("region", { name: "Commit graph" });
  fireEvent.click(screen.getByRole("button", { name: /^Source commit,/ }));
  fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
  fireEvent.click(
    within(screen.getByRole("region", { name: "Commit graph" })).getByRole("menuitem", {
      name: menu,
    }),
  );
  vi.mocked(git.snapshot).mockResolvedValue({
    ...repo,
    status: { ...repo.status, branch: "other", head: "c".repeat(40) },
  });
  await act(async () => {
    expect(vi.mocked(useRepositoryWatch).mock.lastCall![2]("full")).toBe(true);
  });
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: label }));
  const source =
    kind === "merge" || kind === "rebase"
      ? { name: "feature/sidebar", remote: false, tip: "b".repeat(40) }
      : { id: "b".repeat(40) };
  await waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      repo.path,
      { kind, ...source, target: { branch: "main", head: repo.status.head } },
      expect.any(String),
      expect.any(Function),
    ),
  );
  expect((await dialog.findByRole("alert")).textContent).toContain("branch or commit changed");
});

it("keeps the original checkout and source tip in the rebase branch picker", async () => {
  const { repo, action } = await setup();
  action.mockRejectedValue({ key: "staleHistoryAction" });
  fireEvent.click(screen.getByRole("button", { name: "Git actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Rebase onto branch…" }));
  const dialog = within(screen.getByRole("dialog"));
  vi.mocked(git.snapshot).mockResolvedValue({
    ...repo,
    status: { ...repo.status, branch: "other", head: "b".repeat(40) },
    branches: repo.branches.map((branch) => ({ ...branch, tip: "b".repeat(40) })),
  });
  await act(async () => {
    expect(vi.mocked(useRepositoryWatch).mock.lastCall![2]("full")).toBe(true);
  });
  fireEvent.click(dialog.getByRole("button", { name: "Rebase branch" }));
  await waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      repo.path,
      {
        kind: "rebase",
        name: "feature/sidebar",
        remote: false,
        tip: repo.status.head,
        target: { branch: "main", head: repo.status.head },
      },
      expect.any(String),
      expect.any(Function),
    ),
  );
  expect((await dialog.findByRole("alert")).textContent).toContain("branch or commit changed");
});

it.each(["main", null])(
  "keeps the reviewed amend target after a refresh from branch %s and preserves rejected drafts",
  async (branch) => {
    const initial = repository();
    initial.status.branch = branch;
    const { repo, action } = await setup(initial);
    action.mockRejectedValue({ key: "staleAmend" });
    fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
      target: { value: "Reviewed amendment" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Commit description" }), {
      target: { value: "Keep this body" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Amend last commit" }));
    fireEvent.click(screen.getByRole("button", { name: /^Amend commit/ }));
    expect(action).not.toHaveBeenCalled();

    const latest = {
      ...repo,
      status: { ...repo.status, branch: "other", head: "b".repeat(40) },
    };
    vi.mocked(git.snapshot).mockResolvedValue(latest);
    await act(async () => {
      expect(vi.mocked(useRepositoryWatch).mock.lastCall![2]("full")).toBe(true);
    });
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Amend commit" }));
    await waitFor(() =>
      expect(action).toHaveBeenCalledWith(
        repo.path,
        {
          kind: "commit",
          summary: "Reviewed amendment",
          description: "Keep this body",
          sign: false,
          amend: { branch, head: repo.status.head },
        },
        expect.any(String),
        expect.any(Function),
      ),
    );
    expect((await dialog.findByRole("alert")).textContent).toContain("branch or commit changed");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "Reviewed amendment",
    );
    expect(
      screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Commit description" }).value,
    ).toBe("Keep this body");
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: "Amend last commit" }).checked,
    ).toBe(true);
    expect(action).toHaveBeenCalledTimes(1);
  },
);

it("keeps the reviewed force-push destination when the repository refreshes during confirmation", async () => {
  const initial = repository();
  initial.status.upstream = "origin/main";
  initial.pushLease = {
    branch: "main",
    head: initial.status.head!,
    remote: "origin",
    target: "refs/heads/main",
    expected: "b".repeat(40),
    destination: "reviewed-destination",
  };
  const { repo, action } = await setup(initial);
  action.mockRejectedValue({ key: "stalePushLease" });
  fireEvent.click(screen.getByRole("button", { name: "Git actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Force push with lease…" }));
  expect(action).not.toHaveBeenCalled();
  vi.mocked(git.snapshot).mockResolvedValue({
    ...repo,
    pushLease: { ...initial.pushLease, destination: "changed-destination" },
  });
  await act(async () => {
    expect(vi.mocked(useRepositoryWatch).mock.lastCall![2]("full")).toBe(true);
  });
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Force push with lease" }));
  await waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      repo.path,
      { kind: "forcePush", lease: initial.pushLease },
      expect.any(String),
      expect.any(Function),
    ),
  );
  expect((await dialog.findByRole("alert")).textContent).toContain("push destination changed");
  expect(action).toHaveBeenCalledTimes(1);
});

it.each(["Compare", "File history", "Git LFS", "Commit graph", "Find", "Branches"])(
  "opens %s on demand and preserves the commit draft when returning to Changes",
  async (view) => {
    const repo = repository();
    const inspection = vi.spyOn(git, "inspectFile").mockResolvedValue({
      kind: "catalog",
      data: { revision: repo.status.head!, files: ["notes.txt"] },
    });
    const tools = vi.spyOn(git, "inspectRepository").mockResolvedValue({
      kind: "tools",
      data: {
        kind: "lfs",
        available: true,
        version: "git-lfs/test",
        patterns: "",
        files: [],
      },
    });
    await setup(repo);
    fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
      target: { value: "Keep my draft" },
    });
    expect(inspection).not.toHaveBeenCalled();
    expect(tools).not.toHaveBeenCalled();
    if (view === "Git LFS") fireEvent.click(screen.getByRole("button", { name: "Repository" }));
    fireEvent.click(
      within(screen.getByRole("complementary", { name: "Repository navigation" })).getByRole(
        "button",
        { name: view },
      ),
    );
    // Only the selected panel suspends; navigation stays available while it loads.
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /^Changes/ }).disabled).toBe(
      false,
    );
    if (view === "Compare") {
      expect(await screen.findByRole("combobox", { name: "Base" })).toBeTruthy();
    } else if (view === "File history") {
      const panel = within(await screen.findByRole("region", { name: "File history" }));
      expect(await panel.findByRole("button", { name: "notes.txt" })).toBeTruthy();
      expect(inspection).toHaveBeenCalledWith(
        repo.path,
        { kind: "catalog", revision: repo.status.head },
        expect.any(String),
        expect.any(Function),
      );
    } else if (view === "Git LFS") {
      expect(
        await screen.findByRole("button", { name: "Enable LFS in this repository" }),
      ).toBeTruthy();
      expect(tools).toHaveBeenCalledWith(
        repo.path,
        { kind: "tools", tool: "lfs" },
        expect.any(String),
        expect.any(Function),
      );
    } else if (view === "Branches") {
      expect(await screen.findByRole("heading", { name: "Branches", level: 1 })).toBeTruthy();
    } else {
      expect(
        await screen.findByRole("region", { name: view === "Find" ? "Find commits" : view }),
      ).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("button", { name: /^Changes/ }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "Keep my draft",
    );
  },
);

it.each([
  ["Branches", "New Branch", "Create branch", "createBranch"],
  ["Tags", "New Tag", "Create tag", "createTag"],
] as const)(
  "creates from the %s sidebar without leaving Changes",
  async (section, add, submit, kind) => {
    const { repo, action } = await setup();
    fireEvent.click(
      within(screen.getByRole("region", { name: section })).getByRole("button", { name: add }),
    );
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "new-reference" } });
    fireEvent.click(dialog.getByRole("button", { name: submit }));
    await waitFor(() =>
      expect(action).toHaveBeenCalledWith(
        repo.path,
        {
          kind,
          name: "new-reference",
          start: undefined,
          ...(kind === "createBranch" ? { checkout: true } : {}),
        },
        expect.any(String),
        expect.any(Function),
      ),
    );
    expect(screen.getByRole("heading", { name: "Changes", level: 2 })).toBeTruthy();
  },
);

it("stashes with the chosen message and untracked option from the sidebar", async () => {
  const { repo, action } = await setup();
  fireEvent.click(
    within(screen.getByRole("region", { name: "Stashes" })).getByRole("button", {
      name: "Stash changes",
    }),
  );
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("Message"), { target: { value: "Work in progress" } });
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Stash changes" }));
  await waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      repo.path,
      {
        kind: "stash",
        message: "Work in progress",
        includeUntracked: false,
      },
      expect.any(String),
      expect.any(Function),
    ),
  );
});

const deletions: [string, string, string, string, Action][] = [
  [
    "Branches",
    "feature/sidebar",
    "Delete feature/sidebar",
    "Delete branch",
    { kind: "deleteBranch", name: "feature/sidebar", tip: "a".repeat(40) },
  ],
  [
    "Tags",
    "v1.0",
    "Delete tag v1.0",
    "Delete tag",
    { kind: "deleteTag", name: "v1.0", objectId: "b".repeat(40) },
  ],
  [
    "Stashes",
    "stash@{0}",
    "Drop stash@{0}",
    "Drop stash",
    { kind: "dropStash", id: "stash@{0}", tip: "a".repeat(40) },
  ],
];

it.each(deletions)(
  "keeps %s deletion out of the inline sidebar and detail actions",
  async (section, _name, remove) => {
    await setup();
    expand(section === "Branches" ? "Branch folder feature" : `${section} 1`);
    const region = within(screen.getByRole("region", { name: section }));
    expect(region.queryByRole("button", { name: remove })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: section }));
    await screen.findByRole("heading", { name: section, level: 1 });
    expect(screen.queryByRole("button", { name: remove })).toBeNull();
  },
);

it("keeps a tall graph context menu inside the window at the pointer's edge", async () => {
  await setup();
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  await screen.findByRole("region", { name: "Commit graph" });
  const row = screen.getByRole("button", { name: /^Saved work,/ });
  fireEvent.contextMenu(row, { clientX: 0, clientY: innerHeight - 1 });
  const panel = screen.getByRole("menuitem", { name: "Copy commit title" }).parentElement!;
  const rect = vi.spyOn(panel, "getBoundingClientRect");
  rect.mockReturnValue(new DOMRect(0, 0, 214, 480));
  fireEvent(window, new Event("resize"));
  expect(panel.style.left).toBe("8px");
  expect(panel.style.top).toBe(`${innerHeight - 480 - 8}px`);
});

it.each(["success", "failure"] as const)(
  "ignores an old clipboard %s after a newer copy or Git operation completes",
  async (outcome) => {
    const first = deferred<void>();
    const duringOperation = deferred<void>();
    const writeText = vi
      .fn<Clipboard["writeText"]>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(duringOperation.promise);
    vi.spyOn(window, "navigator", "get").mockReturnValue(
      Object.create(navigator, { clipboard: { value: { writeText } } }),
    );
    const { action } = await setup();
    fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
    await screen.findByRole("region", { name: "Commit graph" });
    const row = screen.getByRole("button", { name: /^Saved work,/ });
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit title" }));
    fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit SHA" }));
    await screen.findByText("Commit SHA copied");
    await act(async () =>
      outcome === "success" ? first.resolve() : first.reject(new Error("old clipboard failure")),
    );
    expect(screen.getByText("Commit SHA copied")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit title" }));
    expect(screen.queryByText("Commit SHA copied")).toBeNull();
    action.mockRejectedValueOnce({ key: "gitOutput", detail: "newest operation failure" });
    fireEvent.click(screen.getByRole("button", { name: "Changes1" }));
    fireEvent.click(screen.getByRole("button", { name: "Stage notes.txt" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("newest operation failure"),
    );
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "Stage notes.txt" }).disabled,
      ).toBe(false),
    );
    await act(async () =>
      outcome === "success"
        ? duringOperation.resolve()
        : duringOperation.reject(new Error("late clipboard failure")),
    );
    expect(screen.getByRole("alert").textContent).toContain("newest operation failure");
    expect(screen.queryByText("Commit title copied")).toBeNull();
  },
);

it("copies the graph commit's title and SHA separately and reports clipboard failures", async () => {
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  vi.spyOn(window, "navigator", "get").mockReturnValue(
    Object.create(navigator, { clipboard: { value: { writeText } } }),
  );
  const { repo } = await setup();
  const commit = repo.commits[0];
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  await screen.findByRole("region", { name: "Commit graph" });
  const row = screen.getByRole("button", { name: /^Saved work,/ });
  fireEvent.contextMenu(row);
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit title" }));
  expect(writeText).toHaveBeenLastCalledWith(commit.subject);
  expect(await screen.findByText("Commit title copied")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit SHA" }));
  expect(writeText).toHaveBeenLastCalledWith(commit.id);
  expect(await screen.findByText("Commit SHA copied")).toBeTruthy();

  writeText.mockRejectedValueOnce(new Error("Permission denied"));
  fireEvent.contextMenu(row);
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit title" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Couldn’t copy the commit title.\nSaved work",
  );
});

it("shows the selected commit body beneath the graph and ignores superseded reads", async () => {
  const repo = repository();
  const tip = repo.commits[0];
  const parentId = "b".repeat(40);
  tip.parents = [parentId];
  repo.commits.push({
    ...tip,
    id: parentId,
    shortId: parentId.slice(0, 7),
    subject: "Earlier work",
    parents: [],
  });
  const pending = deferred<string>();
  const read = vi
    .mocked(git.commitMessage)
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce("Earlier\r\nwork\r\n\r\n  First paragraph\r\n\r\nLast paragraph\r\n");
  await setup(repo);
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  await screen.findByRole("region", { name: "Commit graph" });
  const graph = within(screen.getByRole("region", { name: "Commit graph" }));
  const description = () => graph.getByRole("region", { name: "Commit description" });
  const tipRow = graph.getByRole("button", { name: /^Saved work,/ });
  fireEvent.click(tipRow);
  expect(read).toHaveBeenCalledWith(repo.path, tip.id);
  expect(within(description()).getByRole("status").textContent).toBe("Loading description…");
  fireEvent.keyDown(tipRow, { key: "ArrowDown" });
  expect(read).toHaveBeenCalledWith(repo.path, parentId);
  const body = await within(description()).findByText("First paragraph Last paragraph");
  expect(body.textContent).toBe("  First paragraph\r\n\r\nLast paragraph");
  await act(async () => pending.resolve("Saved work\n\nSuperseded body"));
  expect(description().textContent).not.toContain("Superseded body");

  fireEvent.click(tipRow);
  expect(await within(description()).findByText("No description")).toBeTruthy();
  fireEvent.click(graph.getByRole("button", { name: /^Current changes,/ }));
  expect(graph.queryByRole("region", { name: "Commit description" })).toBeNull();
});

it("retries a failed commit description without changing the selected commit or graph viewport", async () => {
  const recovered = deferred<string>();
  const read = vi
    .mocked(git.commitMessage)
    .mockRejectedValueOnce({ key: "gitOutput", detail: "description unavailable" })
    .mockRejectedValueOnce({ key: "gitOutput", detail: "still unavailable" })
    .mockReturnValueOnce(recovered.promise);
  const { repo } = await setup();
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  const graph = await screen.findByRole("region", { name: "Commit graph" });
  const row = within(graph).getByRole("button", { name: /^Saved work,/ });
  fireEvent.click(row);
  const description = within(await screen.findByRole("region", { name: "Commit description" }));
  expect((await description.findByRole("alert")).textContent).toContain("description unavailable");
  const viewport = graph.querySelector<HTMLElement>(".graph-scroll")!;
  viewport.scrollTop = 125;
  fireEvent.click(description.getByRole("button", { name: "Retry loading description" }));
  await waitFor(() =>
    expect(description.getByRole("alert").textContent).toContain("still unavailable"),
  );
  fireEvent.click(description.getByRole("button", { name: "Retry loading description" }));
  expect(description.getByRole("status").textContent).toBe("Loading description…");
  expect(description.queryByRole("button")).toBeNull();
  expect(read).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenLastCalledWith(repo.path, repo.commits[0].id);
  expect(row.getAttribute("aria-pressed")).toBe("true");
  expect(viewport.scrollTop).toBe(125);
  await act(async () => recovered.resolve("Saved work\n\nRecovered body\n"));
  expect(description.getByText("Recovered body")).toBeTruthy();
  expect(description.queryByRole("alert")).toBeNull();
  expect(viewport.scrollTop).toBe(125);
});

it("copies a found commit's SHA and original message while preserving the search and commit draft", async () => {
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  vi.spyOn(window, "navigator", "get").mockReturnValue(
    Object.create(navigator, { clipboard: { value: { writeText } } }),
  );
  const repo = repository();
  const found = {
    ...repo.commits[0],
    id: "b".repeat(40),
    shortId: "bbbbbbb",
    subject: "Found title folded by Git",
    description: "Displayed body",
    references: "release/search",
  };
  const search = vi
    .spyOn(git, "searchCommits")
    .mockResolvedValue({ commits: [found], hasMore: false });
  const message = "Found title\n  folded by Git\n\n본문 日本語\n\n  preserved spaces  \n\n";
  vi.mocked(git.commitMessage).mockResolvedValue(message);
  const { action } = await setup(repo);
  fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
    target: { value: "Keep my draft" },
  });
  fireEvent.click(
    within(screen.getByRole("complementary", { name: "Repository navigation" })).getByRole(
      "button",
      { name: "Find" },
    ),
  );
  const panel = within(await screen.findByRole("region", { name: "Find commits" }));
  const input = panel.getByRole<HTMLInputElement>("textbox", { name: "Find a commit" });
  fireEvent.change(input, { target: { value: "Found" } });
  const details = within(await panel.findByRole("region", { name: "Commit description" }));
  fireEvent.click(details.getByRole("button", { name: "Copy commit SHA" }));
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(found.id));
  expect(git.commitMessage).not.toHaveBeenCalled();
  fireEvent.click(details.getByRole("button", { name: "Copy full commit message" }));
  expect(await screen.findByText("Commit message copied")).toBeTruthy();
  expect(git.commitMessage).toHaveBeenCalledExactlyOnceWith(repo.path, found.id);
  expect(writeText).toHaveBeenLastCalledWith(message);
  expect(input.value).toBe("Found");
  expect(search).toHaveBeenCalledTimes(1);
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /^Changes/ }));
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
    "Keep my draft",
  );
});

it("copies the complete commit message verbatim and recovers from read and clipboard failures", async () => {
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  vi.spyOn(window, "navigator", "get").mockReturnValue(
    Object.create(navigator, { clipboard: { value: { writeText } } }),
  );
  const repo = repository();
  repo.commits[0].description = "Already displayed body";
  const pending = deferred<string>();
  const message = "제목 첫 줄\n  second title line\n\n본문 日本語\n\n  indented detail  \n\n";
  const read = vi
    .mocked(git.commitMessage)
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(message);
  await setup(repo);
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  await screen.findByRole("region", { name: "Commit graph" });
  const row = screen.getByRole("button", { name: /^Saved work,/ });
  const copyMessage = () => {
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy full commit message" }));
  };
  copyMessage();
  expect(screen.queryByText("Commit message copied")).toBeNull();
  expect(read).toHaveBeenLastCalledWith(repo.path, repo.commits[0].id);
  expect(writeText).not.toHaveBeenCalled();
  await act(async () => pending.resolve(message));
  expect(writeText).toHaveBeenLastCalledWith(message);
  expect(screen.getByText("Commit message copied")).toBeTruthy();

  read.mockRejectedValueOnce({ key: "gitOutput", detail: "message unavailable" });
  copyMessage();
  expect((await screen.findByRole("alert")).textContent).toContain("message unavailable");
  expect(writeText).toHaveBeenCalledTimes(1);

  writeText.mockRejectedValueOnce(new Error("Clipboard denied"));
  copyMessage();
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain("Couldn’t copy the commit message."),
  );
  copyMessage();
  expect(await screen.findByText("Commit message copied")).toBeTruthy();
  expect(writeText).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(
  (["copy", "operation", "unmount"] as const).flatMap((next) =>
    ([false, true] as const).map((deferredContent) => ({ next, deferredContent })),
  ),
)(
  "does not copy a message whose read was superseded by $next (deferred content: $deferredContent)",
  async ({ next, deferredContent }) => {
    const pending = deferred<string>();
    const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
    const write = deferredContent ? supportDeferredClipboard() : undefined;
    vi.spyOn(window, "navigator", "get").mockReturnValue(
      Object.create(navigator, { clipboard: { value: { writeText, write } } }),
    );
    const repo = repository();
    repo.commits[0].description = "Existing description";
    vi.mocked(git.commitMessage).mockReturnValueOnce(pending.promise);
    const { action } = await setup(repo);
    fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
    await screen.findByRole("region", { name: "Commit graph" });
    const row = screen.getByRole("button", { name: /^Saved work,/ });
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy full commit message" }));
    const content = write?.mock.calls[0][0][0].getType("text/plain");
    const abandoned = content && expect(content).rejects.toMatchObject({ name: "AbortError" });
    if (next === "copy") {
      fireEvent.contextMenu(row);
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit SHA" }));
      await screen.findByText("Commit SHA copied");
    } else if (next === "operation") {
      action.mockRejectedValueOnce({ key: "gitOutput", detail: "new operation failure" });
      fireEvent.click(screen.getByRole("button", { name: "Changes1" }));
      fireEvent.click(screen.getByRole("button", { name: "Stage notes.txt" }));
      await waitFor(() =>
        expect(screen.getByRole("alert").textContent).toContain("new operation failure"),
      );
      await waitFor(() =>
        expect(
          screen.getByRole<HTMLButtonElement>("button", { name: "Stage notes.txt" }).disabled,
        ).toBe(false),
      );
    } else cleanup();
    await act(async () => pending.resolve("Obsolete message\n\nMust not replace the clipboard\n"));
    await abandoned;
    expect(writeText.mock.calls).toEqual(next === "copy" ? [[repo.commits[0].id]] : []);
    if (next === "copy") expect(screen.getByText("Commit SHA copied")).toBeTruthy();
    if (next === "operation")
      expect(screen.getByRole("alert").textContent).toContain("new operation failure");
    expect(screen.queryByText("Commit message copied")).toBeNull();
  },
);

it("starts a deferred clipboard write during the click and reports a later message-read failure", async () => {
  const write = supportDeferredClipboard();
  const writeText = vi.fn<Clipboard["writeText"]>();
  vi.spyOn(window, "navigator", "get").mockReturnValue(
    Object.create(navigator, { clipboard: { value: { write, writeText } } }),
  );
  const repo = repository();
  repo.commits[0].description = "Existing description";
  const pending = deferred<string>();
  const read = vi.mocked(git.commitMessage).mockReturnValueOnce(pending.promise);
  await setup(repo);
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  await screen.findByRole("region", { name: "Commit graph" });
  const row = screen.getByRole("button", { name: /^Saved work,/ });
  fireEvent.contextMenu(row);
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy full commit message" }));
  expect(write).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Commit message copied")).toBeNull();
  const content = write.mock.calls[0][0][0].getType("text/plain");
  const message = "원본 제목\r\n\r\n本文  \r\n\n";
  await act(async () => pending.resolve(message));
  const blob = await content;
  expect(blob.type).toBe("text/plain");
  const text = await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsText(blob);
  });
  expect(text).toBe(message);
  expect(screen.getByText("Commit message copied")).toBeTruthy();
  expect(writeText).not.toHaveBeenCalled();

  read.mockRejectedValueOnce({ key: "gitOutput", detail: "deferred message unavailable" });
  fireEvent.contextMenu(row);
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy full commit message" }));
  expect((await screen.findByRole("alert")).textContent).toContain("deferred message unavailable");
});

it("handles a message-read rejection even when clipboard permission was denied first", async () => {
  const write = supportDeferredClipboard().mockRejectedValue(new Error("Permission denied"));
  vi.spyOn(window, "navigator", "get").mockReturnValue(
    Object.create(navigator, { clipboard: { value: { write } } }),
  );
  const repo = repository();
  repo.commits[0].description = "Existing description";
  const pending = deferred<string>();
  vi.mocked(git.commitMessage).mockReturnValueOnce(pending.promise);
  await setup(repo);
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  await screen.findByRole("region", { name: "Commit graph" });
  fireEvent.contextMenu(screen.getByRole("button", { name: /^Saved work,/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy full commit message" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Couldn’t copy the commit message.",
  );
  await act(async () => pending.reject({ key: "gitOutput", detail: "late read failure" }));
  expect(screen.getByRole("alert").textContent).toContain("Couldn’t copy the commit message.");
});

it("shows references in the Labels column and leaves it empty on rows without references", async () => {
  const repo = repository();
  const tip = repo.commits[0];
  const parentId = "b".repeat(40);
  tip.parents = [parentId];
  repo.commits.push({
    ...tip,
    id: parentId,
    shortId: parentId.slice(0, 7),
    subject: "Earlier work",
    parents: [],
  });
  repo.status.files.push(fileChange("staged-notes", "A", "."));
  await setup(repo);
  fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
  await screen.findByRole("region", { name: "Commit graph" });
  const graph = within(screen.getByRole("region", { name: "Commit graph" }));
  const header = graph.getByText("Labels").closest(".graph-columns")!;
  expect(Array.from(header.children, (cell) => cell.textContent)).toEqual([
    "Graph",
    "Labels",
    "Commit",
    "Author",
    "Date & time",
  ]);
  const row = graph.getByRole("button", { name: /^Saved work,/ });
  expect(Array.from(row.children[1].children, (badge) => badge.textContent)).toEqual([
    "HEAD",
    "main",
    "feature/sidebar",
    "origin/main",
    "v1.0",
    "stash@{0}",
  ]);
  expect(row.children[2].textContent).toBe(tip.subject + tip.shortId);
  for (const subject of ["Earlier work", "Current changes", "Staged changes"]) {
    const entry = graph.getByRole("button", { name: new RegExp(`^${subject},`) });
    expect(entry.children[1].textContent).toBe("");
    expect(entry.children[2].textContent).toContain(subject);
  }
});

it.each(["tag", "branch"] as const)(
  "keeps the reviewed %s target when it changes during confirmation",
  async (kind) => {
    const { repo, action } = await setup();
    const name = kind === "tag" ? "v1.0" : "feature/sidebar";
    const label = `Delete ${kind}`;
    const reviewed = (state: Snapshot): Action =>
      kind === "tag"
        ? { kind: "deleteTag", name, objectId: state.tags[0].objectId }
        : { kind: "deleteBranch", name, tip: state.branches[1].tip };
    fireEvent.change(screen.getByRole("textbox", { name: "Commit summary" }), {
      target: { value: "Uncommitted draft" },
    });
    expand(kind === "tag" ? "Tags 1" : "Branch folder feature");
    const openDelete = () => {
      fireEvent.contextMenu(
        screen.getByRole("button", {
          name: `Show ${name} in the commit graph`,
        }),
      );
      fireEvent.click(
        screen.getByRole("menuitem", { name: `${kind === "tag" ? label : "Delete"} ${name}` }),
      );
    };
    openDelete();
    const updated = {
      ...repo,
      // An annotation-only edit keeps the tag's peeled commit unchanged.
      tags: [{ ...repo.tags[0], objectId: "c".repeat(40) }],
      branches: repo.branches.map((branch, index) =>
        index === 1 ? { ...branch, tip: "c".repeat(40) } : branch,
      ),
    };
    vi.mocked(git.snapshot).mockResolvedValue(updated);
    await act(async () => {
      expect(vi.mocked(useRepositoryWatch).mock.lastCall![2]("full")).toBe(true);
    });
    action.mockRejectedValueOnce({ key: kind === "tag" ? "staleTag" : "staleBranch" });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: label }));
    await waitFor(() =>
      expect(action).toHaveBeenLastCalledWith(
        repo.path,
        reviewed(repo),
        expect.any(String),
        expect.any(Function),
      ),
    );
    const dialog = within(screen.getByRole("dialog"));
    expect((await dialog.findByRole("alert")).textContent).toContain(`The ${kind} changed`);
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Commit summary" }).value).toBe(
      "Uncommitted draft",
    );
    openDelete();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: label }));
    await waitFor(() =>
      expect(action).toHaveBeenLastCalledWith(
        repo.path,
        reviewed(updated),
        expect.any(String),
        expect.any(Function),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  },
);

it.each(deletions)(
  "offers %s deletion from the selected history commit",
  async (_section, _name, remove, confirm, expected) => {
    const { repo, action } = await setup();
    fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
    await screen.findByRole("region", { name: "Commit graph" });
    fireEvent.click(screen.getByRole("button", { name: /^Saved work,/ }));
    fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
    const graph = within(screen.getByRole("region", { name: "Commit graph" }));
    expect(graph.queryByRole("button", { name: "Delete main" })).toBeNull();
    expect(graph.queryByRole("button", { name: "Delete origin/main" })).toBeNull();
    fireEvent.click(graph.getByRole("menuitem", { name: remove }));
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: confirm }));
    await waitFor(() =>
      expect(action).toHaveBeenCalledWith(
        repo.path,
        expected,
        expect.any(String),
        expect.any(Function),
      ),
    );
  },
);

it.each(deletions)(
  "confirms %s deletion from the sidebar context menu without navigating",
  async (section, name, remove, confirm, expected) => {
    const { repo, action } = await setup();
    expand(section === "Branches" ? "Branch folder feature" : `${section} 1`);
    const region = within(screen.getByRole("region", { name: section }));
    const label = `Show ${name} in the commit graph`;
    const target = region.getByRole("button", { name: label });
    fireEvent.contextMenu(target, { clientX: 180, clientY: 300 });
    expect(screen.getByRole("heading", { name: "Changes", level: 2 })).toBeTruthy();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: remove }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(action).not.toHaveBeenCalled();
    fireEvent.contextMenu(target, { clientX: 180, clientY: 300 });
    fireEvent.click(screen.getByRole("menuitem", { name: remove }));
    vi.mocked(git.snapshot).mockResolvedValue({
      ...repo,
      branches: [repo.branches[0], repo.branches[2]],
      tags: [],
      stashes: [],
    });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: confirm }));
    await waitFor(() =>
      expect(action).toHaveBeenCalledWith(
        repo.path,
        expected,
        expect.any(String),
        expect.any(Function),
      ),
    );
    await waitFor(() => expect(region.queryByRole("button", { name: label })).toBeNull());
  },
);

it.each(deletions)(
  "offers %s deletion from its details row context menu",
  async (section, name, remove, confirm, expected) => {
    const { repo, action } = await setup();
    fireEvent.click(screen.getByRole("button", { name: section }));
    await screen.findByRole("heading", { name: section, level: 1 });
    const target = screen
      .getAllByRole("button", {
        name: `Show ${name} in the commit graph${name === "main" ? " · Current branch" : ""}`,
      })
      .at(-1)!
      .closest(".detail-row")!;
    fireEvent.contextMenu(target, { clientX: 700, clientY: 200 });
    fireEvent.click(screen.getByRole("menuitem", { name: remove }));
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: confirm }));
    await waitFor(() =>
      expect(action).toHaveBeenCalledWith(
        repo.path,
        expected,
        expect.any(String),
        expect.any(Function),
      ),
    );
  },
);

it.each([{ key: "ContextMenu" }, { key: "F10", shiftKey: true }])(
  "opens a reference context menu with $key and restores focus on Escape",
  async (keys) => {
    const { action } = await setup();
    expand("Tags 1");
    const region = within(screen.getByRole("region", { name: "Tags" }));
    const target = region.getByRole("button", { name: "Show v1.0 in the commit graph" });
    target.focus();
    fireEvent.keyDown(target, keys);
    const item = screen.getByRole("menuitem", { name: "Delete tag v1.0" });
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(item, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(target);
    expect(action).not.toHaveBeenCalled();
  },
);

it("dismisses reference menus and retargets them when another row is right-clicked", async () => {
  const { action } = await setup();
  expand("Tags 1");
  expand("Stashes 1");
  const tag = within(screen.getByRole("region", { name: "Tags" })).getByRole("button", {
    name: "Show v1.0 in the commit graph",
  });
  const stash = within(screen.getByRole("region", { name: "Stashes" })).getByRole("button", {
    name: "Show stash@{0} in the commit graph",
  });
  fireEvent.contextMenu(tag, { clientX: 100, clientY: 200 });
  fireEvent.pointerDown(stash, { button: 2 });
  fireEvent.contextMenu(stash, { clientX: 100, clientY: 300 });
  expect(screen.getAllByRole("menu")).toHaveLength(1);
  expect(screen.getByRole("menuitem", { name: "Drop stash@{0}" })).toBeTruthy();
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.contextMenu(tag, { clientX: 100, clientY: 200 });
  fireEvent.scroll(document);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(action).not.toHaveBeenCalled();
});

it.each([false, true])(
  "protects the current branch and blocks branch menus while busy (busy: %s)",
  async (busy) => {
    const { action } = await setup(repository(), busy);
    if (busy) {
      expand("Branch folder feature");
      expand("Remote origin");
    }
    const region = within(screen.getByRole("region", { name: "Branches" }));
    for (const name of ["main", ...(busy ? ["feature/sidebar", "origin/main"] : [])]) {
      fireEvent.contextMenu(
        region.getByRole("button", {
          name: `Show ${name} in the commit graph${name === "main" ? " · Current branch" : ""}`,
        }),
      );
      expect(screen.queryByRole("menu")).toBeNull();
    }
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(["Tags", "Stashes"])("prevents %s context actions while busy", async (section) => {
  const { action } = await setup(repository(), true);
  expand(`${section} 1`);
  const region = within(screen.getByRole("region", { name: section }));
  fireEvent.contextMenu(region.getByRole("button", { name: /^Show .* in the commit graph$/ }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(action).not.toHaveBeenCalled();
});

const remoteRefs: RemoteRefs = {
  destination: "verified-push-destination",
  url: "https://example.invalid/repo.git",
  refs: [{ name: "main", tip: "b".repeat(40) }],
};

it.each(["sidebar", "details", "history"])(
  "deletes the chosen remote branch from the %s menu after loading and confirmation",
  async (surface) => {
    const { repo, action } = await setup();
    const pending = deferred<RemoteRefs>();
    const load = vi.spyOn(git, "remoteRefs").mockReturnValue(pending.promise);
    if (surface === "history") {
      fireEvent.click(screen.getByRole("button", { name: "Commit graph" }));
      await screen.findByRole("region", { name: "Commit graph" });
      const row = screen.getByRole("button", { name: /^Saved work,/ });
      fireEvent.contextMenu(row);
      fireEvent.change(screen.getByRole("combobox", { name: "Branch for actions" }), {
        target: { value: "remote/origin/main" },
      });
      fireEvent.click(screen.getByRole("menuitem", { name: "Delete origin/main" }));
    } else {
      if (surface === "details") {
        fireEvent.click(screen.getByRole("button", { name: "Branches" }));
        await screen.findByRole("heading", { name: "Branches", level: 1 });
      } else expand("Remote origin");
      const targets = screen.getAllByRole("button", {
        name: "Show origin/main in the commit graph",
      });
      fireEvent.contextMenu(surface === "details" ? targets.at(-1)! : targets[0]);
      fireEvent.click(screen.getByRole("menuitem", { name: "Delete origin/main" }));
    }
    const dialog = within(screen.getByRole("dialog"));
    expect(load).toHaveBeenCalledWith(repo.path, "origin", "branch");
    expect(dialog.getByRole<HTMLSelectElement>("combobox", { name: "Remote" }).value).toBe(
      "origin",
    );
    expect(
      dialog.getByRole<HTMLButtonElement>("button", { name: "Delete remote branch" }).disabled,
    ).toBe(true);
    expect(action).not.toHaveBeenCalled();
    await act(async () => pending.resolve(remoteRefs));
    expect(dialog.getByRole<HTMLSelectElement>("combobox", { name: "Remote branch" }).value).toBe(
      "main",
    );
    expect(dialog.getByText(/bbbbbbbbbbbb/)).toBeTruthy();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Delete remote branch" }));
    await waitFor(() =>
      expect(action).toHaveBeenCalledWith(
        repo.path,
        {
          kind: "deleteRemoteRef",
          refKind: "branch",
          remote: "origin",
          name: "main",
          tip: "b".repeat(40),
          destination: remoteRefs.destination,
        },
        expect.any(String),
        expect.any(Function),
      ),
    );
  },
);

it("matches remote names containing slashes and preserves the branch path", async () => {
  const repo = repository();
  repo.remotes.push({ name: "origin/team", url: "https://example.invalid/team.git" });
  repo.branches.push({ ...repo.branches[2], name: "origin/team/feature/sidebar" });
  const { action } = await setup(repo);
  expand("Remote origin/team");
  expand("Branch folder origin/team/feature");
  const load = vi.spyOn(git, "remoteRefs").mockResolvedValue({
    ...remoteRefs,
    refs: [{ name: "feature/sidebar", tip: "b".repeat(40) }],
  });
  fireEvent.contextMenu(
    screen.getByRole("button", {
      name: "Show origin/team/feature/sidebar in the commit graph",
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete origin/team/feature/sidebar" }));
  const dialog = within(screen.getByRole("dialog"));
  await waitFor(() =>
    expect(dialog.getByRole<HTMLSelectElement>("combobox", { name: "Remote branch" }).value).toBe(
      "feature/sidebar",
    ),
  );
  expect(load).toHaveBeenCalledWith(repo.path, "origin/team", "branch");
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(action).not.toHaveBeenCalled();
});

it.each(["missing", "failed"])(
  "blocks remote branch deletion when loading is %s",
  async (state) => {
    const { action } = await setup();
    expand("Remote origin");
    const load = vi.spyOn(git, "remoteRefs");
    if (state === "failed") load.mockRejectedValue({ key: "authenticationRequired" });
    else load.mockResolvedValue({ ...remoteRefs, refs: [{ name: "other", tip: "c".repeat(40) }] });
    fireEvent.contextMenu(
      screen.getByRole("button", { name: "Show origin/main in the commit graph" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete origin/main" }));
    const dialog = within(screen.getByRole("dialog"));
    await waitFor(() => expect(dialog.queryByRole("status")).toBeNull());
    expect(
      dialog.getByRole<HTMLButtonElement>("button", { name: "Delete remote branch" }).disabled,
    ).toBe(true);
    expect(action).not.toHaveBeenCalled();
    if (state === "failed") expect(dialog.getByRole("alert")).toBeTruthy();
    load.mockResolvedValue(remoteRefs);
    fireEvent.click(dialog.getByRole("button", { name: "Reload list" }));
    await waitFor(() =>
      expect(
        dialog.getByRole<HTMLButtonElement>("button", { name: "Delete remote branch" }).disabled,
      ).toBe(false),
    );
    expect(dialog.getByRole<HTMLSelectElement>("combobox", { name: "Remote branch" }).value).toBe(
      "main",
    );
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(action).not.toHaveBeenCalled();
  },
);

it("preserves a rejected stash deletion and prevents repeat actions while busy", async () => {
  const { action } = await setup();
  expand("Stashes 1");
  const pending = deferred<never>();
  action.mockReturnValue(pending.promise);
  const region = within(screen.getByRole("region", { name: "Stashes" }));
  const target = region.getByRole<HTMLButtonElement>("button", {
    name: "Show stash@{0} in the commit graph",
  });
  fireEvent.contextMenu(target);
  fireEvent.click(screen.getByRole("menuitem", { name: "Drop stash@{0}" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Drop stash" }));
  expect(region.getByRole<HTMLButtonElement>("button", { name: "Stash changes" }).disabled).toBe(
    true,
  );
  expect(target.disabled).toBe(true);
  fireEvent.contextMenu(target);
  expect(screen.queryByRole("menu")).toBeNull();
  await act(async () => pending.reject({ key: "staleStash" }));
  expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toContain(
    "stash list changed",
  );
  expect(target.disabled).toBe(false);
});

it.each(["clean", "unborn", "conflict", "operation", "busy"])(
  "disables stash creation for a %s repository",
  async (state) => {
    const repo = repository();
    if (state === "clean") repo.status.files = [];
    if (state === "unborn") repo.status.head = null;
    if (state === "conflict") repo.status.files[0].conflict = true;
    if (state === "operation") repo.operation = "merge";
    await setup(repo, state === "busy");
    const stashes = within(screen.getByRole("region", { name: "Stashes" }));
    expect(stashes.getByRole<HTMLButtonElement>("button", { name: "Stash changes" }).disabled).toBe(
      true,
    );
    const branches = within(screen.getByRole("region", { name: "Branches" }));
    expect(branches.queryByRole("button", { name: "Delete main" })).toBeNull();
    expect(branches.queryByRole("button", { name: "Delete origin/main" })).toBeNull();
  },
);
