import { useCallback, useRef, useState } from "react";
import { errorMessage, type LocalizedMessage } from "../i18n";
import { git } from "../lib/git";
import { messages, type MessageKey } from "../i18n/messages";
import type { WorkspaceNotice } from "./types";

export type ActivityRecord = {
  id: string;
  label: MessageKey;
  started: number;
  finished?: number;
  durationMs?: number;
  status: "activityRunning" | "activitySucceeded" | "activityFailed" | "activityCancelled";
  result?: LocalizedMessage;
};

// Redact through the last @ in HTTP(S) userinfo before truncating. Path,
// query, and fragment boundaries keep unrelated @ characters unchanged.
function boundedMessage(message: LocalizedMessage): LocalizedMessage {
  return {
    ...message,
    values:
      message.values &&
      Object.fromEntries(
        Object.entries(message.values).map(([key, value]) => [
          key,
          typeof value === "string"
            ? value.replace(/(https?:\/\/)[^\s/?#]+@/gi, "$1[redacted]@").slice(0, 4096)
            : value,
        ]),
      ),
  };
}

// Refreshes and Git actions share this gate for the lifetime of a repository tab.
export function useGitActivity(
  restoring: boolean,
  setNotice: (notice: WorkspaceNotice | null) => void,
) {
  const [records, setRecords] = useState<ActivityRecord[]>([]);
  const [working, setBusy] = useState(false);
  const [transfer, setTransfer] = useState<{
    id: string;
    kind: "fetch" | "clone" | "operation";
    label?: MessageKey;
    timerStarted: number;
    percent: number;
    ready: boolean;
    cancelling: boolean;
  } | null>(null);
  const busy = restoring || working;
  const inFlight = useRef(false);
  const activeTransfer = useRef<string | null>(null);
  const runTransfer = useCallback(
    async <T>(
      kind: "fetch" | "clone" | "operation",
      start: (id: string, progress: (percent: number) => void) => Promise<T>,
      label?: MessageKey,
    ) => {
      const id = crypto.randomUUID();
      activeTransfer.current = id;
      const started = Date.now();
      const timerStarted = performance.now();
      const entry: ActivityRecord = {
        id,
        started,
        label:
          label ??
          (kind === "fetch"
            ? "fetch"
            : kind === "clone"
              ? "cloneRepository"
              : "runningGitOperation"),
        status: "activityRunning",
      };
      setRecords((current) => [entry, ...current].slice(0, 100));
      const finish = (status: ActivityRecord["status"], result?: LocalizedMessage) => {
        // Capture completion now, before React processes queued state updates.
        // Elapsed time must not follow adjustments to the system clock.
        const finished = Date.now();
        const durationMs = Math.max(0, performance.now() - timerStarted);
        const bounded = result && boundedMessage(result);
        setRecords((current) =>
          current.map((record) =>
            record.id === id
              ? {
                  ...record,
                  status,
                  finished,
                  durationMs,
                  result: bounded,
                }
              : record,
          ),
        );
      };
      setTransfer({
        id,
        kind,
        label,
        timerStarted,
        percent: 0,
        ready: false,
        cancelling: false,
      });
      try {
        const result = await start(id, (percent) =>
          setTransfer((current) =>
            current?.id === id ? { ...current, ready: true, percent } : current,
          ),
        );
        finish(
          "activitySucceeded",
          typeof result === "string" && Object.hasOwn(messages, result)
            ? { key: result as MessageKey }
            : undefined,
        );
        return result;
      } catch (error) {
        const message = errorMessage(error);
        finish(
          message.key === "transferCancelled" || message.key === "operationInterrupted"
            ? "activityCancelled"
            : "activityFailed",
          message,
        );
        throw error;
      } finally {
        if (activeTransfer.current === id) activeTransfer.current = null;
        setTransfer((current) => (current?.id === id ? null : current));
      }
    },
    [],
  );

  function cancelTransfer() {
    if (!transfer || activeTransfer.current !== transfer.id || transfer.cancelling) return;
    setTransfer({ ...transfer, cancelling: true });
    void git.cancelTransfer(transfer.id).catch((error: unknown) => {
      // A completed or superseded operation must not overwrite a newer view
      // through its notice callback, even if the cancel IPC reply arrives late.
      if (activeTransfer.current !== transfer.id) return;
      setNotice({ message: errorMessage(error), error: true });
      setTransfer((current) =>
        current?.id === transfer.id ? { ...current, cancelling: false } : current,
      );
    });
  }

  return {
    busy,
    inFlight,
    setBusy,
    transfer,
    runTransfer,
    cancelTransfer,
    records,
    clearRecords: () =>
      setRecords((current) => current.filter((record) => record.status === "activityRunning")),
  };
}
export type GitActivity = ReturnType<typeof useGitActivity>;
