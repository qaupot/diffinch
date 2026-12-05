import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { errorMessage, type LocalizedMessage } from "../i18n";
import { git, native } from "../lib/git";
import { preferences } from "../lib/preferences";

type CloseTarget = { kind: "tab"; path: string } | { kind: "app" };

export function useExitGuard(
  closeTab: (path: string) => void,
  revealOperation?: (path: string) => void,
) {
  const dirty = useRef(new Set<string>());
  const running = useRef(new Set<string>());
  const exiting = useRef(false);
  const pendingClose = useRef<(() => void) | null>(null);
  const [target, setTarget] = useState<CloseTarget | null>(null);
  const [error, setError] = useState<LocalizedMessage | null>(null);
  const report = useCallback((path: string, unsaved: boolean) => {
    if (unsaved) dirty.current.add(path);
    else dirty.current.delete(path);
  }, []);
  const reportOperation = useCallback((path: string, active: boolean) => {
    if (active) running.current.add(path);
    else {
      running.current.delete(path);
      setError((current) =>
        current?.key === "closeOperationRunning" && current.values?.path === path ? null : current,
      );
    }
  }, []);
  const blockRunningOperation = useCallback(
    (path?: string) => {
      const blocked = path === undefined ? running.current.values().next().value : path;
      if (blocked === undefined || !running.current.has(blocked)) return false;
      pendingClose.current = null;
      setTarget(null);
      setError({ key: "closeOperationRunning", values: { path: blocked } });
      revealOperation?.(blocked);
      return true;
    },
    [revealOperation],
  );
  async function exit() {
    if (exiting.current || blockRunningOperation()) return;
    exiting.current = true;
    try {
      await preferences.flush().catch(() => {});
      if (blockRunningOperation()) {
        exiting.current = false;
        return;
      }
      await git.appExit({ kind: "confirm" });
    } catch (error) {
      exiting.current = false;
      setError(errorMessage(error));
    }
  }
  const requestExit = useEffectEvent(() => {
    if (exiting.current || blockRunningOperation()) return;
    if (dirty.current.size) setTarget({ kind: "app" });
    else void exit();
  });
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!exiting.current && (dirty.current.size || running.current.size)) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    let disposed = false;
    let unlisten: (() => void) | undefined;
    if (native) {
      void listen("request-exit", () => {
        if (!disposed) requestExit();
      })
        .then(async (stop) => {
          if (disposed) {
            stop();
            return;
          }
          unlisten = stop;
          // Native interception starts only once a receiver is installed.
          await git.appExit({ kind: "enable" });
        })
        .catch(() => {
          if (!disposed) setError({ key: "exitGuardFailed" });
        });
    }
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("beforeunload", warn);
    };
  }, []);
  const requestCloseTab = useCallback(
    (path: string, close = closeTab) => {
      if (blockRunningOperation(path)) return;
      if (dirty.current.has(path)) {
        pendingClose.current = () => close(path);
        setTarget({ kind: "tab", path });
      } else close(path);
    },
    [blockRunningOperation, closeTab],
  );
  return {
    target,
    error,
    report,
    reportOperation,
    dismissError: () => setError(null),
    cancel: () => {
      pendingClose.current = null;
      setTarget(null);
    },
    closeTab: requestCloseTab,
    confirm: () => {
      if (!target) return;
      if (target.kind === "app") {
        void exit();
        return;
      }
      if (blockRunningOperation(target.path)) return;
      dirty.current.delete(target.path);
      pendingClose.current?.();
      pendingClose.current = null;
      setTarget(null);
    },
  };
}
