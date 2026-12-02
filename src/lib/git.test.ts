import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { deferred, snapshot } from "../test/fixtures";
import { demoAction } from "./demo";
import {
  git,
  repositoryParent,
  repositoryName,
  dirname,
  basename,
  type CommitSearch,
  type Diff,
  type DiffRequest,
  type Selection,
  type RepositoryInspectionResult,
} from "./git";

vi.hoisted(() => vi.stubGlobal("__TAURI_INTERNALS__", {}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(),
  Channel: class {
    constructor(public onmessage: (percent: number) => void) {}
  },
}));

it("keeps native parent paths absolute without treating Git filename backslashes as separators", () => {
  const platform = vi.spyOn(navigator, "platform", "get");
  for (const [os, path, expected] of [
    ["MacIntel", "/repository", "/"],
    ["Linux", "/", "/"],
    ["Linux", "/home/team/repo///", "/home/team"],
    ["Linux", "/home/a\\b/repo", "/home/a\\b"],
    ["Win32", "C:/repository", "C:/"],
    ["Win32", "C:\\repository", "C:\\"],
    ["Win32", "C:\\", "C:\\"],
    ["Win32", "C:\\repo/mixed\\leaf", "C:\\repo/mixed"],
    ["Win32", "\\\\server\\share\\repo\\", "\\\\server\\share"],
    ["Win32", "\\\\server\\share", "\\\\server\\share"],
    ["Win32", "//server/share/repo", "//server/share"],
    ["Win32", "//server/share", "//server/share"],
    ["Win32", "\\\\?\\C:\\repo", "\\\\?\\C:\\"],
    ["Win32", "\\\\?\\UNC\\server\\share\\repo", "\\\\?\\UNC\\server\\share"],
    ["Win32", "\\\\?\\Volume{example}\\repo", "\\\\?\\Volume{example}\\"],
  ]) {
    platform.mockReturnValue(os);
    expect(repositoryParent(path), path).toBe(expected);
  }
  expect(dirname("folder/back\\slash.txt")).toBe("folder");
  expect(basename("folder/back\\slash.txt")).toBe("back\\slash.txt");
  expect(dirname("back\\slash.txt")).toBe("");
});

it("names native repositories without dropping literal backslashes or hiding filesystem roots", () => {
  const platform = vi.spyOn(navigator, "platform", "get");
  for (const [os, path, name] of [
    ["MacIntel", "/repos/name\\suffix", "name\\suffix"],
    ["Linux", "/repos/folder/", "folder"],
    ["Linux", "/repos/folder\\", "folder\\"],
    ["Linux", "/", "/"],
    ["Win32", "C:/repos/folder/", "folder"],
    ["Win32", "C:\\repos\\folder\\", "folder"],
    ["Win32", "C:\\", "C:\\"],
    ["Win32", "//host/share", "//host/share"],
    ["Win32", "\\\\host\\share\\", "\\\\host\\share"],
    ["Win32", "\\\\?\\C:\\repo", "repo"],
    ["Win32", "\\\\?\\UNC\\host\\share", "\\\\?\\UNC\\host\\share"],
    ["Win32", "\\\\?\\Volume{example}\\", "\\\\?\\Volume{example}\\"],
  ]) {
    platform.mockReturnValue(os);
    expect(repositoryName(path), path).toBe(name);
  }
});

it("keeps changed or removed demo tags safe and deletes only the reviewed annotation", () => {
  const repo = snapshot();
  const tag = { name: "reviewed", tip: "a".repeat(40), objectId: "b".repeat(40) };
  repo.tags = [tag, { ...tag, name: "unrelated" }];
  const request = { kind: "deleteTag" as const, name: tag.name, objectId: tag.objectId };
  for (const tags of [
    [{ ...tag, tip: "c".repeat(40), objectId: "c".repeat(40) }],
    [{ ...tag, objectId: "c".repeat(40) }],
    [],
  ]) {
    const current = { ...repo, tags };
    expect(() => demoAction(current, request)).toThrow(
      expect.objectContaining({ key: "staleTag" }),
    );
    expect(current.tags).toEqual(tags);
  }
  const deleted = demoAction(repo, request);
  expect(deleted.tags).toEqual([repo.tags[1]]);
  expect(deleted.status).toBe(repo.status);
  expect(repo.tags).toEqual([tag, { ...tag, name: "unrelated" }]);
});

it("keeps moved or removed demo branches safe before applying the merged-branch check", () => {
  const repo = snapshot();
  const branch = {
    name: "reviewed",
    tip: repo.status.head!,
    current: false,
    remote: false,
    upstream: "",
  };
  repo.branches = [branch];
  const request = { kind: "deleteBranch" as const, name: branch.name, tip: branch.tip };
  for (const branches of [[{ ...branch, tip: "b".repeat(40) }], []]) {
    const current = { ...repo, branches };
    expect(() => demoAction(current, request)).toThrow(
      expect.objectContaining({ key: "staleBranch" }),
    );
    expect(current.branches).toEqual(branches);
  }
  expect(demoAction(repo, request).branches).toEqual([]);
  expect(repo.branches).toEqual([branch]);
  const unmerged = { ...repo, branches: [{ ...branch, tip: "b".repeat(40) }] };
  expect(() => demoAction(unmerged, { ...request, tip: "b".repeat(40) })).toThrow(
    expect.objectContaining({ key: "branchNotMerged" }),
  );
});

