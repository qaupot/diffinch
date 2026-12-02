import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useGitActivity } from "./useGitActivity";
import { deferred } from "../test/fixtures";
import { git } from "../lib/git";

it.each(["success", "failure", "cancelled"] as const)(
  "records %s timing at completion despite clock changes and delayed rendering",
  async (outcome) => {
    const start = 1_700_000_000_000;
    let wall = start;
    let clock = 100;
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const { result } = renderHook(() => useGitActivity(false, vi.fn()));
    await act(async () => {
      await result.current
        .runTransfer("operation", async () => {
          wall -= 3_600_000;
          clock += 1250;
          if (outcome !== "success")
            throw {
              key: outcome === "cancelled" ? "operationInterrupted" : "gitOutput",
              detail: "failed",
            };
          return "fetchComplete";
        })
        .catch(() => {});
      // React may process the queued record update after this unrelated delay.
      wall += 7_200_000;
      clock += 90_000;
    });
    expect(result.current.records[0]).toMatchObject({
      started: start,
      finished: start - 3_600_000,
      durationMs: 1250,
      status:
        outcome === "success"
          ? "activitySucceeded"
          : outcome === "failure"
            ? "activityFailed"
            : "activityCancelled",
    });
  },
);

it("keeps bounded session records and clears completed records without losing running work", async () => {
  const storage = vi.spyOn(Storage.prototype, "setItem");
  const { result, unmount } = renderHook(() => useGitActivity(false, () => {}));
  await act(async () => {
    for (let index = 0; index < 105; index++)
      await result.current.runTransfer("fetch", async () => "fetchComplete");
  });
  expect(result.current.records).toHaveLength(100);
  expect(result.current.records.every((record) => record.status === "activitySucceeded")).toBe(
    true,
  );
  const pending = deferred<void>();
  let operation!: Promise<void>;
  act(() => {
    operation = result.current.runTransfer("operation", () => pending.promise, "creatingCommit");
  });
  act(() => result.current.clearRecords());
  expect(result.current.records).toHaveLength(1);
  expect(result.current.records[0].status).toBe("activityRunning");
  await act(async () => {
    pending.resolve();
    await operation;
  });
  expect(result.current.records[0].finished).toBeDefined();
  expect(storage).not.toHaveBeenCalled();
  unmount();
  const reopened = renderHook(() => useGitActivity(false, () => {}));
  expect(reopened.result.current.records).toEqual([]);
});
it("records failures and interruptions without retaining arguments or unbounded output", async () => {
  const { result } = renderHook(() => useGitActivity(false, () => {}));
  await act(async () => {
    await result.current
      .runTransfer("operation", async () => {
        throw {
          key: "gitOutput",
          detail: `https://user:secret@example.invalid/ ${"x".repeat(5000)}`,
        };
      })
      .catch(() => {});
  });
  const detail = result.current.records[0].result?.values?.detail as string;
  expect(detail).not.toContain("secret");
  expect(detail.length).toBeLessThanOrEqual(4096);
  expect(result.current.records[0].status).toBe("activityFailed");
  await act(async () => {
    await result.current
      .runTransfer("operation", async () => {
        throw { key: "operationInterrupted" };
      })
      .catch(() => {});
  });
  expect(result.current.records[0].status).toBe("activityCancelled");
});

it.each([
  [
    "https://user:split@secret@example.invalid/repo.git",
    "https://[redacted]@example.invalid/repo.git",
  ],
  [
    "HTTP://user:encoded%40secret@example.invalid:8080/repo.git",
    "HTTP://[redacted]@example.invalid:8080/repo.git",
  ],
  ["https://example.invalid/repo@revision", "https://example.invalid/repo@revision"],
  [
    "https://example.invalid?contact=person@example.invalid",
    "https://example.invalid?contact=person@example.invalid",
  ],
  [
    "https://example.invalid#person@example.invalid",
    "https://example.invalid#person@example.invalid",
  ],
  [
    "https://first:secret@one.invalid → https://second:split@secret@two.invalid/repo",
    "https://[redacted]@one.invalid → https://[redacted]@two.invalid/repo",
  ],
])(
  "keeps URL credentials out of session errors without altering other URL parts: %s",
  async (url, redacted) => {
    const error = { key: "gitOutput", detail: `Unable to access '${url}'` };
    const { result } = renderHook(() => useGitActivity(false, vi.fn()));
    await act(async () => {
      await expect(
        result.current.runTransfer("operation", async () => {
          throw error;
        }),
      ).rejects.toBe(error);
    });
    expect(result.current.records[0].result?.values?.detail).toBe(`Unable to access '${redacted}'`);
    expect(error.detail).toBe(`Unable to access '${url}'`);
  },
);

it("redacts complete URL credentials before bounding the saved error", async () => {
  const storage = vi.spyOn(Storage.prototype, "setItem");
  const url = `https://user:${"secret@".repeat(1000)}example.invalid/repo.git`;
  const { result } = renderHook(() => useGitActivity(false, vi.fn()));
  await act(async () => {
    await result.current
      .runTransfer("operation", async () => {
        throw { key: "gitOutput", detail: url };
      })
      .catch(() => {});
  });
  expect(result.current.records[0].result?.values?.detail).toBe(
    "https://[redacted]@example.invalid/repo.git",
  );
  expect(storage).not.toHaveBeenCalled();
});

it("reports a current cancellation failure and allows retry without disturbing the operation", async () => {
  const notice = vi.fn();
  const pending = deferred<void>();
  const cancel = vi
    .spyOn(git, "cancelTransfer")
    .mockRejectedValueOnce(new Error("cannot cancel"))
    .mockResolvedValue(undefined);
  const { result } = renderHook(() => useGitActivity(false, notice));
  let operation!: Promise<void>;
  act(() => {
    operation = result.current.runTransfer("operation", (_id, progress) => {
      progress(0);
      return pending.promise;
    });
  });
  await act(async () => result.current.cancelTransfer());
  expect(notice).toHaveBeenCalledOnce();
  expect(result.current.transfer?.cancelling).toBe(false);
  expect(result.current.records[0].status).toBe("activityRunning");
  await act(async () => result.current.cancelTransfer());
  expect(cancel).toHaveBeenCalledTimes(2);
  await act(async () => {
    pending.resolve();
    await operation;
  });
  expect(result.current.transfer).toBeNull();
});
