import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage, type LocalizedMessage } from "./i18n";
import type { MessageKey } from "./i18n/messages";
import { git, type FileInspectionRequest, type FileInspectionResult } from "./lib/git";
import { useGitActivity } from "./workspace/useGitActivity";

export function useFileInspection<K extends FileInspectionRequest["kind"]>(
  path: string,
  request: Extract<FileInspectionRequest, { kind: K }> | null,
  label: MessageKey = "loadingFileHistory",
  enabled = true,
  visible?: boolean,
) {
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify({ path, request, attempt });
  // Hide/reveal may reuse an immutable preview, but reactivation and changed
  // requests must invalidate success before any effects or child controls run.
  const requestVisit = useMemo(() => ({ key, enabled }), [key, enabled]);
  const visit = useMemo(() => ({ requestVisit, visible, label }), [requestVisit, visible, label]);
  const inspection: FileInspectionRequest | null = request;
  // Growing previews and blame pagination retain the last successful view.
  // File, revision, and repository changes still invalidate every retained row.
  const paged =
    inspection?.kind === "history" || inspection?.kind === "blame" || inspection?.kind === "diff";
  const scope = JSON.stringify({
    path,
    request:
      inspection?.kind === "history"
        ? { ...inspection, limit: undefined }
        : inspection?.kind === "blame"
          ? { ...inspection, page: undefined }
          : inspection?.kind === "diff"
            ? { ...inspection, options: { ...inspection.options, page: undefined } }
            : inspection,
    attempt: paged ? undefined : attempt,
  });
  const [loaded, setLoaded] = useState<{
    visit: typeof visit;
    scope: string;
    result?: FileInspectionResult;
    error?: LocalizedMessage;
    pending?: boolean;
    reusable?: boolean;
  } | null>(null);
  // Explicit visibility retains a completed immutable preview across mode changes.
  // Deactivating the workspace still invalidates it, as do retries and new requests.
  const completed = useRef<{
    requestVisit: typeof requestVisit;
    result: FileInspectionResult;
  } | null>(null);
  const reportError = useCallback(
    (error: LocalizedMessage, pending = false) =>
      setLoaded((previous) => ({
        visit,
        scope,
        result: previous?.scope === scope ? previous.result : undefined,
        error,
        pending,
      })),
    [visit, scope],
  );
  const activity = useGitActivity(false, (notice) => {
    // A failed cancellation does not finish the inspection itself.
    if (notice) reportError(notice.message, true);
  });
  const { runTransfer } = activity;
  useEffect(() => {
    const query = (JSON.parse(key) as { request: FileInspectionRequest | null }).request;
    if (!enabled) {
      completed.current = null;
      return;
    }
    if (!query || visible === false) return;
    if (visible !== undefined && completed.current?.requestVisit === requestVisit) {
      setLoaded({ visit, scope, result: completed.current.result, reusable: true });
      return;
    }
    completed.current = null;
    // Reactivation can repeat an already-loaded key. Retain its data, but
    // clear the old error and mark this attempt pending until it settles.
    setLoaded((previous) => ({
      visit,
      scope,
      result: previous?.scope === scope ? previous.result : undefined,
      pending: true,
    }));
    let active = true;
    let id: string | undefined;
    let ready = false;
    const cancel = () => {
      if (id && ready) {
        void git.cancelTransfer(id).catch(() => {});
        id = undefined;
      }
    };
    void runTransfer(
      "operation",
      (operationId, progress) => {
        id = operationId;
        return git.inspectFile(path, query, operationId, (percent) => {
          ready = true;
          if (active) progress(percent);
          else cancel();
        });
      },
      label,
    )
      .then((result) => {
        id = undefined;
        if (active) {
          // Images may depend on local LFS availability; re-read them on reveal.
          const reusable =
            visible !== undefined &&
            (result.kind === "blame" || (result.kind === "diff" && !result.data.images?.length));
          if (reusable) completed.current = { requestVisit, result };
          setLoaded({ visit, scope, result, reusable });
        }
      })
      .catch((error: unknown) => {
        id = undefined;
        if (active) reportError(errorMessage(error));
      });
    return () => {
      active = false;
      cancel();
    };
  }, [enabled, visible, path, key, requestVisit, visit, scope, label, runTransfer, reportError]);
  const reusable =
    enabled &&
    visible !== undefined &&
    loaded?.reusable &&
    loaded.visit.requestVisit === requestVisit;
  const current = loaded?.visit === visit || reusable ? loaded : null;
  const retained = loaded?.scope === scope ? loaded.result : undefined;
  return {
    data: (retained?.kind === request?.kind ? retained?.data : undefined) as
      Extract<FileInspectionResult, { kind: K }>["data"] | undefined,
    error: current?.error,
    resolved: !!current?.result && !current.error && !current.pending,
    pending: enabled && visible !== false && !!request && (!current || !!current.pending),
    retry: () => setAttempt((value) => value + 1),
    activity,
  };
}
