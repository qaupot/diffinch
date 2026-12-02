import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { git, type FileInspectionRequest, type FileInspectionResult } from "./lib/git";
import { deferred } from "./test/fixtures";
import { useFileInspection } from "./useFileInspection";

it.each(["diff", "blame"] as const)(
  "reuses completed %s on reveal but refreshes after workspace deactivation or retry",
  async (kind) => {
    const request: FileInspectionRequest =
      kind === "diff"
        ? {
            kind,
            revision: "a".repeat(40),
            file: "file.txt",
            previousPath: null,
            options: { page: 0, ignoreWhitespace: false },
          }
        : { kind, revision: "a".repeat(40), file: "file.txt", page: 0 };
    const response: FileInspectionResult =
      kind === "diff"
        ? { kind, data: { text: "reviewed text", truncated: false, hunkToken: null } }
        : { kind, data: { lines: [], page: 0, pageSize: 300, totalLines: 0, hasMore: false } };
    const next = deferred<FileInspectionResult>();
    const inspect = vi
      .spyOn(git, "inspectFile")
      .mockResolvedValueOnce(response)
      .mockReturnValueOnce(next.promise)
      .mockResolvedValue(response);
    const observations: { pending: boolean; resolved: boolean }[] = [];
    const { result, rerender } = renderHook(
      ({ enabled, visible }) => {
        const value = useFileInspection("/repo", request, "loadingFileHistory", enabled, visible);
        observations.push({ pending: value.pending, resolved: value.resolved });
        return value;
      },
      { initialProps: { enabled: true, visible: false } },
    );
    expect(inspect).not.toHaveBeenCalled();
    expect(result.current.pending).toBe(false);
    rerender({ enabled: true, visible: true });
    await act(async () => {});
    expect(result.current.data).toBe(response.data);
    for (let visit = 0; visit < 2; visit++) {
      rerender({ enabled: true, visible: false });
      expect(result.current.data).toBe(response.data);
      observations.length = 0;
      rerender({ enabled: true, visible: true });
      expect(result.current.resolved).toBe(true);
      expect(observations.every(({ pending, resolved }) => !pending && resolved)).toBe(true);
    }
    expect(inspect).toHaveBeenCalledTimes(1);
    rerender({ enabled: false, visible: false });
    rerender({ enabled: true, visible: false });
    expect(inspect).toHaveBeenCalledTimes(1);
    observations.length = 0;
    rerender({ enabled: true, visible: true });
    expect(observations.every(({ pending, resolved }) => pending && !resolved)).toBe(true);
    expect(result.current.pending).toBe(true);
    expect(result.current.data).toBe(response.data);
    expect(inspect).toHaveBeenCalledTimes(2);
    await act(async () => next.resolve(response));
    act(() => result.current.retry());
    await act(async () => {});
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(result.current.resolved).toBe(true);
  },
);

it("cancels a hidden preview after registration and does not cache its late result", async () => {
  const pending = deferred<FileInspectionResult>();
  const next = {
    kind: "diff",
    data: { text: "current", truncated: false, hunkToken: null },
  } as const;
  const inspect = vi
    .spyOn(git, "inspectFile")
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(next);
  const { result, rerender } = renderHook(
    ({ visible }) =>
      useFileInspection(
        "/repo",
        {
          kind: "diff",
          revision: "a".repeat(40),
          file: "file.txt",
          previousPath: null,
          options: { page: 0, ignoreWhitespace: false },
        },
        "loadingFileHistory",
        true,
        visible,
      ),
    { initialProps: { visible: true } },
  );
  rerender({ visible: false });
  expect(result.current.pending).toBe(false);
  expect(git.cancelTransfer).not.toHaveBeenCalled();
  act(() => inspect.mock.calls[0][3](0));
  expect(git.cancelTransfer).toHaveBeenCalledWith(inspect.mock.calls[0][2]);
  await act(async () =>
    pending.resolve({ kind: "diff", data: { ...next.data, text: "obsolete" } }),
  );
  expect(result.current.data).toBeUndefined();
  rerender({ visible: true });
  await act(async () => {});
  expect(result.current.data).toBe(next.data);
  expect(inspect).toHaveBeenCalledTimes(2);
});

