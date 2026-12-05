import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { MessageKey } from "../i18n/messages";
import { git, type Action, type DiscardPlan, type Snapshot } from "../lib/git";
import { deferred, fileChange, snapshot } from "../test/fixtures";
import { useCommitDraft } from "./CommitComposer";
import type { WorkspaceNotice } from "./types";
import { useGitActivity } from "./useGitActivity";
import { useGitOperations } from "./useGitOperations";
import { useRepositoryState } from "./useRepositoryState";
import { useWorkspaceDialogs } from "./useWorkspaceDialogs";

vi.mock("../lib/git", async (original) => ({
  ...(await original<typeof import("../lib/git")>()),
  inAppSigning: true,
  git: {
    chooseFolder: vi.fn(),
    init: vi.fn(),
    clone: vi.fn(),
    action: vi.fn(),
    snapshot: vi.fn(),
    workingState: vi.fn(),
    historyPage: vi.fn(),
    watch: vi.fn().mockResolvedValue(undefined),
    unwatch: vi.fn().mockResolvedValue(undefined),
    fetch: vi.fn(),
    discardPlan: vi.fn(),
    cancelTransfer: vi.fn().mockResolvedValue(undefined),
    answerSigningPrompt: vi.fn().mockResolvedValue(undefined),
  },
}));

beforeEach(() => {
  vi.mocked(git.chooseFolder).mockReset().mockResolvedValue(null);
  vi.mocked(git.init).mockReset().mockResolvedValue(snapshot());
  vi.mocked(git.action).mockReset();
  vi.mocked(git.clone).mockReset();
  vi.mocked(git.answerSigningPrompt).mockReset().mockResolvedValue(undefined);
  vi.mocked(git.cancelTransfer).mockClear();
  vi.mocked(git.fetch).mockReset();
  vi.mocked(git.discardPlan).mockReset();
  vi.mocked(git.snapshot).mockResolvedValue(snapshot());
});

function setup(initial: Snapshot = snapshot()) {
  const acceptRepo = vi.fn();
  const hook = renderHook(
    ({ tab, active }) => {
      const [notice, setNotice] = useState<WorkspaceNotice | null>(null);
      const activity = useGitActivity(false, setNotice);
      const dialogs = useWorkspaceDialogs(() => {});
      const draft = useCommitDraft(false);
      const repository = useRepositoryState({
        tab,
        active,
        restoring: false,
        pauseRefresh: false,
        activity,
        setNotice,
      });
      const operations = useGitOperations({
        repository,
        activity,
        dialogs,
        draft,
        restoring: false,
        acceptRepo,
        forgetWorktree: vi.fn(),
        closeMenu: vi.fn(),
        onConflict: vi.fn(),
        setNotice,
      });
      return { draft, activity, operations, notice, dialogs, repository };
    },
    { initialProps: { tab: { snapshot: initial }, active: false } },
  );
  return { ...hook, acceptRepo };
}

it.each(["open", "init"] as const)(
  "does not start %s after its folder picker returns to a closed workspace",
  async (kind) => {
    const pending = deferred<string | null>();
    vi.mocked(git.chooseFolder).mockReturnValue(pending.promise);
    const { result, unmount, acceptRepo } = setup();
    vi.mocked(git.snapshot).mockClear();
    let opening!: Promise<void>;
    await act(async () => {
      opening = result.current.operations.openRepo(kind);
    });
    expect(git.chooseFolder).toHaveBeenCalledOnce();
    unmount();
    await act(async () => {
      pending.resolve("/new-repository");
      await opening;
    });
    expect(git.init).not.toHaveBeenCalled();
    expect(git.snapshot).not.toHaveBeenCalled();
    expect(acceptRepo).not.toHaveBeenCalled();
  },
);

it.each(["open", "init"] as const)(
  "ignores a completed %s result after its source workspace closes",
  async (kind) => {
    const pending = deferred<Snapshot>();
    vi.mocked(kind === "open" ? git.snapshot : git.init).mockReturnValue(pending.promise);
    const { result, unmount, acceptRepo } = setup();
    let opening!: Promise<void>;
    await act(async () => {
      opening = result.current.operations.openRepo(kind, "/new-repository");
    });
    unmount();
    await act(async () => {
      pending.resolve(snapshot("/new-repository"));
      await opening;
    });
    expect(acceptRepo).not.toHaveBeenCalled();
  },
);

