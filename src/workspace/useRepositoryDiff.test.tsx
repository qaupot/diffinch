import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { git, type Diff, type SearchCommit } from "../lib/git";
import { deferred, fileChange, snapshot } from "../test/fixtures";
import { selectFile } from "./selection";
import { useRepositoryDiff } from "./useRepositoryDiff";

it.each([
  ["file", "active"],
  ["file", "visible"],
  ["file", "view"],
  ["image", "active"],
  ["image", "visible"],
  ["image", "view"],
] as const)(
  "keeps a resumed %s preview pending after %s changes even when its bytes are unchanged",
  async (kind, change) => {
    const repo = snapshot();
    repo.status.files = [fileChange("a")];
    const reviewed: Diff = {
      text: "reviewed",
      truncated: false,
      hunkToken: kind === "file" ? "token" : null,
      ...(kind === "image"
        ? {
            images: [
              {
                path: "image.png",
                originalPath: null,
                before: null,
                after: { dataUrl: null, size: 5, error: "lfsImageMissing" as const },
              },
            ],
          }
        : {}),
    };
    const resumed = deferred<Diff>();
    const read = vi
      .spyOn(git, "jsonDiff")
      .mockResolvedValueOnce(reviewed)
      .mockReturnValue(resumed.promise);
    const observations: boolean[] = [];
    const { result, rerender } = renderHook(
      ({ active, visible, view }) => {
        const value = useRepositoryDiff(
          {
            repo,
            view,
            workspaceSelection:
              kind === "file" ? selectFile("a", false) : { kind: "commit", id: "a" },
            diffRevision: 0,
          },
          active,
          visible,
          null,
        );
        observations.push(value.currentDiff === null);
        return value;
      },
      { initialProps: { active: true, visible: true, view: "history" as "history" | "changes" } },
    );
    await act(async () => {});
    expect(result.current.currentDiff?.diff).toBe(reviewed);
    if (change !== "view")
      rerender({ active: change !== "active", visible: change !== "visible", view: "history" });
    observations.length = 0;
    rerender({ active: true, visible: true, view: change === "view" ? "changes" : "history" });
    expect(read).toHaveBeenCalledTimes(2);
    expect(observations.every(Boolean)).toBe(true);
    expect(result.current.currentDiff).toBeNull();
    expect(result.current.previewDiff).toBe(reviewed);
    await act(async () => resumed.resolve({ ...reviewed }));
    expect(result.current.currentDiff?.diff).toEqual(reviewed);
    if (kind === "file") expect(result.current.currentDiff?.diff).toBe(reviewed);
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it("reuses a successful text commit across visibility, activity, view, and revision changes", async () => {
  const repo = snapshot();
  const reviewed: Diff = { text: "immutable", truncated: true, hunkToken: null };
  const read = vi.spyOn(git, "jsonDiff").mockResolvedValue(reviewed);
  const { result, rerender } = renderHook(
    ({ active, visible, revision, view }) =>
      useRepositoryDiff(
        { repo, view, workspaceSelection: { kind: "commit", id: "a" }, diffRevision: revision },
        active,
        visible,
        null,
      ),
    {
      initialProps: {
        active: true,
        visible: true,
        revision: 0,
        view: "history" as "history" | "changes",
      },
    },
  );
  await act(async () => {});
  rerender({ active: false, visible: false, revision: 0, view: "history" });
  rerender({ active: true, visible: true, revision: 1, view: "changes" });
  expect(result.current.currentDiff?.diff).toBe(reviewed);
  expect(read).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "refreshes a cached commit after reloading history and retains it across working updates (changed: %s)",
  async (changed) => {
    const repo = snapshot();
    const reviewed: Diff = { text: "reviewed", truncated: false, hunkToken: null };
    const updated = { ...reviewed, text: changed ? "replacement" : reviewed.text };
    const refresh = deferred<Diff>();
    const read = vi
      .spyOn(git, "jsonDiff")
      .mockResolvedValueOnce(reviewed)
      .mockReturnValueOnce(refresh.promise);
    const observations: boolean[] = [];
    const { result, rerender } = renderHook(
      ({ repo, revision }) => {
        const value = useRepositoryDiff(
          {
            repo,
            view: "history",
            workspaceSelection: { kind: "commit", id: repo.status.head! },
            diffRevision: revision,
          },
          true,
          true,
          null,
        );
        observations.push(value.currentDiff === null);
        return value;
      },
      { initialProps: { repo, revision: 0 } },
    );
    await act(async () => {});
    const working = { ...repo, status: { ...repo.status, files: [fileChange("notes")] } };
    rerender({ repo: working, revision: 1 });
    expect(result.current.currentDiff?.diff).toBe(reviewed);
    expect(read).toHaveBeenCalledOnce();

    const full = { ...working, commits: [...repo.commits] };
    observations.length = 0;
    rerender({ repo: full, revision: 2 });
    expect(read).toHaveBeenCalledTimes(2);
    expect(observations.every(Boolean)).toBe(true);
    expect(result.current.currentDiff).toBeNull();
    expect(result.current.previewDiff).toBe(reviewed);
    await act(async () => refresh.resolve(updated));
    expect(result.current.currentDiff?.diff).toEqual(updated);
    rerender({ repo: { ...full, status: { ...repo.status } }, revision: 3 });
    expect(result.current.currentDiff?.diff).toEqual(updated);
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it.each(["resolve", "reject"] as const)(
  "ignores a superseded history refresh that later %ss and keeps failed refreshes retryable",
  async (completion) => {
    const repo = snapshot();
    const reviewed: Diff = { text: "reviewed", truncated: false, hunkToken: null };
    const obsolete = deferred<Diff>();
    const latest = deferred<Diff>();
    const read = vi
      .spyOn(git, "jsonDiff")
      .mockResolvedValueOnce(reviewed)
      .mockReturnValueOnce(obsolete.promise)
      .mockReturnValueOnce(latest.promise);
    const { result, rerender } = renderHook(
      ({ repo }) =>
        useRepositoryDiff(
          {
            repo,
            view: "history",
            workspaceSelection: { kind: "commit", id: repo.status.head! },
            diffRevision: 0,
          },
          true,
          true,
          null,
        ),
      { initialProps: { repo } },
    );
    await act(async () => {});
    rerender({ repo: { ...repo, commits: [...repo.commits] } });
    expect(read).toHaveBeenCalledTimes(2);
    rerender({ repo: { ...repo, commits: [...repo.commits] } });
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[1][3]?.aborted).toBe(true);
    expect(read.mock.calls[2][3]?.aborted).toBe(false);
    await act(async () => {
      if (completion === "resolve") obsolete.resolve({ ...reviewed, text: "obsolete" });
      else obsolete.reject({ key: "gitOutput", detail: "obsolete failure" });
    });
    expect(result.current.currentDiff).toBeNull();
    expect(result.current.previewDiff).toBe(reviewed);
    await act(async () => latest.reject({ key: "gitOutput", detail: "latest failure" }));
    expect(result.current.currentDiff?.error?.values?.detail).toBe("latest failure");
    expect(result.current.previewDiff).toBe(reviewed);
    read.mockResolvedValueOnce({ ...reviewed, text: "retried" });
    await act(async () => result.current.retryDiff());
    expect(result.current.currentDiff?.error).toBeNull();
    expect(result.current.currentDiff?.diff?.text).toBe("retried");
    expect(read).toHaveBeenCalledTimes(4);
  },
);

it.each([false, true])(
  "refreshes a selected search result's patch after a new result arrives (metadata changed: %s)",
  async (changed) => {
    const repo = snapshot();
    const commit: SearchCommit = {
      id: repo.status.head!,
      shortId: "aaaaaaa",
      parents: [],
      subject: "Reviewed",
      description: "Original description",
      author: "Test",
      email: "test@example.invalid",
      date: "2026-11-15T12:00:00Z",
      references: "main",
    };
    const reviewed: Diff = { text: "reviewed", truncated: false, hunkToken: null };
    const refresh = deferred<Diff>();
    const read = vi
      .spyOn(git, "jsonDiff")
      .mockResolvedValueOnce(reviewed)
      .mockReturnValueOnce(refresh.promise);
    const { result, rerender } = renderHook(
      ({ found }) =>
        useRepositoryDiff(
          { repo, view: "find", workspaceSelection: null, diffRevision: 0 },
          true,
          true,
          found,
        ),
      { initialProps: { found: commit } },
    );
    await act(async () => {});
    rerender({ found: commit });
    expect(read).toHaveBeenCalledOnce();
    rerender({
      found: { ...commit, description: changed ? "Current description" : commit.description },
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.current.currentDiff).toBeNull();
    expect(result.current.previewDiff).toBe(reviewed);
    await act(async () => refresh.resolve({ ...reviewed, text: "current" }));
    expect(result.current.currentDiff?.diff?.text).toBe("current");
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it.each(["file", "commit"] as const)(
  "retains a reviewed %s patch after failed expansion and clears the error on resumed or explicit retries",
  async (kind) => {
    const repo = snapshot();
    repo.status.files = [fileChange("a")];
    const reviewed: Diff = {
      text: "reviewed",
      truncated: true,
      hunkToken: kind === "file" ? "token" : null,
    };
    const more = deferred<Diff>();
    const read = vi
      .spyOn(git, "jsonDiff")
      .mockResolvedValueOnce(reviewed)
      .mockReturnValueOnce(more.promise);
    const { result, rerender } = renderHook(
      ({ active, revision }) =>
        useRepositoryDiff(
          {
            repo,
            view: "history",
            workspaceSelection: kind === "file" ? selectFile("a", false) : { kind, id: "a" },
            diffRevision: revision,
          },
          active,
          true,
          null,
        ),
      { initialProps: { active: true, revision: 0 } },
    );
    await act(async () => {});
    act(() => result.current.setDiffPage({ selection: result.current.selectionKey, page: 1 }));
    expect(result.current.currentDiff).toBeNull();
    expect(result.current.previewDiff).toEqual(reviewed);
    await act(async () => more.reject({ key: "operationInterrupted" }));
    expect(result.current.previewDiff).toEqual(reviewed);
    expect(result.current.currentDiff?.error?.key).toBe("operationInterrupted");
    // An error with retained text must not become a completed immutable cache
    // entry, including when the next successful response has identical bytes.
    const resumed = deferred<Diff>();
    read.mockReturnValueOnce(resumed.promise);
    rerender({ active: false, revision: 0 });
    rerender({ active: true, revision: 0 });
    expect(result.current.currentDiff).toBeNull();
    expect(result.current.previewDiff).toEqual(reviewed);
    await act(async () => resumed.resolve(reviewed));
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.current.currentDiff?.error).toBeNull();
    expect(result.current.previewDiff).toEqual(reviewed);
    expect(result.current.page).toBe(1);

    read.mockRejectedValueOnce({ key: "operationInterrupted" });
    act(() => result.current.setDiffPage({ selection: result.current.selectionKey, page: 2 }));
    await act(async () => {});
    read.mockRejectedValueOnce({ key: "operationInterrupted" });
    rerender({ active: true, revision: 1 });
    expect(result.current.currentDiff).toBeNull();
    expect(result.current.previewDiff).toEqual(reviewed);
    await act(async () => {});
    expect(result.current.currentDiff?.error?.key).toBe("operationInterrupted");
    const retry = deferred<Diff>();
    read.mockReturnValueOnce(retry.promise);
    act(() => result.current.retryDiff());
    expect(result.current.currentDiff).toBeNull();
    expect(result.current.previewDiff).toEqual(reviewed);
    expect(read).toHaveBeenLastCalledWith(
      repo.path,
      kind === "file" ? { kind, id: "a", staged: false } : { kind, id: "a" },
      { ignoreWhitespace: false, page: 2 },
      expect.any(AbortSignal),
    );
    await act(async () => retry.resolve({ ...reviewed, text: "expanded", truncated: false }));
    expect(result.current.currentDiff?.error).toBeNull();
    expect(result.current.previewDiff?.text).toBe("expanded");

    read.mockRejectedValueOnce({ key: "operationInterrupted" });
    act(() => result.current.setContext("all"));
    expect(result.current.previewDiff).toBeNull();
    await act(async () => {});
    expect(result.current.previewDiff).toBeNull();
    expect(result.current.currentDiff?.error?.key).toBe("operationInterrupted");
  },
);

it("retries image previews with the reviewed options and cancels a retry when selection changes", async () => {
  const repo = snapshot();
  const image: Diff = {
    text: "image patch",
    truncated: true,
    hunkToken: null,
    images: [
      {
        path: "image.png",
        originalPath: null,
        before: null,
        after: { dataUrl: null, size: null, error: "lfsImageMissing" },
      },
    ],
  };
  const read = vi.spyOn(git, "jsonDiff").mockResolvedValue(image);
  const { result, rerender } = renderHook(
    ({ id, revision }) =>
      useRepositoryDiff(
        {
          repo,
          view: "history",
          workspaceSelection: { kind: "commit", id },
          diffRevision: revision,
        },
        true,
        true,
        null,
      ),
    { initialProps: { id: "image", revision: 0 } },
  );
  await act(async () => {});
  act(() => result.current.setParent(2));
  await act(async () => {});
  act(() => result.current.setContext("all"));
  await act(async () => {});
  act(() => result.current.setDiffPage({ selection: result.current.selectionKey, page: 1 }));
  await act(async () => {});
  const pending = deferred<Diff>();
  read.mockReturnValueOnce(pending.promise);
  act(() => result.current.retryDiff());
  expect(result.current.currentDiff).toBeNull();
  expect(result.current.previewDiff).toEqual(image);
  expect(read).toHaveBeenLastCalledWith(
    repo.path,
    { kind: "commit", id: "image" },
    { ignoreWhitespace: false, page: 1, parent: 2, context: "all" },
    expect.any(AbortSignal),
  );
  const retrySignal = read.mock.calls.at(-1)![3]!;
  read.mockResolvedValue({ text: "next commit", truncated: false, hunkToken: null });
  rerender({ id: "next", revision: 0 });
  expect(retrySignal.aborted).toBe(true);
  expect(result.current.previewDiff).toBeNull();
  await act(async () => {});
  await act(async () =>
    pending.resolve({ text: "obsolete retry", truncated: false, hunkToken: null }),
  );
  expect(result.current.currentDiff?.diff?.text).toBe("next commit");
  const count = read.mock.calls.length;
  rerender({ id: "next", revision: 1 });
  expect(result.current.currentDiff?.diff?.text).toBe("next commit");
  expect(read).toHaveBeenCalledTimes(count);
});

it("aborts obsolete diff reads on context/selection changes, inactivity, and unmount", async () => {
  const repo = snapshot();
  repo.status.files = [fileChange("a"), fileChange("b")];
  const first = deferred<Diff>();
  const second = deferred<Diff>();
  const hidden = deferred<Diff>();
  const resumed = deferred<Diff>();
  const read = vi
    .spyOn(git, "jsonDiff")
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(hidden.promise)
    .mockReturnValueOnce(resumed.promise);
  const { result, rerender, unmount } = renderHook(
    ({ id, active }) =>
      useRepositoryDiff(
        { repo, view: "changes", workspaceSelection: selectFile(id, false), diffRevision: 0 },
        active,
        true,
        null,
      ),
    { initialProps: { id: "a", active: true } },
  );
  const firstSignal = read.mock.calls[0][3]!;
  act(() => result.current.setContext("all"));
  expect(firstSignal.aborted).toBe(true);
  expect(read.mock.calls[1][2].context).toBe("all");
  await act(async () => second.resolve({ text: "latest", truncated: false, hunkToken: "current" }));
  await act(async () => first.resolve({ text: "obsolete", truncated: false, hunkToken: "old" }));
  expect(result.current.currentDiff?.diff?.text).toBe("latest");
  rerender({ id: "b", active: true });
  expect(result.current.previewDiff).toBeNull();
  const hiddenSignal = read.mock.calls[2][3]!;
  rerender({ id: "b", active: false });
  expect(hiddenSignal.aborted).toBe(true);
  await act(async () => hidden.reject({ key: "operationInterrupted" }));
  expect(result.current.currentDiff?.error).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(3);
  rerender({ id: "b", active: true });
  const resumedSignal = read.mock.calls[3][3]!;
  unmount();
  expect(resumedSignal.aborted).toBe(true);
  await act(async () => resumed.reject({ key: "operationInterrupted" }));
});

it("preserves the reviewed page while loading more and cancels it when the panel closes", async () => {
  const repo = snapshot();
  const more = deferred<Diff>();
  const read = vi
    .spyOn(git, "jsonDiff")
    .mockResolvedValueOnce({ text: "reviewed", truncated: true, hunkToken: null })
    .mockReturnValueOnce(more.promise);
  const { result, rerender } = renderHook(
    ({ visible }) =>
      useRepositoryDiff(
        {
          repo,
          view: "history",
          workspaceSelection: { kind: "commit", id: repo.status.head! },
          diffRevision: 0,
        },
        true,
        visible,
        null,
      ),
    { initialProps: { visible: true } },
  );
  await act(async () => {});
  act(() => result.current.setDiffPage({ selection: result.current.selectionKey, page: 1 }));
  expect(result.current.previewDiff?.text).toBe("reviewed");
  expect(result.current.currentDiff).toBeNull();
  rerender({ visible: false });
  expect(read.mock.calls[1][3]?.aborted).toBe(true);
  await act(async () => more.resolve({ text: "unneeded", truncated: false, hunkToken: null }));
  expect(result.current.previewDiff?.text).toBe("reviewed");
});

it("marks a changed working diff pending until its refreshed token arrives", async () => {
  const repo = snapshot();
  repo.status.files = [fileChange("a")];
  const refresh = deferred<Diff>();
  vi.spyOn(git, "jsonDiff")
    .mockResolvedValueOnce({ text: "reviewed", truncated: false, hunkToken: "old" })
    .mockReturnValueOnce(refresh.promise);
  const { result, rerender } = renderHook(
    ({ revision }) =>
      useRepositoryDiff(
        {
          repo,
          view: "changes",
          workspaceSelection: selectFile("a", false),
          diffRevision: revision,
        },
        true,
        true,
        null,
      ),
    { initialProps: { revision: 0 } },
  );
  await act(async () => {});
  expect(result.current.currentDiff?.diff?.hunkToken).toBe("old");
  rerender({ revision: 1 });
  expect(result.current.currentDiff).toBeNull();
  expect(result.current.previewDiff?.text).toBe("reviewed");
  await act(async () => refresh.resolve({ text: "current", truncated: false, hunkToken: "new" }));
  expect(result.current.currentDiff?.diff?.hunkToken).toBe("new");
});

it("loads image commits once per revision and keeps text-only commits across working updates", async () => {
  const repo = snapshot();
  const image: Diff = {
    text: "image patch",
    truncated: false,
    hunkToken: null,
    images: [
      {
        path: "image.png",
        originalPath: null,
        before: null,
        after: { dataUrl: null, size: null, error: "imageDecodeFailed" },
      },
    ],
  };
  const read = vi.spyOn(git, "jsonDiff").mockResolvedValue(image);
  const { result, rerender } = renderHook(
    ({ revision, id }) =>
      useRepositoryDiff(
        {
          repo,
          view: "history",
          workspaceSelection: { kind: "commit", id },
          diffRevision: revision,
        },
        true,
        true,
        null,
      ),
    { initialProps: { revision: 5, id: "image" } },
  );
  await act(async () => {});
  expect(result.current.currentDiff?.diff).toEqual(image);
  expect(read).toHaveBeenCalledTimes(1);
  rerender({ revision: 6, id: "image" });
  expect(result.current.currentDiff).toBeNull();
  await act(async () => {});
  expect(read).toHaveBeenCalledTimes(2);
  expect(result.current.currentDiff?.diff).toEqual(image);
  read.mockResolvedValue({ text: "text patch", truncated: false, hunkToken: null });
  rerender({ revision: 6, id: "text" });
  await act(async () => {});
  expect(read).toHaveBeenCalledTimes(3);
  rerender({ revision: 7, id: "text" });
  expect(read).toHaveBeenCalledTimes(3);
  expect(result.current.currentDiff?.diff?.text).toBe("text patch");
});
