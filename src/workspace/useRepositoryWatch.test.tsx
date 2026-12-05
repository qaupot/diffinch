import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { git } from "../lib/git";
import { useRepositoryWatch } from "./useRepositoryWatch";
vi.mock("../lib/git", () => ({
  git: {
    watch: vi.fn().mockResolvedValue(undefined),
    unwatch: vi.fn().mockResolvedValue(undefined),
  },
}));
afterEach(() => vi.useRealTimers());
it("retains background watches across activation and limits focus refresh to the active tab", async () => {
  vi.useFakeTimers();
  const refresh = vi.fn(() => true);
  const { rerender, unmount } = renderHook(
    ({ active }) => useRepositoryWatch(active, "/repo", refresh, true),
    { initialProps: { active: true } },
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
  refresh.mockClear();
  rerender({ active: false });
  act(() => window.dispatchEvent(new Event("focus")));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(7000);
  });
  expect(refresh).not.toHaveBeenCalled();
  expect(git.unwatch).not.toHaveBeenCalled();
  rerender({ active: true });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
  expect(refresh).toHaveBeenCalledWith("full");
  expect(git.watch).toHaveBeenCalledOnce();
  unmount();
  expect(git.unwatch).toHaveBeenCalledOnce();
});