it.each(["before", "after"])(
  "cancels the correct search when superseded %s native registration",
  async (when) => {
    const pending = deferred<CommitSearch>();
    vi.mocked(invoke)
      .mockReset()
      .mockImplementation(async (command) =>
        command === "search_commits" ? pending.promise : undefined,
      );
    const controller = new AbortController();
    const search = git.searchCommits("/repo", "absent", "all", false, controller.signal);
    const [, args] = vi.mocked(invoke).mock.calls[0];
    const { request, progress } = args as {
      request: { id: string };
      progress: { onmessage: (percent: number) => void };
    };
    if (when === "after") progress.onmessage(0);
    controller.abort();
    if (when === "before") expect(invoke).toHaveBeenCalledTimes(1);
    progress.onmessage(0);
    progress.onmessage(0);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith("cancel_transfer", { id: request.id });
    pending.reject({ key: "operationInterrupted" });
    await expect(search).rejects.toMatchObject({ key: "operationInterrupted" });
  },
);

it.each(["before", "after"])(
  "cancels diff reads once when aborted %s native registration",
  async (when) => {
    const pending = deferred<Diff>();
    vi.mocked(invoke)
      .mockReset()
      .mockImplementation(async (command) =>
        command === "inspect_diff" ? pending.promise : undefined,
      );
    const controller = new AbortController();
    const diff = git.jsonDiff(
      "/repo",
      { kind: "file", id: "file", staged: false },
      { page: 0, ignoreWhitespace: false },
      controller.signal,
    );
    const args = vi.mocked(invoke).mock.calls[0][1] as {
      id: string;
      progress: { onmessage: (percent: number) => void };
    };
    if (when === "after") args.progress.onmessage(0);
    controller.abort();
    if (when === "before") expect(invoke).toHaveBeenCalledTimes(1);
    args.progress.onmessage(0);
    args.progress.onmessage(50);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith("cancel_transfer", { id: args.id });
    pending.reject({ key: "operationInterrupted" });
    await expect(diff).rejects.toMatchObject({ key: "operationInterrupted" });
  },
);

it("does not send a read already aborted or cancel a read that has finished", async () => {
  const value = { text: "done", truncated: false, hunkToken: null };
  vi.mocked(invoke).mockReset().mockResolvedValue(value);
  const controller = new AbortController();
  const selection: Selection = { kind: "commit", id: "commit" };
  const options = { page: 0, ignoreWhitespace: false };
  expect(await git.jsonDiff("/repo", selection, options, controller.signal)).toEqual(value);
  controller.abort();
  const args = vi.mocked(invoke).mock.calls[0][1] as {
    progress: { onmessage: (percent: number) => void };
  };
  args.progress.onmessage(0);
  expect(invoke).toHaveBeenCalledTimes(1);
  await expect(git.jsonDiff("/repo", selection, options, controller.signal)).rejects.toMatchObject({
    key: "operationInterrupted",
  });
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("ignores late search registration after completion and skips already aborted searches", async () => {
  const value: CommitSearch = { commits: [], hasMore: false };
  vi.mocked(invoke).mockReset().mockResolvedValue(value);
  const controller = new AbortController();
  expect(await git.searchCommits("/repo", "query", "all", false, controller.signal)).toEqual(value);
  controller.abort();
  const args = vi.mocked(invoke).mock.calls[0][1] as {
    progress: { onmessage: (percent: number) => void };
  };
  args.progress.onmessage(0);
  await expect(
    git.searchCommits("/repo", "query", "all", false, controller.signal),
  ).rejects.toMatchObject({
    key: "operationInterrupted",
  });
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("runs comparison calculations through the cancellable repository worker", async () => {
  const pending = deferred<RepositoryInspectionResult>();
  vi.mocked(invoke)
    .mockReset()
    .mockImplementation(async (command) =>
      command === "inspect_repository" ? pending.promise : undefined,
    );
  const controller = new AbortController();
  const result = git.compare("/repo", "main", "topic", true, controller.signal);
  expect(invoke).toHaveBeenCalledWith(
    "inspect_repository",
    expect.objectContaining({
      path: "/repo",
      request: { kind: "comparison", base: "main", target: "topic", fromMergeBase: true },
    }),
  );
  const args = vi.mocked(invoke).mock.calls[0][1] as {
    id: string;
    progress: { onmessage: (percent: number) => void };
  };
  controller.abort();
  args.progress.onmessage(0);
  expect(invoke).toHaveBeenLastCalledWith("cancel_transfer", { id: args.id });
  const comparison = { base: "a", target: "b", files: [] };
  pending.resolve({ kind: "comparison", data: comparison });
  expect(await result).toEqual(comparison);
});

it("routes working, staged, commit, and comparison diffs through the controlled worker", async () => {
  const value = { text: "patch", truncated: false, hunkToken: null };
  vi.mocked(invoke).mockReset().mockResolvedValue(value);
  const options = { page: 2, ignoreWhitespace: true, context: "all" as const, parent: 2 };
  for (const selection of [
    { kind: "file", id: "file", staged: true },
    { kind: "changes", id: "unstaged" },
    { kind: "changes", id: "staged" },
    { kind: "commit", id: "commit" },
  ] satisfies Selection[]) {
    expect(await git.jsonDiff("/repo", selection, options)).toEqual(value);
    const request: DiffRequest =
      selection.kind === "changes"
        ? { kind: "changes", staged: selection.id === "staged", options }
        : { ...selection, options };
    expect(invoke).toHaveBeenLastCalledWith(
      "inspect_diff",
      expect.objectContaining({ path: "/repo", request, id: expect.any(String) }),
    );
  }
  expect(
    await git.compareFile("/repo", { base: "base", target: "target", files: [] }, "file", options),
  ).toEqual(value);
  expect(invoke).toHaveBeenLastCalledWith(
    "inspect_diff",
    expect.objectContaining({
      request: { kind: "comparison", base: "base", target: "target", id: "file", options },
    }),
  );
});