it("rereads image previews on reveal so newly available LFS content can appear", async () => {
  const first: FileInspectionResult = {
    kind: "diff",
    data: {
      text: "image patch",
      truncated: false,
      hunkToken: null,
      images: [
        {
          path: "image.png",
          originalPath: null,
          before: null,
          after: { dataUrl: null, size: 4, error: "lfsImageMissing" },
        },
      ],
    },
  };
  const next = deferred<FileInspectionResult>();
  const inspect = vi
    .spyOn(git, "inspectFile")
    .mockResolvedValueOnce(first)
    .mockReturnValueOnce(next.promise);
  const observations: { pending: boolean; resolved: boolean }[] = [];
  const { result, rerender } = renderHook(
    ({ visible }) => {
      const value = useFileInspection(
        "/repo",
        {
          kind: "diff",
          revision: "a".repeat(40),
          file: "image.png",
          previousPath: null,
          options: { page: 0, ignoreWhitespace: false },
        },
        "loadingFileHistory",
        true,
        visible,
      );
      observations.push({ pending: value.pending, resolved: value.resolved });
      return value;
    },
    { initialProps: { visible: true } },
  );
  await act(async () => {});
  rerender({ visible: false });
  expect(result.current.data).toBe(first.data);
  observations.length = 0;
  rerender({ visible: true });
  expect(observations.every(({ pending, resolved }) => pending && !resolved)).toBe(true);
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(result.current.pending).toBe(true);
  const data = {
    ...first.data,
    images: [
      {
        ...first.data.images![0],
        after: { dataUrl: "data:image/png;base64,AA==", size: 1, error: null },
      },
    ],
  };
  await act(async () => next.resolve({ kind: "diff", data }));
  expect(result.current.data).toBe(data);
});

it("retries a failed visible read and invalidates a completed preview after hidden options change", async () => {
  const response = {
    kind: "diff",
    data: { text: "loaded", truncated: false, hunkToken: null },
  } as const;
  const inspect = vi
    .spyOn(git, "inspectFile")
    .mockRejectedValueOnce({ key: "operationInterrupted" })
    .mockResolvedValue(response);
  const props = { visible: true, context: "3" as "3" | "10" };
  const { result, rerender } = renderHook(
    ({ visible, context }) =>
      useFileInspection(
        "/repo",
        {
          kind: "diff",
          revision: "a".repeat(40),
          file: "file.txt",
          previousPath: null,
          options: { page: 0, ignoreWhitespace: false, context },
        },
        "loadingFileHistory",
        true,
        visible,
      ),
    { initialProps: props },
  );
  await act(async () => {});
  expect(result.current.error?.key).toBe("operationInterrupted");
  rerender({ ...props, visible: false });
  rerender(props);
  await act(async () => {});
  expect(result.current.error).toBeUndefined();
  expect(result.current.data).toBe(response.data);
  expect(inspect).toHaveBeenCalledTimes(2);
  rerender({ visible: false, context: "10" });
  expect(result.current.data).toBeUndefined();
  expect(inspect).toHaveBeenCalledTimes(2);
  rerender({ visible: true, context: "10" });
  await act(async () => {});
  expect(inspect).toHaveBeenCalledTimes(3);
  expect(inspect.mock.calls.at(-1)![1]).toMatchObject({ options: { context: "10" } });
});

it.each(["path", "file", "revision", "previousPath", "context", "ignoreWhitespace"] as const)(
  "retains an expanded file patch during retry but invalidates it when %s changes",
  async (field) => {
    const more = deferred<FileInspectionResult>();
    const retry = deferred<FileInspectionResult>();
    const data = { text: "reviewed patch", truncated: true, hunkToken: null };
    const inspect = vi
      .spyOn(git, "inspectFile")
      .mockResolvedValueOnce({ kind: "diff", data })
      .mockReturnValueOnce(more.promise)
      .mockReturnValueOnce(retry.promise);
    const props = {
      path: "/repo",
      file: "new.txt",
      revision: "a".repeat(40),
      previousPath: "old.txt",
      page: 0,
      context: "3" as "3" | "all",
      ignoreWhitespace: false,
    };
    const { result, rerender } = renderHook(
      ({ path, page, context, ignoreWhitespace, ...request }) =>
        useFileInspection(path, {
          kind: "diff",
          ...request,
          options: { page, context, ignoreWhitespace },
        }),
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
      [field]: field === "ignoreWhitespace" ? true : field === "context" ? "all" : "changed",
    });
    expect(result.current.data).toBeUndefined();
    expect(result.current.pending).toBe(true);
  },
);

beforeEach(() => {
  vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
});

it("cancels stale reads and ignores their results when the file changes", async () => {
  const first = deferred<FileInspectionResult>();
  const second = deferred<FileInspectionResult>();
  const inspect = vi
    .spyOn(git, "inspectFile")
    .mockImplementationOnce((_path, _request, _id, progress) => {
      progress(0);
      return first.promise;
    })
    .mockImplementationOnce((_path, _request, _id, progress) => {
      progress(0);
      return second.promise;
    });
  const { result, rerender, unmount } = renderHook(
    ({ file }) =>
      useFileInspection<"history">("/repo", {
        kind: "history",
        revision: "a".repeat(40),
        file,
        limit: 100,
      }),
    { initialProps: { file: "first.txt" } },
  );
  rerender({ file: "second.txt" });
  expect(git.cancelTransfer).toHaveBeenCalledWith(inspect.mock.calls[0][2]);
  await act(async () => second.resolve({ kind: "history", data: { commits: [], hasMore: false } }));
  expect(result.current.data?.hasMore).toBe(false);
  await act(async () => first.resolve({ kind: "history", data: { commits: [], hasMore: true } }));
  expect(result.current.data?.hasMore).toBe(false);
  expect(result.current.pending).toBe(false);
  unmount();
  expect(git.cancelTransfer).toHaveBeenCalledTimes(1);
});

