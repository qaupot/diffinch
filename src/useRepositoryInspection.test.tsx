import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { git, type RepositoryInspectionResult } from "./lib/git";
import { deferred } from "./test/fixtures";
import { useRepositoryInspection } from "./useRepositoryInspection";

it.each(["success", "failure"])(
  "invalidates a previous tool inspection on the first reactivation render after %s",
  async (outcome) => {
    const data = { kind: "submodules" as const, items: [] };
    const resumed = deferred<RepositoryInspectionResult>();
    const inspect = vi.spyOn(git, "inspectRepository");
    if (outcome === "success") inspect.mockResolvedValueOnce({ kind: "tools", data });
    else inspect.mockRejectedValueOnce({ key: "operationInterrupted" });
    inspect.mockReturnValue(resumed.promise);
    vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
    const observations: { pending: boolean; resolved: boolean; error: unknown }[] = [];
    const { rerender, result } = renderHook(
      ({ enabled }) => {
        const value = useRepositoryInspection(
          "/repo",
          { kind: "tools", tool: "submodules" },
          "loadingRepositoryTools",
          0,
          enabled,
        );
        observations.push({ pending: value.pending, resolved: value.resolved, error: value.error });
        return value;
      },
      { initialProps: { enabled: true } },
    );
    await act(async () => {});
    rerender({ enabled: false });
    observations.length = 0;
    rerender({ enabled: true });
    expect(observations.length).toBeGreaterThan(0);
    expect(
      observations.every(({ pending, resolved, error }) => pending && !resolved && !error),
    ).toBe(true);
    expect(result.current.data).toEqual(outcome === "success" ? data : undefined);
    await act(async () => resumed.resolve({ kind: "tools", data }));
    expect(result.current.resolved).toBe(true);
  },
);

it.each(["success", "failure"])(
  "marks a reactivated repository read pending after %s",
  async (outcome) => {
    const resumed = deferred<RepositoryInspectionResult>();
    const data = { entries: [], reference: "HEAD", hasMore: true };
    const inspect = vi.spyOn(git, "inspectRepository");
    if (outcome === "success") inspect.mockResolvedValueOnce({ kind: "reflog", data });
    else inspect.mockRejectedValueOnce({ key: "operationInterrupted" });
    inspect.mockReturnValueOnce(resumed.promise);
    vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
    const { result, rerender } = renderHook(
      ({ enabled }) =>
        useRepositoryInspection(
          "/repo",
          { kind: "reflog", reference: "HEAD", limit: 100 },
          "loadingRepositoryReview",
          0,
          enabled,
        ),
      { initialProps: { enabled: true } },
    );
    await act(async () => {});
    expect(result.current.pending).toBe(false);
    expect(result.current.resolved).toBe(outcome === "success");
    expect(result.current.error?.key).toBe(
      outcome === "failure" ? "operationInterrupted" : undefined,
    );
    rerender({ enabled: false });
    rerender({ enabled: true });
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(result.current.pending).toBe(true);
    expect(result.current.resolved).toBe(false);
    expect(result.current.error).toBeUndefined();
    expect(result.current.data).toEqual(outcome === "success" ? data : undefined);
    await act(async () => resumed.resolve({ kind: "reflog", data: { ...data, hasMore: false } }));
    expect(result.current.pending).toBe(false);
    expect(result.current.resolved).toBe(true);
    expect(result.current.data?.hasMore).toBe(false);
  },
);

it("keeps a repository read pending when its cancellation request fails", async () => {
  const read = deferred<RepositoryInspectionResult>();
  vi.spyOn(git, "cancelTransfer").mockRejectedValue({
    key: "gitOutput",
    detail: "Cancellation failed",
  });
  vi.spyOn(git, "inspectRepository").mockImplementation((_path, _request, _id, progress) => {
    progress(0);
    return read.promise;
  });
  const { result } = renderHook(() =>
    useRepositoryInspection("/repo", {
      kind: "diff",
      id: "a".repeat(40),
      options: { page: 0, ignoreWhitespace: false },
    }),
  );
  act(() => result.current.activity.cancelTransfer());
  await act(async () => {});
  expect(result.current.error?.key).toBe("gitOutput");
  expect(result.current.error?.values?.detail).toBe("Cancellation failed");
  expect(result.current.pending).toBe(true);
  expect(result.current.resolved).toBe(false);
  expect(result.current.activity.transfer?.cancelling).toBe(false);
  await act(async () =>
    read.resolve({ kind: "diff", data: { text: "", truncated: false, hunkToken: null } }),
  );
  expect(result.current.pending).toBe(false);
  expect(result.current.resolved).toBe(true);
  expect(result.current.error).toBeUndefined();
});

