import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, useRef } from "react";
import { expect, it, vi } from "vitest";
import { deferred } from "../test/fixtures";
import { LocaleContext } from "../i18n";
import ActivityView from "./ActivityView";
import { useGitActivity } from "./useGitActivity";

it.each([
  ["completed", "success"],
  ["completed", "failure"],
  ["pending", "success"],
  ["pending", "failure"],
])(
  "clears %s clipboard %s across repository tab visits while retaining activity filters",
  async (timing, outcome) => {
    const pending = deferred<void>();
    const writeText = vi.fn<Clipboard["writeText"]>().mockReturnValueOnce(pending.promise);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    function Harness({ active }: { active: boolean }) {
      const activity = useGitActivity(false, vi.fn());
      return (
        <>
          <button
            onClick={() =>
              void activity
                .runTransfer("fetch", async () => {
                  throw new Error("retained failure detail");
                })
                .catch(() => {})
            }
          >
            Run
          </button>
          <ActivityView activity={activity} active={active} />
        </>
      );
    }
    const { rerender } = render(<Harness active />);
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByText("Failed");
    const search = screen.getByRole<HTMLInputElement>("searchbox");
    fireEvent.change(search, { target: { value: "retained" } });
    const failures = screen.getByRole<HTMLInputElement>("checkbox", { name: "Failed only" });
    fireEvent.click(failures);
    const details = screen.getByText("retained failure detail").closest("details")!;
    details.open = true;
    fireEvent.click(screen.getByRole("button", { name: "Copy visible records (1)" }));
    async function settle() {
      await act(async () => {
        if (outcome === "success") pending.resolve();
        else pending.reject(new Error("previous clipboard failure"));
      });
    }
    if (timing === "completed") await settle();
    rerender(<Harness active={false} />);
    const inactiveCopy = screen.getByRole<HTMLButtonElement>("button", {
      name: "Copy visible records (1)",
    });
    expect(inactiveCopy.disabled).toBe(true);
    fireEvent.click(inactiveCopy);
    expect(writeText).toHaveBeenCalledOnce();
    if (timing === "pending") await settle();
    expect(screen.queryByText("Copied")).toBeNull();
    expect(screen.queryByText("previous clipboard failure")).toBeNull();
    rerender(<Harness active />);
    expect(screen.queryByText("Copied")).toBeNull();
    expect(screen.queryByText("previous clipboard failure")).toBeNull();
    expect(search.value).toBe("retained");
    expect(failures.checked).toBe(true);
    expect(screen.getByText("retained failure detail").closest("details") === details).toBe(true);
    expect(details.open).toBe(true);
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    writeText.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Copy visible records (1)" }));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText.mock.calls[0][0]).toBe(writeText.mock.calls[1][0]);
  },
);

it.each([
  {
    locale: "en",
    empty: "No session activity records",
    noMatches: "No records match the current filters",
    clear: "Clear completed records",
  },
  {
    locale: "ko",
    empty: "세션 작업 기록이 없습니다",
    noMatches: "현재 필터에 일치하는 기록이 없습니다",
    clear: "완료된 기록 지우기",
  },
  {
    locale: "ja",
    empty: "セッションの操作履歴はありません",
    noMatches: "現在のフィルターに一致する履歴はありません",
    clear: "完了済みの履歴を消去",
  },
] as const)(
  "distinguishes empty activity from filtered records without removing a running operation ($locale)",
  async ({ locale, empty, noMatches, clear }) => {
    const operation = deferred<string>();
    const start = vi.fn(() => operation.promise);
    function Harness() {
      const activity = useGitActivity(false, vi.fn());
      return (
        <>
          <button onClick={() => void activity.runTransfer("fetch", start)}>Run</button>
          <ActivityView activity={activity} />
        </>
      );
    }
    render(
      <LocaleContext.Provider value={locale}>
        <Harness />
      </LocaleContext.Provider>,
    );
    const search = screen.getByRole<HTMLInputElement>("searchbox");
    const failures = screen.getByRole<HTMLInputElement>("checkbox");
    expect(screen.getByText(empty)).toBeTruthy();
    fireEvent.change(search, { target: { value: "missing" } });
    fireEvent.click(failures);
    expect(screen.getByText(empty)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(screen.queryByText(empty)).toBeNull();
    expect(screen.getByText(noMatches)).toBeTruthy();
    expect(screen.queryByRole("listitem")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: clear }));
    expect(screen.getByText(noMatches)).toBeTruthy();

    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByText(noMatches)).toBeTruthy();
    fireEvent.click(failures);
    expect(screen.queryByText(noMatches)).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    await act(async () => operation.resolve("fetchComplete"));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    fireEvent.change(search, { target: { value: "missing" } });
    fireEvent.click(failures);
    expect(screen.getByText(noMatches)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: clear }));
    expect(screen.getByText(empty)).toBeTruthy();
    expect(screen.queryByText(noMatches)).toBeNull();
    expect(search.value).toBe("missing");
    expect(failures.checked).toBe(true);
    expect(start).toHaveBeenCalledOnce();
  },
);