it("cancels after registration if a view was closed before the first progress event", async () => {
  const pending = deferred<FileInspectionResult>();
  const inspect = vi.spyOn(git, "inspectFile").mockReturnValue(pending.promise);
  const { unmount } = renderHook(() =>
    useFileInspection<"catalog">("/repo", { kind: "catalog", revision: "HEAD" }),
  );
  unmount();
  expect(git.cancelTransfer).not.toHaveBeenCalled();
  act(() => {
    for (const percent of [0, 25, 50]) inspect.mock.calls[0][3](percent);
  });
  expect(git.cancelTransfer).toHaveBeenCalledTimes(1);
  expect(git.cancelTransfer).toHaveBeenCalledWith(inspect.mock.calls[0][2]);
  await act(async () => pending.reject({ key: "operationInterrupted" }));
});

it("can retry a failed request without changing the selected file", async () => {
  const inspect = vi
    .spyOn(git, "inspectFile")
    .mockRejectedValueOnce({ key: "operationInterrupted" })
    .mockResolvedValueOnce({
      kind: "catalog",
      data: { revision: "a".repeat(40), files: ["file.txt"] },
    });
  const { result } = renderHook(() =>
    useFileInspection<"catalog">("/repo", { kind: "catalog", revision: "HEAD" }),
  );
  await waitFor(() => expect(result.current.error?.key).toBe("operationInterrupted"));
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.data?.files).toEqual(["file.txt"]));
  expect(inspect).toHaveBeenCalledTimes(2);
});

it("pauses inactive inspection without discarding the loaded file data", async () => {
  const data = { revision: "a".repeat(40), files: ["retained.txt"] };
  const resumed = deferred<FileInspectionResult>();
  const inspect = vi
    .spyOn(git, "inspectFile")
    .mockResolvedValueOnce({ kind: "catalog", data })
    .mockImplementationOnce((_path, _request, _id, progress) => {
      progress(0);
      return resumed.promise;
    });
  const { result, rerender } = renderHook(
    ({ enabled }) =>
      useFileInspection<"catalog">(
        "/repo",
        { kind: "catalog", revision: "HEAD" },
        "loadingFileHistory",
        enabled,
      ),
    { initialProps: { enabled: true } },
  );
  await waitFor(() => expect(result.current.data).toEqual(data));
  rerender({ enabled: false });
  expect(result.current.data).toEqual(data);
  expect(result.current.pending).toBe(false);
  expect(inspect).toHaveBeenCalledTimes(1);
  rerender({ enabled: true });
  expect(result.current.data).toEqual(data);
  expect(result.current.pending).toBe(true);
  expect(result.current.resolved).toBe(false);
  rerender({ enabled: false });
  expect(git.cancelTransfer).toHaveBeenCalledWith(inspect.mock.calls[1][2]);
  await act(async () => resumed.reject({ key: "operationInterrupted" }));
  expect(result.current.data).toEqual(data);
  expect(result.current.error).toBeUndefined();
});

it.each(["success", "failure"])(
  "marks a reactivated file read pending after %s",
  async (outcome) => {
    const resumed = deferred<FileInspectionResult>();
    const data = { commits: [], hasMore: true };
    const inspect = vi.spyOn(git, "inspectFile");
    if (outcome === "success") inspect.mockResolvedValueOnce({ kind: "history", data });
    else inspect.mockRejectedValueOnce({ key: "operationInterrupted" });
    inspect.mockReturnValueOnce(resumed.promise);
    const observations: { pending: boolean; resolved: boolean; error: unknown }[] = [];
    const { result, rerender } = renderHook(
      ({ enabled }) => {
        const value = useFileInspection(
          "/repo",
          { kind: "history", revision: "a".repeat(40), file: "file.txt", limit: 100 },
          "loadingFileHistory",
          enabled,
        );
        observations.push({ pending: value.pending, resolved: value.resolved, error: value.error });
        return value;
      },
      { initialProps: { enabled: true } },
    );
    await act(async () => {});
    expect(result.current.pending).toBe(false);
    expect(result.current.resolved).toBe(outcome === "success");
    expect(result.current.error?.key).toBe(
      outcome === "failure" ? "operationInterrupted" : undefined,
    );
    rerender({ enabled: false });
    observations.length = 0;
    rerender({ enabled: true });
    expect(
      observations.every(({ pending, resolved, error }) => pending && !resolved && !error),
    ).toBe(true);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(result.current.pending).toBe(true);
    expect(result.current.resolved).toBe(false);
    expect(result.current.error).toBeUndefined();
    expect(result.current.data).toEqual(outcome === "success" ? data : undefined);
    await act(async () => resumed.resolve({ kind: "history", data: { ...data, hasMore: false } }));
    expect(result.current.pending).toBe(false);
    expect(result.current.resolved).toBe(true);
    expect(result.current.data?.hasMore).toBe(false);
  },
);