it.each(["path", "id", "revision", "parent", "context", "ignoreWhitespace"] as const)(
  "retains a repository patch during pagination and retry but invalidates it when %s changes",
  async (field) => {
    const more = deferred<RepositoryInspectionResult>();
    const retry = deferred<RepositoryInspectionResult>();
    const data = { text: "reviewed patch", truncated: true, hunkToken: null };
    const inspect = vi
      .spyOn(git, "inspectRepository")
      .mockResolvedValueOnce({ kind: "diff", data })
      .mockReturnValueOnce(more.promise)
      .mockReturnValueOnce(retry.promise);
    vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
    const props = {
      path: "/repo",
      id: "a".repeat(40),
      revision: 0,
      page: 0,
      parent: 1,
      context: "3" as "3" | "all",
      ignoreWhitespace: false,
    };
    const { result, rerender } = renderHook(
      ({ path, revision, id, ...options }) =>
        useRepositoryInspection(
          path,
          { kind: "diff", id, options },
          "loadingRepositoryReview",
          revision,
        ),
      { initialProps: props },
    );
    await act(async () => {});
    rerender({ ...props, page: 1 });
    expect(result.current.pending).toBe(true);
    expect(result.current.data).toEqual(data);
    await act(async () => more.reject({ key: "operationInterrupted" }));
    expect(result.current.error?.key).toBe("operationInterrupted");
    expect(result.current.data).toEqual(data);
    act(() => result.current.retry());
    expect(result.current.error).toBeUndefined();
    expect(result.current.data).toEqual(data);
    await act(async () => retry.resolve({ kind: "diff", data: { ...data, truncated: false } }));
    expect(result.current.resolved).toBe(true);
    expect(result.current.data?.truncated).toBe(false);
    inspect.mockReturnValue(new Promise(() => {}));
    rerender({
      ...props,
      page: 1,
      [field]:
        field === "parent" || field === "revision"
          ? 2
          : field === "ignoreWhitespace"
            ? true
            : field === "context"
              ? "all"
              : "changed",
    });
    expect(result.current.data).toBeUndefined();
    expect(result.current.pending).toBe(true);
  },
);

it("cancels an obsolete preview and ignores its late response", async () => {
  const first = deferred<RepositoryInspectionResult>();
  const second = deferred<RepositoryInspectionResult>();
  vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
  const inspect = vi
    .spyOn(git, "inspectRepository")
    .mockImplementationOnce((_path, _request, _id, progress) => {
      progress(0);
      return first.promise;
    })
    .mockImplementationOnce((_path, _request, _id, progress) => {
      progress(0);
      return second.promise;
    });
  const { result, rerender } = renderHook(
    ({ incoming }) => useRepositoryInspection("/repo", { kind: "sync", incoming, limit: 100 }),
    { initialProps: { incoming: false } },
  );
  rerender({ incoming: true });
  expect(git.cancelTransfer).toHaveBeenCalledWith(inspect.mock.calls[0][2]);
  await act(async () =>
    second.resolve({ kind: "sync", data: { entries: [], hasMore: false, reference: "new" } }),
  );
  await act(async () =>
    first.resolve({ kind: "sync", data: { entries: [], hasMore: true, reference: "old" } }),
  );
  expect(result.current.data?.reference).toBe("new");
});