it.each(["success", "failure"])(
  "ignores an old opener %s after the workspace changes repositories and returns",
  async (outcome) => {
    const pending = deferred<Snapshot>();
    vi.mocked(git.snapshot).mockReturnValue(pending.promise);
    const initial = snapshot();
    const { result, acceptRepo } = setup(initial);
    let opening!: Promise<void>;
    await act(async () => {
      opening = result.current.operations.openRepo("open", "/new-repository");
    });
    act(() => result.current.repository.setRepo(snapshot("/another-repository")));
    act(() => result.current.repository.setRepo(initial));
    await act(async () => {
      if (outcome === "success") pending.resolve(snapshot("/new-repository"));
      else pending.reject({ key: "gitOutput", detail: "Obsolete opening error" });
      await opening;
    });
    expect(acceptRepo).not.toHaveBeenCalled();
    expect(result.current.notice).toBeNull();
    expect(result.current.activity.busy).toBe(false);
    expect(result.current.activity.inFlight.current).toBe(false);
  },
);

const commit: Action = {
  kind: "commit",
  summary: "A summary",
  description: "A body",
  sign: false,
  amend: null,
};

it.each(["open", "init"] as const)(
  "retries a current %s after cancellation or failure and completes in a background workspace",
  async (kind) => {
    const initial = snapshot();
    const { result, acceptRepo } = setup(initial);
    await act(() => result.current.operations.openRepo(kind));
    expect(acceptRepo).not.toHaveBeenCalled();
    expect(result.current.activity.busy).toBe(false);
    vi.mocked(git.chooseFolder).mockRejectedValueOnce({
      key: "gitOutput",
      detail: "Current folder error",
    });
    await act(() => result.current.operations.openRepo(kind));
    expect(result.current.notice?.message).toMatchObject({
      values: { detail: "Current folder error" },
    });
    expect(result.current.activity.inFlight.current).toBe(false);
    const pending = deferred<string | null>();
    const opened = snapshot("/new-repository");
    vi.mocked(git.chooseFolder).mockReturnValue(pending.promise);
    vi.mocked(kind === "open" ? git.snapshot : git.init).mockResolvedValue(opened);
    let opening!: Promise<void>;
    await act(async () => {
      opening = result.current.operations.openRepo(kind);
    });
    expect(result.current.notice).toBeNull();
    // A normal refresh of the same repository does not cancel the request.
    act(() => result.current.repository.setRepo({ ...initial }));
    await act(async () => {
      pending.resolve(opened.path);
      await opening;
    });
    expect(acceptRepo).toHaveBeenCalledExactlyOnceWith(opened, undefined, initial.path);
    expect(result.current.activity.busy).toBe(false);
    expect(result.current.activity.inFlight.current).toBe(false);
  },
);

it.each<Action>([
  { kind: "stage", id: "x" },
  { kind: "unstage", id: "x" },
  { kind: "stageFiles", ids: ["x"] },
  { kind: "unstageFiles", ids: ["x"] },
  { kind: "stageAll" },
  { kind: "unstageAll" },
  { kind: "hunk", id: "x", staged: false, index: 0, token: "token", page: 0 },
])("refreshes the index after $kind while reusing loaded history", async (action) => {
  const initial = snapshot();
  const update = {
    status: { ...initial.status, files: [fileChange("notes", "M", ".")] },
    operation: null,
    pushLease: null,
  };
  vi.mocked(git.snapshot).mockClear();
  vi.mocked(git.workingState).mockResolvedValue(update);
  vi.mocked(git.action).mockResolvedValue("fileStaged");
  const { result } = setup(initial);
  await act(() => result.current.operations.action(action));
  expect(git.snapshot).not.toHaveBeenCalled();
  expect(result.current.repository.repo.status).toEqual(update.status);
  expect(result.current.repository.repo.commits).toBe(initial.commits);
});