it("keeps a file read pending when its cancellation request fails", async () => {
  const read = deferred<FileInspectionResult>();
  vi.mocked(git.cancelTransfer).mockRejectedValue({
    key: "gitOutput",
    detail: "Cancellation failed",
  });
  vi.spyOn(git, "inspectFile").mockImplementation((_path, _request, _id, progress) => {
    progress(0);
    return read.promise;
  });
  const { result } = renderHook(() =>
    useFileInspection("/repo", {
      kind: "blame",
      revision: "a".repeat(40),
      file: "file.txt",
      page: 0,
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
    read.resolve({
      kind: "blame",
      data: { lines: [], pageSize: 300, totalLines: 0, page: 0, hasMore: false },
    }),
  );
  expect(result.current.pending).toBe(false);
  expect(result.current.resolved).toBe(true);
  expect(result.current.error).toBeUndefined();
});

it.each(["path", "file", "revision"])(
  "retains history while loading more and retrying, but clears it when %s changes",
  async (field) => {
    const more = deferred<FileInspectionResult>();
    const retry = deferred<FileInspectionResult>();
    const original = { commits: [], hasMore: true };
    const inspect = vi
      .spyOn(git, "inspectFile")
      .mockResolvedValueOnce({ kind: "history", data: original })
      .mockReturnValueOnce(more.promise)
      .mockReturnValue(retry.promise);
    const props = { path: "/repo", file: "one.txt", revision: "a".repeat(40), limit: 100 };
    const { result, rerender } = renderHook(
      ({ path, ...request }) => useFileInspection(path, { kind: "history", ...request }),
      { initialProps: props },
    );
    await waitFor(() => expect(result.current.data).toEqual(original));
    rerender({ ...props, limit: 200 });
    expect(result.current.pending).toBe(true);
    expect(result.current.data).toEqual(original);
    await act(async () => more.reject({ key: "operationInterrupted" }));
    expect(result.current.error?.key).toBe("operationInterrupted");
    expect(result.current.data).toEqual(original);
    act(() => result.current.retry());
    expect(result.current.error).toBeUndefined();
    expect(result.current.pending).toBe(true);
    expect(result.current.data).toEqual(original);
    await act(async () =>
      retry.resolve({ kind: "history", data: { commits: [], hasMore: false } }),
    );
    expect(result.current.data?.hasMore).toBe(false);
    inspect.mockReturnValue(new Promise(() => {}));
    rerender({ ...props, limit: 200, [field]: "changed" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.pending).toBe(true);
  },
);

it.each(["path", "file", "revision"])(
  "retains the displayed blame page during navigation and retry, but clears it when %s changes",
  async (field) => {
    const next = deferred<FileInspectionResult>();
    const retry = deferred<FileInspectionResult>();
    const original = { lines: [], page: 0, pageSize: 300, totalLines: 601, hasMore: true };
    const inspect = vi
      .spyOn(git, "inspectFile")
      .mockResolvedValueOnce({ kind: "blame", data: original })
      .mockReturnValueOnce(next.promise)
      .mockReturnValue(retry.promise);
    const props = { path: "/repo", file: "one.txt", revision: "a".repeat(40), page: 0 };
    const { result, rerender } = renderHook(
      ({ path, ...request }) => useFileInspection(path, { kind: "blame", ...request }),
      { initialProps: props },
    );
    await waitFor(() => expect(result.current.data).toEqual(original));
    rerender({ ...props, page: 1 });
    expect(result.current.pending).toBe(true);
    expect(result.current.data).toEqual(original);
    await act(async () => next.reject({ key: "operationInterrupted" }));
    expect(result.current.error?.key).toBe("operationInterrupted");
    expect(result.current.data).toEqual(original);
    expect(result.current.resolved).toBe(false);
    act(() => result.current.retry());
    expect(result.current.error).toBeUndefined();
    expect(result.current.data).toEqual(original);
    await act(async () => retry.resolve({ kind: "blame", data: { ...original, page: 1 } }));
    expect(result.current.data?.page).toBe(1);
    expect(result.current.resolved).toBe(true);
    inspect.mockReturnValue(new Promise(() => {}));
    rerender({ ...props, page: 1, [field]: "changed" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.pending).toBe(true);
  },
);