it("keeps the latest result when cancelling a previous request fails late", async () => {
  const first = deferred<RepositoryInspectionResult>();
  const second = deferred<RepositoryInspectionResult>();
  const cancel = deferred<void>();
  vi.spyOn(git, "cancelTransfer").mockReturnValueOnce(cancel.promise).mockResolvedValue(undefined);
  vi.spyOn(git, "inspectRepository")
    .mockImplementationOnce((_path, _request, _id, progress) => {
      progress(0);
      return first.promise;
    })
    .mockImplementationOnce((_path, _request, _id, progress) => {
      progress(0);
      return second.promise;
    });
  const { result, rerender } = renderHook(
    ({ incoming }) => useRepositoryInspection("/repo", { kind: "sync", incoming, limit: 100 }),
    { initialProps: { incoming: false } },
  );
  act(() => result.current.activity.cancelTransfer());
  rerender({ incoming: true });
  await act(async () =>
    second.resolve({ kind: "sync", data: { entries: [], hasMore: false, reference: "latest" } }),
  );
  await act(async () => cancel.reject(new Error("old cancellation failed")));
  expect(result.current.data?.reference).toBe("latest");
  expect(result.current.pending).toBe(false);
  expect(result.current.error).toBeUndefined();
  await act(async () =>
    first.resolve({ kind: "sync", data: { entries: [], hasMore: false, reference: "old" } }),
  );
});

it.each(["path", "reference", "revision"])(
  "retains paginated timeline data until its %s scope changes",
  async (field) => {
    const more = deferred<RepositoryInspectionResult>();
    const original = { entries: [], hasMore: true, reference: "HEAD" };
    const inspect = vi
      .spyOn(git, "inspectRepository")
      .mockResolvedValueOnce({ kind: "reflog", data: original })
      .mockReturnValue(more.promise);
    vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
    const props = { path: "/repo", reference: "HEAD", revision: 0, limit: 100 };
    const { result, rerender } = renderHook(
      ({ path, reference, revision, limit }) =>
        useRepositoryInspection(
          path,
          { kind: "reflog", reference, limit },
          "loadingRepositoryReview",
          revision,
        ),
      { initialProps: props },
    );
    await act(async () => {});
    expect(result.current.data).toEqual(original);
    rerender({ ...props, limit: 200 });
    expect(result.current.data).toEqual(original);
    expect(result.current.pending).toBe(true);
    inspect.mockReturnValue(new Promise(() => {}));
    rerender({ ...props, limit: 200, [field]: field === "revision" ? 1 : "changed" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.pending).toBe(true);
    await act(async () => more.resolve({ kind: "reflog", data: original }));
    expect(result.current.data).toBeUndefined();
  },
);

it.each(["incoming", "kind"])(
  "does not retain an outgoing preview after changing %s",
  async (field) => {
    const pending = deferred<RepositoryInspectionResult>();
    const replacement = deferred<RepositoryInspectionResult>();
    const original = { entries: [], hasMore: true, reference: "outgoing" };
    vi.spyOn(git, "inspectRepository")
      .mockResolvedValueOnce({ kind: "sync", data: original })
      .mockReturnValueOnce(pending.promise)
      .mockReturnValue(replacement.promise);
    vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
    const props = { kind: "sync" as "sync" | "reflog", incoming: false, limit: 100 };
    const { result, rerender } = renderHook(
      ({ kind, incoming, limit }) =>
        useRepositoryInspection<"sync" | "reflog">(
          "/repo",
          kind === "sync" ? { kind, incoming, limit } : { kind, reference: "HEAD", limit },
        ),
      { initialProps: props },
    );
    await act(async () => {});
    rerender({ ...props, limit: 200 });
    expect(result.current.data).toEqual(original);
    rerender({
      ...props,
      limit: 200,
      ...(field === "incoming" ? { incoming: true } : { kind: "reflog" as const }),
    });
    expect(result.current.data).toBeUndefined();
    expect(result.current.pending).toBe(true);
    await act(async () => pending.resolve({ kind: "sync", data: original }));
    expect(result.current.data).toBeUndefined();
    await act(async () =>
      replacement.resolve({
        kind: field === "incoming" ? "sync" : "reflog",
        data: { ...original, reference: "latest" },
      }),
    );
    expect(result.current.data?.reference).toBe("latest");
  },
);