it("reloads history after staging if HEAD moved externally", async () => {
  const initial = snapshot(),
    moved = snapshot();
  moved.status.head = "b".repeat(40);
  vi.mocked(git.workingState).mockResolvedValue(moved);
  vi.mocked(git.snapshot).mockClear().mockResolvedValue(moved);
  vi.mocked(git.action).mockResolvedValue("fileStaged");
  const { result } = setup(initial);
  await act(() => result.current.operations.action({ kind: "stageAll" }));
  expect(git.snapshot).toHaveBeenCalledOnce();
  expect(result.current.repository.repo).toBe(moved);
});

it.each(["remaining", "empty", "changed selection"] as const)(
  "reconciles the changes selection after updating branch visibility (%s)",
  async (state) => {
    const initial = snapshot();
    initial.status.files = [fileChange("a"), fileChange("b"), fileChange("c")];
    const next = {
      ...initial,
      status: { ...initial.status, files: state === "empty" ? [] : initial.status.files.slice(1) },
    };
    const refresh = deferred<Snapshot>();
    vi.mocked(git.snapshot).mockReturnValueOnce(refresh.promise);
    const { result } = setup(initial);
    act(() => {
      result.current.draft.setSummary("Keep this summary");
      result.current.draft.setDescription("Keep this body");
      result.current.repository.setSelection({
        kind: "file",
        id: "a",
        staged: false,
        ids: new Set(["a", "b"]),
        anchor: "a",
      });
    });
    let updating: Promise<unknown>;
    act(() => {
      updating = result.current.repository.updateBranchVisibility(["refs/heads/topic"]);
    });
    if (state === "changed selection")
      act(() =>
        result.current.repository.setSelection({
          kind: "file",
          id: "c",
          staged: false,
          ids: new Set(["b", "c"]),
          anchor: "c",
        }),
      );
    await act(async () => {
      refresh.resolve(next);
      await updating;
    });
    expect(result.current.repository.repo).toBe(next);
    expect(result.current.repository.workspaceSelection).toEqual(
      state === "empty"
        ? null
        : {
            kind: "file",
            id: state === "changed selection" ? "c" : "b",
            staged: false,
            ids: new Set(state === "changed selection" ? ["b", "c"] : ["b"]),
            anchor: state === "changed selection" ? "c" : "b",
          },
    );
    expect(result.current.repository.view).toBe("changes");
    expect(result.current.draft.summary).toBe("Keep this summary");
    expect(result.current.draft.description).toBe("Keep this body");
    expect(git.action).not.toHaveBeenCalled();
  },
);

it("appends an older page without refreshing metadata or replacing loaded commits", async () => {
  const initial = snapshot();
  const head = {
    id: initial.status.head!,
    shortId: "aaaa",
    parents: [],
    author: "A",
    email: "a@b",
    subject: "New",
    date: "",
  };
  const older = { ...head, id: "b".repeat(40), subject: "Old" };
  initial.commits = [head];
  initial.historyCursor = { roots: [head.id], next: older.id };
  initial.hasOlderCommits = true;
  vi.mocked(git.snapshot).mockClear();
  vi.mocked(git.historyPage).mockResolvedValue({ commits: [older], nextCommit: null });
  const { result } = setup(initial);
  await act(async () => {
    await result.current.repository.extendHistory(161);
  });
  expect(git.historyPage).toHaveBeenCalledWith(initial.path, {
    roots: [head.id],
    offset: 1,
    limit: 160,
  });
  expect(git.snapshot).not.toHaveBeenCalled();
  expect(result.current.repository.repo.commits).toEqual([head, older]);
  expect(result.current.repository.repo.commits[0]).toBe(head);
  expect(result.current.repository.repo.branches).toBe(initial.branches);
  expect(result.current.repository.repo.hasOlderCommits).toBe(false);
});

it("reloads the requested depth when the next history page starts at a different commit", async () => {
  const initial = snapshot();
  initial.hasOlderCommits = true;
  initial.historyCursor = { roots: [initial.status.head!], next: "expected" };
  const shifted = {
    id: "different",
    shortId: "diff",
    parents: [],
    subject: "Older history",
    author: "A",
    email: "",
    date: "",
  };
  vi.mocked(git.historyPage)
    .mockReset()
    .mockResolvedValue({ commits: [shifted], nextCommit: null });
  const fresh = { ...snapshot(), commits: [shifted] };
  vi.mocked(git.snapshot).mockClear().mockResolvedValue(fresh);
  const { result } = setup(initial);
  await act(async () => {
    expect(await result.current.repository.extendHistory(320)).toBe(fresh);
  });
  expect(git.snapshot).toHaveBeenCalledExactlyOnceWith(initial.path, 320, []);
  expect(result.current.repository.repo).toBe(fresh);
});

