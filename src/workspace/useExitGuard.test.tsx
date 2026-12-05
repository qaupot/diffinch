import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useExitGuard } from "./useExitGuard";

const { appExit, listen, stop, events } = vi.hoisted(() => ({
  appExit: vi.fn(),
  listen: vi.fn(),
  stop: vi.fn(),
  events: new Map<string, () => void>(),
}));
vi.mock("../lib/git", () => ({ native: true, git: { appExit } }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
beforeEach(() => {
  events.clear();
  appExit.mockResolvedValue(undefined);
  listen.mockImplementation(async (name, listener) => {
    events.set(name, listener);
    return stop;
  });
});
it("arms native interception after the listener is ready and confirms a clean exit", async () => {
  const { unmount } = renderHook(() => useExitGuard(vi.fn()));
  await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "enable" }));
  act(() => events.get("request-exit")!());
  await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "confirm" }));
  unmount();
  expect(stop).toHaveBeenCalledOnce();
});
it("protects edits in inactive tabs during native quit, cancels, then confirms explicitly", async () => {
  const closeTab = vi.fn();
  const { result } = renderHook(() => useExitGuard(closeTab));
  await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "enable" }));
  act(() => {
    result.current.report("/inactive", true);
    events.get("request-exit")!();
  });
  expect(result.current.target).toEqual({ kind: "app" });
  expect(appExit).not.toHaveBeenCalledWith({ kind: "confirm" });
  act(() => result.current.cancel());
  expect(result.current.target).toBeNull();
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  act(() => events.get("request-exit")!());
  await act(async () => result.current.confirm());
  expect(appExit).toHaveBeenCalledWith({ kind: "confirm" });
  expect(closeTab).not.toHaveBeenCalled();
});
it("protects tab edits until discarded or cleared and reports listener failure", async () => {
  listen.mockRejectedValueOnce(new Error("unavailable"));
  const closeTab = vi.fn();
  const { result } = renderHook(() => useExitGuard(closeTab));
  await waitFor(() => expect(result.current.error?.key).toBe("exitGuardFailed"));
  expect(appExit).not.toHaveBeenCalled();
  act(() => {
    result.current.report("/repo", true);
    result.current.closeTab("/repo");
  });
  expect(closeTab).not.toHaveBeenCalled();
  act(() => result.current.confirm());
  expect(closeTab).toHaveBeenCalledExactlyOnceWith("/repo");
  act(() => {
    result.current.report("/other", true);
    result.current.report("/other", false);
    result.current.closeTab("/other");
  });
  expect(closeTab).toHaveBeenLastCalledWith("/other");
});

it("keeps confirmed exit latched through repeated events and avoids a second unload prompt", async () => {
  const { result } = renderHook(() => useExitGuard(vi.fn()));
  await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "enable" }));
  act(() => {
    result.current.report("/repo", true);
    events.get("request-exit")!();
  });
  await act(async () => result.current.confirm());
  act(() => events.get("request-exit")!());
  expect(appExit.mock.calls.filter(([request]) => request.kind === "confirm")).toHaveLength(1);
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(false);
});
it("restores protection if the exit command fails", async () => {
  const { result } = renderHook(() => useExitGuard(vi.fn()));
  await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "enable" }));
  appExit.mockRejectedValueOnce(new Error("exit failed"));
  act(() => {
    result.current.report("/repo", true);
    events.get("request-exit")!();
  });
  await act(async () => result.current.confirm());
  expect(result.current.error).not.toBeNull();
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  await act(async () => result.current.confirm());
  expect(appExit.mock.calls.filter(([request]) => request.kind === "confirm")).toHaveLength(2);
});
it("retains drafts when a removed worktree would close a tab, then performs its cleanup on confirmation", () => {
  const normalClose = vi.fn();
  const forgetWorktree = vi.fn();
  const { result } = renderHook(() => useExitGuard(normalClose));
  act(() => {
    result.current.report("/removed", true);
    result.current.closeTab("/removed", forgetWorktree);
  });
  act(() => result.current.cancel());
  expect(forgetWorktree).not.toHaveBeenCalled();
  act(() => result.current.closeTab("/removed", forgetWorktree));
  act(() => result.current.confirm());
  expect(forgetWorktree).toHaveBeenCalledExactlyOnceWith("/removed");
  expect(normalClose).not.toHaveBeenCalled();
});

