import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { git } from "../lib/git";
import { deferred, fileChange, snapshot } from "../test/fixtures";
import { useGitActivity } from "./useGitActivity";
import { useRepositoryState } from "./useRepositoryState";

vi.mock("../lib/git", async (original) => ({
  ...(await original<typeof import("../lib/git")>()),
  git: {
    snapshot: vi.fn(),
    workingState: vi.fn(),
    watch: vi.fn().mockResolvedValue(undefined),
    unwatch: vi.fn().mockResolvedValue(undefined),
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(git.workingState).mockResolvedValue(snapshot());
  vi.mocked(git.snapshot).mockResolvedValue(snapshot());
});
afterEach(() => vi.useRealTimers());

function setup(active = false) {
  const repo = snapshot();
  repo.status.files = [fileChange("initial")];
  const tab = { snapshot: repo };
  const onChangeCount = vi.fn();
  const setNotice = vi.fn();
  const props = { tab, active, pauseRefresh: false };
  const hook = renderHook(
    (props) => {
      const activity = useGitActivity(false, setNotice);
      const repository = useRepositoryState({
        ...props,
        restoring: false,
        activity,
        setNotice,
        onChangeCount,
      });
      return { activity, repository };
    },
    { initialProps: props },
  );
  return { ...hook, props, tab, onChangeCount, setNotice };
}

async function flushWatch() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
}

it("updates inactive tab counts from working-state reads and refreshes fully on activation", async () => {
  const changed = snapshot();
  changed.status.files = [fileChange("both", "M", "M"), fileChange("new", "?", "?")];
  vi.mocked(git.workingState).mockResolvedValue(changed);
  const { props, tab, onChangeCount, rerender } = setup();
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 1);
  expect(git.watch).toHaveBeenCalledOnce();
  await flushWatch();
  expect(git.workingState).toHaveBeenCalledExactlyOnceWith(tab.snapshot.path);
  expect(git.snapshot).not.toHaveBeenCalled();
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 2);

  vi.mocked(git.workingState).mockResolvedValue(snapshot());
  act(() => vi.mocked(git.watch).mock.lastCall![2]("working"));
  await flushWatch();
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 0);

  vi.mocked(git.snapshot).mockResolvedValue(changed);
  rerender({ ...props, active: true });
  await flushWatch();
  expect(git.snapshot).toHaveBeenCalledOnce();
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 2);
});

it("reports active refreshes after mutations and clears the count when changes are gone", async () => {
  const changed = snapshot();
  changed.status.files = [fileChange("staged", "M", ".")];
  vi.mocked(git.snapshot).mockResolvedValue(changed);
  const { tab, result, onChangeCount } = setup(true);
  await flushWatch();
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 1);
  vi.mocked(git.snapshot).mockResolvedValue(snapshot());
  await act(async () => result.current.repository.refresh());
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 0);
});

it("defers background reads while Git is running or refresh is paused", async () => {
  const { result, props, rerender, onChangeCount, tab } = setup();
  result.current.activity.inFlight.current = true;
  await flushWatch();
  expect(git.workingState).not.toHaveBeenCalled();
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 1);
  rerender({ ...props, pauseRefresh: true });
  result.current.activity.inFlight.current = false;
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(git.workingState).not.toHaveBeenCalled();
  rerender(props);
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(git.workingState).toHaveBeenCalledOnce();
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 0);
});

it("retains the last known count after a failed background read and recovers on the next event", async () => {
  vi.mocked(git.workingState).mockRejectedValueOnce({ key: "gitIoFailed" });
  const { tab, onChangeCount, setNotice } = setup();
  await flushWatch();
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 1);
  expect(setNotice).not.toHaveBeenCalled();
  act(() => vi.mocked(git.watch).mock.lastCall![2]("working"));
  await flushWatch();
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 0);
});

it("refreshes the full snapshot if an inactive repository's HEAD changes", async () => {
  const changed = snapshot();
  changed.status.head = "b".repeat(40);
  vi.mocked(git.workingState).mockResolvedValue(changed);
  vi.mocked(git.snapshot).mockResolvedValue(changed);
  const { onChangeCount, tab } = setup();
  await flushWatch();
  expect(git.snapshot).toHaveBeenCalledOnce();
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, 0);
});

it("removes closed tab counts and ignores pending reads after unmount", async () => {
  const pending = deferred<ReturnType<typeof snapshot>>();
  vi.mocked(git.workingState).mockReturnValue(pending.promise);
  const { tab, onChangeCount, unmount } = setup();
  await flushWatch();
  const watchId = vi.mocked(git.watch).mock.lastCall![1];
  unmount();
  expect(git.unwatch).toHaveBeenCalledExactlyOnceWith(watchId);
  expect(onChangeCount).toHaveBeenLastCalledWith(tab, null);
  onChangeCount.mockClear();
  await act(async () => pending.resolve(snapshot()));
  expect(onChangeCount).not.toHaveBeenCalled();
});