it("refreshes the reopened tab when an earlier working-state read finishes after staging", async () => {
  const initial = snapshot();
  const reopened = {
    ...initial,
    name: "reopened",
    tags: [{ name: "new-tag", tip: initial.status.head!, objectId: initial.status.head! }],
  };
  const oldRead = deferred<Snapshot>();
  vi.mocked(git.workingState)
    .mockReset()
    .mockReturnValueOnce(oldRead.promise)
    .mockResolvedValueOnce({
      ...reopened,
      status: { ...reopened.status, files: [fileChange("staged", "M", ".")] },
    });
  vi.mocked(git.action).mockResolvedValue("fileStaged");
  const { result, rerender } = setup(initial);
  let staging!: Promise<void>;
  await act(async () => {
    staging = result.current.operations.action({ kind: "stageAll" });
  });
  expect(git.workingState).toHaveBeenCalledOnce();
  rerender({ tab: { snapshot: reopened }, active: false });
  await act(async () => {
    oldRead.resolve(initial);
    await staging;
  });
  expect(result.current.repository.repo.tags).toBe(reopened.tags);
  expect(result.current.repository.repo.status.files[0].id).toBe("staged");
  expect(git.workingState).toHaveBeenCalledTimes(2);
  expect(git.action).toHaveBeenCalledOnce();
});

it.each(["leave", "return", "switch tabs", "close", "reopen"])(
  "stops a commit jump after %s while its page is loading",
  async (change) => {
    const initial = {
      ...snapshot(),
      hasOlderCommits: true,
      historyCursor: { roots: ["head"], next: "older" },
    };
    const page = deferred<Awaited<ReturnType<typeof git.historyPage>>>();
    vi.mocked(git.historyPage).mockReset().mockReturnValueOnce(page.promise);
    const { result, rerender, unmount } = setup(initial);
    const tab = { snapshot: initial };
    if (change === "switch tabs") rerender({ tab, active: true });
    let jump!: Promise<Snapshot | null>;
    act(() => {
      result.current.repository.setView("history");
      jump = result.current.repository.extendHistory(2000, initial, "target");
    });
    if (change === "leave" || change === "return")
      act(() => result.current.repository.setView("changes"));
    if (change === "return") act(() => result.current.repository.setView("history"));
    if (change === "switch tabs") rerender({ tab, active: false });
    if (change === "close") unmount();
    if (change === "reopen") rerender({ tab: { snapshot: snapshot() }, active: false });
    await act(async () => {
      page.resolve({ commits: [], nextCommit: null });
      expect(await jump).toBeNull();
    });
    expect(git.historyPage).toHaveBeenCalledOnce();
  },
);

it("captures the discard token before confirmation and keeps it after a refresh", async () => {
  const initial = snapshot();
  const file = fileChange("notes");
  initial.status.files = [file];
  const pending = deferred<DiscardPlan>();
  vi.mocked(git.discardPlan).mockReturnValue(pending.promise);
  vi.mocked(git.action).mockRejectedValue({ key: "staleDiscard" });
  const { result } = setup(initial);
  let preparation!: Promise<void>;
  act(() => {
    preparation = result.current.operations.confirmDiscard(file);
  });
  expect(result.current.activity.busy).toBe(true);
  expect(result.current.dialogs.modal).toBeNull();
  expect(git.action).not.toHaveBeenCalled();
  await act(async () => {
    pending.resolve({ id: file.id, token: "reviewed-state" });
    await preparation;
  });
  expect(git.discardPlan).toHaveBeenCalledWith(initial.path, file.id);
  expect(result.current.dialogs.modal).toBe("confirm");
  expect(result.current.activity.busy).toBe(false);
  act(() => result.current.repository.setRepo({ ...initial }));
  const confirmed = result.current.dialogs.confirm!.action;
  expect(confirmed).toEqual({ kind: "discard", id: file.id, token: "reviewed-state" });
  await act(() => result.current.operations.action(confirmed, true));
  expect(git.action).toHaveBeenCalledWith(
    initial.path,
    confirmed,
    expect.any(String),
    expect.any(Function),
  );
  expect(git.discardPlan).toHaveBeenCalledTimes(1);
  expect(result.current.dialogs.modalError?.key).toBe("staleDiscard");
  expect(result.current.dialogs.modal).toBe("confirm");
});