it("keeps feedback for a copy started immediately when a completed record becomes visible", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  function Harness() {
    const activity = useGitActivity(false, vi.fn());
    const root = useRef<HTMLDivElement>(null);
    const copied = useRef(false);
    useLayoutEffect(() => {
      if (activity.records[0]?.status !== "activitySucceeded" || copied.current) return;
      copied.current = true;
      root.current?.querySelector<HTMLButtonElement>(".activity-filters button")?.click();
    }, [activity.records]);
    return (
      <div ref={root}>
        <button onClick={() => void activity.runTransfer("fetch", async () => "fetchComplete")}>
          Fetch
        </button>
        <ActivityView activity={activity} />
      </div>
    );
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Fetch" }));
  await act(async () => {});
  expect(writeText).toHaveBeenCalledOnce();
  expect(writeText.mock.calls[0][0]).toContain("Succeeded");
  expect(screen.queryByText("Copied") !== null).toBe(true);
});

it("copies exactly the visible records in display order with their existing redaction", async () => {
  vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
  vi.spyOn(performance, "now").mockReturnValue(100);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  function Harness() {
    const activity = useGitActivity(false, vi.fn());
    return (
      <>
        <button onClick={() => void activity.runTransfer("fetch", async () => "fetchComplete")}>
          Succeed
        </button>
        {[
          "Fetch first https://user:secret@example.invalid/repo",
          "Fetch second",
          "Unrelated failure",
        ].map((detail, index) => (
          <button
            key={detail}
            onClick={() =>
              void activity
                .runTransfer(
                  "operation",
                  async () => {
                    throw new Error(detail);
                  },
                  "stageChanges",
                )
                .catch(() => {})
            }
          >
            Fail {index + 1}
          </button>
        ))}
        <ActivityView activity={activity} />
      </>
    );
  }
  render(<Harness />);
  const empty = screen.getByRole<HTMLButtonElement>("button", { name: "Copy visible records (0)" });
  expect(empty.disabled).toBe(true);
  fireEvent.click(empty);
  expect(writeText).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Succeed" }));
  await screen.findByText("Succeeded");
  for (let index = 1; index <= 3; index++) {
    fireEvent.click(screen.getByRole("button", { name: `Fail ${index}` }));
    await waitFor(() => expect(screen.getAllByText("Failed")).toHaveLength(index));
  }
  fireEvent.click(screen.getByRole("button", { name: "Copy visible records (4)" }));
  await screen.findByText("Copied");
  const all = writeText.mock.calls[0][0];
  expect(all.indexOf("Unrelated failure")).toBeLessThan(all.indexOf("Fetch second"));
  expect(all.indexOf("Fetch second")).toBeLessThan(all.indexOf("Fetch first"));
  expect(all.indexOf("Fetch first")).toBeLessThan(all.indexOf("Succeeded"));
  expect(all).not.toContain("secret");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "FETCH" } });
  expect(screen.getByRole("button", { name: "Copy visible records (3)" })).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "Failed only" }));
  fireEvent.click(screen.getByRole("button", { name: "Copy visible records (2)" }));
  expect(writeText).toHaveBeenLastCalledWith(
    [
      "Stage changes\nFailed\n2023-11-14T22:13:20.000Z\n0s\nFetch second",
      "Stage changes\nFailed\n2023-11-14T22:13:20.000Z\n0s\nFetch first https://[redacted]@example.invalid/repo",
    ].join("\n\n"),
  );
  await screen.findByText("Copied");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Copy visible records (0)" }).disabled,
  ).toBe(true);
  expect(writeText).toHaveBeenCalledTimes(2);
});

it("searches result details, filters failures, and copies the chosen record", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  function Harness() {
    const activity = useGitActivity(false, vi.fn());
    return (
      <>
        <button
          onClick={() => {
            void activity.runTransfer("fetch", async () => "fetchComplete");
          }}
        >
          Succeed
        </button>
        <button
          onClick={() => {
            void activity
              .runTransfer(
                "operation",
                async () => {
                  throw new Error("missing branch needle");
                },
                "stageChanges",
              )
              .catch(() => {});
          }}
        >
          Fail
        </button>
        <ActivityView activity={activity} />
      </>
    );
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Succeed" }));
  await screen.findByText("Succeeded");
  fireEvent.click(screen.getByRole("button", { name: "Fail" }));
  await screen.findByText("Failed");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "NEEDLE" } });
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Failed only" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Copy details for Stage changes" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
  expect(writeText.mock.calls[0][0]).toContain("missing branch needle");
  expect(writeText.mock.calls[0][0]).toContain("Failed");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
  expect(screen.getByText("No records match the current filters")).toBeTruthy();
});