it("keeps a running tab open and reveals it without blocking closure of another tab", () => {
  const closeTab = vi.fn();
  const revealOperation = vi.fn();
  const { result } = renderHook(() => useExitGuard(closeTab, revealOperation));
  act(() => {
    result.current.reportOperation("/running", true);
    result.current.closeTab("/other");
    result.current.closeTab("/running");
  });
  expect(closeTab).toHaveBeenCalledExactlyOnceWith("/other");
  expect(revealOperation).toHaveBeenCalledExactlyOnceWith("/running");
  expect(result.current.target).toBeNull();
  expect(result.current.error?.key).toBe("closeOperationRunning");
  act(() => result.current.reportOperation("/other", false));
  expect(result.current.error?.key).toBe("closeOperationRunning");
  act(() => result.current.reportOperation("/running", false));
  expect(result.current.error).toBeNull();
  act(() => result.current.closeTab("/running"));
  expect(closeTab).toHaveBeenLastCalledWith("/running");
});

it.each(["/inactive", ""])(
  "protects running operations at %j during quit until they finish",
  async (path) => {
    const revealOperation = vi.fn();
    const { result } = renderHook(() => useExitGuard(vi.fn(), revealOperation));
    await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "enable" }));
    act(() => {
      result.current.reportOperation(path, true);
      events.get("request-exit")!();
    });
    expect(appExit).not.toHaveBeenCalledWith({ kind: "confirm" });
    expect(revealOperation).toHaveBeenCalledWith(path);
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    act(() => result.current.reportOperation(path, false));
    expect(result.current.error).toBeNull();
    expect(appExit).not.toHaveBeenCalledWith({ kind: "confirm" });
    act(() => events.get("request-exit")!());
    await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "confirm" }));
  },
);

it.each(["tab", "app"] as const)(
  "rechecks running work before confirming a dirty %s close and retains its draft protection",
  async (target) => {
    const closeTab = vi.fn();
    const { result } = renderHook(() => useExitGuard(closeTab));
    await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "enable" }));
    const requestClose = () =>
      target === "tab" ? result.current.closeTab("/repo") : events.get("request-exit")!();
    act(() => {
      result.current.report("/repo", true);
      requestClose();
    });
    expect(result.current.target?.kind).toBe(target);
    act(() => result.current.reportOperation("/repo", true));
    await act(async () => result.current.confirm());
    expect(result.current.target).toBeNull();
    expect(result.current.error?.key).toBe("closeOperationRunning");
    expect(closeTab).not.toHaveBeenCalled();
    expect(appExit).not.toHaveBeenCalledWith({ kind: "confirm" });
    act(() => {
      result.current.reportOperation("/repo", false);
      requestClose();
    });
    expect(result.current.target?.kind).toBe(target);
    await act(async () => result.current.confirm());
    if (target === "tab") expect(closeTab).toHaveBeenCalledExactlyOnceWith("/repo");
    else expect(appExit).toHaveBeenCalledWith({ kind: "confirm" });
  },
);

it.each([true, false])(
  "waits for pending preferences before exit even if saving fails (success=%s)",
  async (success) => {
    const { preferences } = await import("../lib/preferences");
    let finish!: () => void;
    const pending = new Promise<void>((resolve, reject) => {
      finish = () => (success ? resolve() : reject(new Error("disk")));
    });
    const flush = vi.spyOn(preferences, "flush").mockReturnValueOnce(pending);
    renderHook(() => useExitGuard(vi.fn()));
    await waitFor(() => expect(appExit).toHaveBeenCalledWith({ kind: "enable" }));
    act(() => events.get("request-exit")!());
    expect(flush).toHaveBeenCalledOnce();
    expect(appExit).not.toHaveBeenCalledWith({ kind: "confirm" });
    await act(async () => finish());
    expect(appExit).toHaveBeenCalledWith({ kind: "confirm" });
    flush.mockRestore();
  },
);