it("does not offer discard when its state cannot be captured", async () => {
  vi.mocked(git.discardPlan).mockRejectedValue({ key: "changeMissing" });
  const { result } = setup();
  await act(() => result.current.operations.confirmDiscard(fileChange("notes")));
  expect(result.current.dialogs.modal).toBeNull();
  expect(result.current.notice?.message.key).toBe("changeMissing");
  expect(result.current.activity.busy).toBe(false);
  expect(git.action).not.toHaveBeenCalled();
});

it("keeps a draft during a delayed commit and clears it only after success", async () => {
  const pending = deferred<MessageKey>();
  vi.mocked(git.action).mockReturnValue(pending.promise);
  const { result } = setup();
  act(() => {
    result.current.draft.setSummary(commit.summary);
    result.current.draft.setDescription(commit.description);
  });
  let operation!: Promise<void>;
  act(() => {
    operation = result.current.operations.action(commit);
  });
  expect(result.current.activity.busy).toBe(true);
  expect(result.current.draft.summary).toBe(commit.summary);
  await act(async () => {
    pending.resolve("commitCreated");
    await operation;
  });
  expect(result.current.draft.summary).toBe("");
  expect(result.current.draft.description).toBe("");
  expect(result.current.activity.busy).toBe(false);
});

it("preserves the draft when a hook or signing operation rejects the commit", async () => {
  vi.mocked(git.action).mockRejectedValue({ key: "gitOutput", detail: "Hook rejected commit" });
  const { result } = setup();
  act(() => {
    result.current.draft.setSummary(commit.summary);
    result.current.draft.setDescription(commit.description);
  });
  await act(() => result.current.operations.action(commit));
  expect(result.current.draft.summary).toBe(commit.summary);
  expect(result.current.draft.description).toBe(commit.description);
  expect(result.current.notice?.error).toBe(true);
  expect(result.current.activity.busy).toBe(false);
});

it("does not open a passphrase dialog when GPG signs without one", async () => {
  vi.mocked(git.action).mockResolvedValueOnce("commitCreated");
  const { result } = setup();
  await act(() => result.current.operations.action({ ...commit, sign: true }));
  expect(result.current.operations.signing.prompt).toBeNull();
  expect(git.answerSigningPrompt).not.toHaveBeenCalled();
  expect(git.action).toHaveBeenCalledOnce();
});

it("keeps the dialog open for a bad-passphrase retry within the same commit", async () => {
  const native = deferred<MessageKey>();
  vi.mocked(git.action).mockReturnValueOnce(native.promise);
  const { result } = setup();
  act(() => {
    result.current.draft.setSummary(commit.summary);
    result.current.draft.setSign(true);
  });
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.operations.action({ ...commit, sign: true });
  });
  expect(result.current.operations.signing.prompt).toBeNull();
  const [, , id, , onPrompt] = vi.mocked(git.action).mock.calls[0];
  act(() => onPrompt!({ promptId: 1, retry: false }));
  expect(result.current.operations.signing.prompt?.busy).toBe(false);
  await act(() => result.current.operations.signing.answer("wrong passphrase"));
  expect(result.current.operations.signing.prompt?.busy).toBe(true);
  expect(git.answerSigningPrompt).toHaveBeenCalledWith({
    id,
    promptId: 1,
    passphrase: "wrong passphrase",
  });
  act(() => onPrompt!({ promptId: 2, retry: true }));
  expect(result.current.operations.signing.prompt?.error?.key).toBe("incorrectSigningPassphrase");
  expect(result.current.operations.signing.prompt?.busy).toBe(false);
  expect(result.current.draft.summary).toBe(commit.summary);
  await act(() => result.current.operations.signing.answer("correct passphrase"));
  expect(git.answerSigningPrompt).toHaveBeenLastCalledWith({
    id,
    promptId: 2,
    passphrase: "correct passphrase",
  });
  await act(async () => {
    native.resolve("commitCreated");
    await pending;
  });
  expect(result.current.operations.signing.prompt).toBeNull();
  expect(result.current.draft.summary).toBe("");
  expect(result.current.activity.busy).toBe(false);
  expect(git.action).toHaveBeenCalledOnce();
  act(() => onPrompt!({ promptId: 3, retry: true }));
  expect(result.current.operations.signing.prompt).toBeNull();
});