it("reports only the latest copy attempt and clears feedback with completed records", async () => {
  const previous = deferred<void>();
  const cleared = deferred<void>();
  const writeText = vi
    .fn<Clipboard["writeText"]>()
    .mockRejectedValueOnce(new Error("clipboard denied"))
    .mockReturnValueOnce(previous.promise)
    .mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(cleared.promise);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  function Harness() {
    const activity = useGitActivity(false, vi.fn());
    return (
      <>
        <button onClick={() => void activity.runTransfer("fetch", async () => "fetchComplete")}>
          Fetch
        </button>
        <ActivityView activity={activity} />
      </>
    );
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Fetch" }));
  await screen.findByText("Succeeded");
  const copy = screen.getByRole("button", { name: "Copy details for Fetch" });
  const copyVisible = screen.getByRole("button", { name: "Copy visible records (1)" });
  fireEvent.click(copyVisible);
  const failure = await screen.findByRole("alert");
  expect(failure.textContent).toContain("clipboard denied");
  expect(failure.classList.contains("tool-error")).toBe(true);
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.click(copy);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.click(copyVisible);
  await screen.findByText("Copied");
  await act(async () => previous.reject(new Error("superseded clipboard failure")));
  expect(screen.getByRole("status").textContent).toBe("Copied");
  expect(screen.getByRole("status").classList.contains("tool-error")).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(copyVisible);
  fireEvent.click(screen.getByRole("button", { name: "Clear completed records" }));
  expect(screen.queryByRole("listitem")).toBeNull();
  await act(async () => cleared.resolve());
  expect(screen.queryByRole("status")).toBeNull();
});

it.each(["query", "failures", "completion", "language"] as const)(
  "clears copy feedback and ignores late replies after the activity %s changes",
  async (change) => {
    const operation = deferred<string>();
    let reportProgress!: (percent: number) => void;
    const previousCopy = deferred<void>();
    const writeText = vi
      .fn<Clipboard["writeText"]>()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(previousCopy.promise);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    function Harness() {
      const activity = useGitActivity(false, vi.fn());
      return (
        <>
          <button
            onClick={() =>
              void activity.runTransfer("fetch", (_id, progress) => {
                reportProgress = progress;
                return operation.promise;
              })
            }
          >
            Fetch
          </button>
          <ActivityView activity={activity} />
        </>
      );
    }
    const { rerender } = render(
      <LocaleContext.Provider value="en">
        <Harness />
      </LocaleContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Fetch" }));
    await screen.findByText("Running");
    const copy = screen.getByRole("button", { name: "Copy visible records (1)" });
    fireEvent.click(copy);
    await screen.findByText("Copied");
    act(() => reportProgress(50));
    expect(screen.getByText("Copied")).toBeTruthy();

    // A result from a completed copy must also stop describing the changed view.
    if (change === "query") {
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: "missing" } });
      expect(screen.queryByText("Copied")).toBeNull();
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    } else if (change === "failures") {
      fireEvent.click(screen.getByRole("checkbox", { name: "Failed only" }));
      expect(screen.queryByText("Copied")).toBeNull();
      fireEvent.click(screen.getByRole("checkbox", { name: "Failed only" }));
    }

    fireEvent.click(copy);
    expect(screen.queryByText("Copied")).toBeNull();
    if (change === "query") {
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: "missing" } });
    } else if (change === "failures") {
      fireEvent.click(screen.getByRole("checkbox", { name: "Failed only" }));
    } else if (change === "completion") {
      await act(async () => operation.resolve("fetchComplete"));
      await screen.findByText("Succeeded");
    } else {
      rerender(
        <LocaleContext.Provider value="ko">
          <Harness />
        </LocaleContext.Provider>,
      );
    }
    await act(async () => {
      if (change === "query" || change === "completion") previousCopy.resolve();
      else previousCopy.reject(new Error("previous clipboard failure"));
    });
    expect(screen.queryByText("previous clipboard failure")).toBeNull();
    expect(screen.queryByText("Copied")).toBeNull();
    expect(screen.queryByText("복사됨")).toBeNull();
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText.mock.calls[1][0]).toContain("Running");
    await act(async () => operation.resolve("fetchComplete"));
  },
);