it("cancels a waiting signing operation without losing the draft", async () => {
  const native = deferred<MessageKey>();
  vi.mocked(git.action).mockReturnValueOnce(native.promise);
  const { result } = setup();
  act(() => result.current.draft.setSummary(commit.summary));
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.operations.action({ ...commit, sign: true });
  });
  const [, , id, , onPrompt] = vi.mocked(git.action).mock.calls[0];
  act(() => onPrompt!({ promptId: 1, retry: false }));
  await act(() => result.current.operations.signing.answer(null));
  expect(git.cancelTransfer).toHaveBeenCalledWith(id);
  await act(async () => {
    native.reject({ key: "operationInterrupted" });
    await pending;
  });
  expect(result.current.draft.summary).toBe(commit.summary);
  expect(result.current.activity.busy).toBe(false);
  expect(result.current.operations.signing.prompt).toBeNull();
  expect(git.action).toHaveBeenCalledOnce();
});

it("cancels signing on unmount and ignores late prompts", async () => {
  const native = deferred<MessageKey>();
  vi.mocked(git.action).mockReturnValueOnce(native.promise);
  const { result, unmount } = setup();
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.operations.action({ ...commit, sign: true });
  });
  const [, , id, , onPrompt] = vi.mocked(git.action).mock.calls[0];
  unmount();
  expect(git.cancelTransfer).toHaveBeenCalledWith(id);
  onPrompt!({ promptId: 1, retry: false });
  native.reject({ key: "operationInterrupted" });
  await pending;
  expect(git.answerSigningPrompt).not.toHaveBeenCalled();
});

it("shows reply errors in the open dialog and preserves the draft after a fatal signing error", async () => {
  const native = deferred<MessageKey>();
  vi.mocked(git.action).mockReturnValueOnce(native.promise);
  vi.mocked(git.answerSigningPrompt).mockRejectedValueOnce({ key: "invalidSigningPassphrase" });
  const { result } = setup();
  act(() => result.current.draft.setSummary(commit.summary));
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.operations.action({ ...commit, sign: true });
  });
  const [, , , , onPrompt] = vi.mocked(git.action).mock.calls[0];
  act(() => onPrompt!({ promptId: 1, retry: false }));
  await act(() => result.current.operations.signing.answer("too long"));
  expect(result.current.operations.signing.prompt?.error?.key).toBe("invalidSigningPassphrase");
  expect(result.current.operations.signing.prompt?.busy).toBe(false);
  await act(async () => {
    native.reject({ key: "gpgSigningFailed" });
    await pending;
  });
  expect(result.current.operations.signing.prompt).toBeNull();
  expect(result.current.draft.summary).toBe(commit.summary);
  expect(result.current.notice?.message.key).toBe("gpgSigningFailed");
});

it.each(["ssh", "x509"])("keeps the configured %s signer", async (signingFormat) => {
  const initial = snapshot();
  initial.settings.signingFormat = signingFormat;
  vi.mocked(git.action).mockResolvedValueOnce("commitCreated");
  const { result } = setup(initial);
  await act(() => result.current.operations.action({ ...commit, sign: true }));
  expect(result.current.operations.signing.prompt).toBeNull();
  expect(vi.mocked(git.action).mock.calls[0]).toHaveLength(4);
});

it("cancels a long commit, preserves its draft, and refreshes without retrying", async () => {
  const pending = deferred<MessageKey>();
  vi.mocked(git.action).mockImplementation((_path, _action, _id, progress) => {
    progress?.(0);
    return pending.promise;
  });
  const { result } = setup();
  act(() => result.current.draft.setSummary("Keep this draft"));
  let operation!: Promise<void>;
  act(() => {
    operation = result.current.operations.action(commit);
  });
  expect(result.current.activity.transfer?.ready).toBe(true);
  act(() => result.current.activity.cancelTransfer());
  expect(git.cancelTransfer).toHaveBeenCalledWith(result.current.activity.transfer?.id);
  await act(async () => {
    pending.reject({ key: "operationInterrupted" });
    await operation;
  });
  expect(result.current.draft.summary).toBe("Keep this draft");
  expect(result.current.activity.busy).toBe(false);
  expect(result.current.notice?.message.key).toBe("operationInterrupted");
  expect(git.snapshot).toHaveBeenCalled();
  expect(git.action).toHaveBeenCalledTimes(1);
});

it("follows rewritten history instead of selecting an old commit retained by another ref", async () => {
  const initial = snapshot();
  const old = {
    id: initial.status.head!,
    shortId: "aaaaaaa",
    parents: [],
    subject: "Original",
    author: "Original",
    email: "old@example.invalid",
    date: "2026-11-15T12:00:00Z",
  };
  initial.commits = [old];
  const updated = snapshot();
  const rewritten = { ...old, id: "b".repeat(40), shortId: "bbbbbbb", author: "Updated" };
  updated.status.head = rewritten.id;
  updated.commits = [rewritten, old];
  vi.mocked(git.action).mockResolvedValue("commitAuthorChanged");
  vi.mocked(git.snapshot).mockResolvedValue(updated);
  const { result } = setup(initial);
  act(() => {
    result.current.repository.setView("history");
    result.current.repository.setSelection({ kind: "commit", id: old.id });
    result.current.dialogs.showModal("changeAuthor");
    result.current.draft.setSummary("Keep my pending commit");
  });
  await act(() =>
    result.current.operations.action(
      {
        kind: "changeAuthor",
        branch: "main",
        head: old.id,
        id: old.id,
        name: "Updated",
        email: old.email,
      },
      true,
    ),
  );
  expect(result.current.repository.workspaceSelection).toEqual({
    kind: "commit",
    id: rewritten.id,
  });
  expect(result.current.dialogs.modal).toBeNull();
  expect(result.current.draft.summary).toBe("Keep my pending commit");
  expect(result.current.notice?.message.key).toBe("commitAuthorChanged");
});

it.each<Action>([
  { kind: "fetch" },
  { kind: "fetchPrune" },
  { kind: "pull" },
  { kind: "pullRebase", target: { branch: "main", head: "a".repeat(40) } },
  { kind: "push" },
  { kind: "publish", remote: "upstream" },
])(
  "opens credentials after an authentication failure during $kind without retrying",
  async (next) => {
    const initial = snapshot();
    initial.remotes = [
      { name: "origin", url: "https://github.com/example/repo.git" },
      { name: "upstream", url: "https://github.com/upstream/repo.git" },
    ];
    vi.mocked(git.action).mockRejectedValue({ key: "authenticationRequired" });
    vi.mocked(git.fetch).mockRejectedValue({ key: "authenticationRequired" });
    vi.mocked(git.snapshot).mockResolvedValue(initial);
    const { result } = setup(initial);
    if (next.kind === "publish")
      act(() => result.current.dialogs.showModal("publish", { remote: "upstream" }));
    await act(() => result.current.operations.action(next, next.kind === "publish"));
    expect(result.current.dialogs.modal).toBe("credentials");
    expect(result.current.dialogs.values).toEqual({
      authenticationRequired: true,
      ...(next.kind === "publish" ? { remote: "upstream" } : {}),
    });
    expect(result.current.dialogs.modalError).toBeNull();
    expect(result.current.activity.busy).toBe(false);
    expect(vi.mocked(git.action).mock.calls.length + vi.mocked(git.fetch).mock.calls.length).toBe(
      1,
    );
  },
);

it("keeps other remote errors in the original dialog", async () => {
  const initial = snapshot();
  initial.remotes = [{ name: "origin", url: "https://github.com/example/repo.git" }];
  vi.mocked(git.action).mockRejectedValue({ key: "gitOutput", detail: "non-fast-forward" });
  const { result } = setup(initial);
  act(() => result.current.dialogs.showModal("publish", { remote: "origin" }));
  await act(() => result.current.operations.action({ kind: "publish", remote: "origin" }, true));
  expect(result.current.dialogs.modal).toBe("publish");
  expect(result.current.dialogs.modalError?.values?.detail).toBe("non-fast-forward");
});

it("keeps a consumed signing prompt disabled if cancelling verification fails", async () => {
  const native = deferred<MessageKey>();
  vi.mocked(git.action).mockReturnValueOnce(native.promise);
  const { result } = setup();
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.operations.action({ ...commit, sign: true });
  });
  const [, , , , onPrompt] = vi.mocked(git.action).mock.calls[0];
  act(() => onPrompt!({ promptId: 1, retry: false }));
  await act(() => result.current.operations.signing.answer("passphrase"));
  vi.mocked(git.cancelTransfer).mockRejectedValueOnce(new Error("cancel unavailable"));
  await act(() => result.current.operations.signing.answer(null));
  expect(result.current.operations.signing.prompt?.busy).toBe(true);
  await act(() => result.current.operations.signing.answer("duplicate"));
  expect(git.answerSigningPrompt).toHaveBeenCalledOnce();
  await act(async () => {
    native.resolve("commitCreated");
    await pending;
  });
});

it.each([true, false])(
  "cancels a clone when its opener unmounts (already registered: %s)",
  async (ready) => {
    const native = deferred<Snapshot>();
    vi.mocked(git.clone).mockReturnValueOnce(native.promise);
    const { result, unmount, acceptRepo } = setup();
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.operations.cloneRepository({
        url: "https://example.invalid/repo",
        parent: "/parent",
        name: "clone",
      });
    });
    const [, , , id, progress] = vi.mocked(git.clone).mock.calls[0];
    if (ready) act(() => progress!(0));
    unmount();
    if (!ready) act(() => progress!(0));
    expect(git.cancelTransfer).toHaveBeenCalledWith(id);
    await act(async () => {
      native.resolve(snapshot("/clone"));
      await pending;
    });
    expect(acceptRepo).not.toHaveBeenCalled();
  },
);

it("opens a created worktree using its returned path and saved branch visibility", async () => {
  const updated = snapshot();
  const path = "C:\\parent\\created";
  updated.worktrees = [
    {
      path,
      head: updated.status.head,
      branch: "topic",
      main: false,
      current: false,
      bare: false,
      locked: null,
      prunable: null,
    },
  ];
  localStorage.setItem(`diffinch.branches:${path}`, JSON.stringify(["refs/heads/hidden"]));
  vi.mocked(git.action).mockResolvedValueOnce("worktreeCreated");
  vi.mocked(git.snapshot).mockResolvedValueOnce(updated).mockResolvedValueOnce(snapshot(path));
  const { result, acceptRepo } = setup();
  await act(() =>
    result.current.operations.action({
      kind: "createWorktree",
      parent: "C:/alias",
      name: "created",
      mode: "newBranch",
      branch: "topic",
      start: "HEAD",
    }),
  );
  expect(git.snapshot).toHaveBeenLastCalledWith(path, undefined, ["refs/heads/hidden"]);
  expect(acceptRepo).toHaveBeenCalledWith(snapshot(path), "worktreeCreated", "/repository");
});

it("keeps newly revealed branches when an older history closure falls back after a cursor mismatch", async () => {
  localStorage.setItem("diffinch.branches:/repository", JSON.stringify(["refs/heads/topic"]));
  const { result } = setup();
  const previousExtend = result.current.repository.extendHistory;
  const revealed = snapshot();
  revealed.historyCursor = { roots: ["a".repeat(40)], next: "b".repeat(40) };
  revealed.hasOlderCommits = true;
  vi.mocked(git.snapshot).mockResolvedValueOnce(revealed);
  let visible!: { snapshot: Snapshot; hidden: string[] } | null;
  await act(async () => {
    visible = await result.current.repository.updateBranchVisibility([]);
  });
  expect(result.current.repository.diffRevision).toBe(1);
  vi.mocked(git.historyPage).mockResolvedValueOnce({ commits: [], nextCommit: null });
  vi.mocked(git.snapshot).mockResolvedValueOnce(snapshot());
  await act(() => previousExtend(320, visible!.snapshot, undefined, visible!.hidden));
  expect(git.snapshot).toHaveBeenLastCalledWith("/repository", 320, []);
  expect(result.current.repository.diffRevision).toBe(2);
});
