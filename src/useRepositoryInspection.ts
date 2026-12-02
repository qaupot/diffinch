import { useCallback, useEffect, useMemo, useState } from "react";
import { errorMessage, type LocalizedMessage } from "./i18n";
import type { MessageKey } from "./i18n/messages";
import { git, type RepositoryInspectionRequest, type RepositoryInspectionResult } from "./lib/git";
import { useGitActivity } from "./workspace/useGitActivity";

export function useRepositoryInspection<K extends RepositoryInspectionRequest["kind"]>(
  path: string,
  request: Extract<RepositoryInspectionRequest, { kind: K }> | null,
  label: MessageKey = "loadingRepositoryReview",
  revision = 0,
  enabled = true,
) {
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify({ path, request, attempt, revision });
  // A repeated request after reactivation still needs a fresh result before
  // callers can enable actions, including the render before effects run.
  const visit = useMemo(() => ({ key, enabled, label }), [key, enabled, label]);
  const inspection: RepositoryInspectionRequest | null = request;
  const timeline = inspection?.kind === "sync" || inspection?.kind === "reflog";
  const paged = timeline || inspection?.kind === "diff";
  const retain = paged || inspection?.kind === "tools";
  // Keep previews and tool forms visible during pagination or retry, but never
  // across a changed target, diff option, repository, or state revision.
  const scope = JSON.stringify({
    path,
    request: timeline
      ? { ...inspection, limit: undefined }
      : inspection?.kind === "diff"
        ? { ...inspection, options: { ...inspection.options, page: undefined } }
        : inspection,
    revision,
    attempt: retain ? undefined : attempt,
  });
  const [loaded, setLoaded] = useState<{
    visit: typeof visit;
    scope: string;
    result?: RepositoryInspectionResult;
    error?: LocalizedMessage;
    pending?: boolean;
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
    const query = (JSON.parse(key) as { request: RepositoryInspectionRequest | null }).request;
    if (!enabled || !query) return;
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
        return git.inspectRepository(path, query, operationId, (percent) => {
          ready = true;
          if (active) progress(percent);
          else cancel();
        });
      },
      label,
    )
      .then((result) => {
        id = undefined;
        if (active) setLoaded({ visit, scope, result });
      })
      .catch((error: unknown) => {
        id = undefined;
        if (active) reportError(errorMessage(error));
      });
    return () => {
      active = false;
      cancel();
    };
  }, [enabled, path, key, visit, scope, label, runTransfer, reportError]);
  const current = loaded?.visit === visit ? loaded : null;
  const retained = loaded?.scope === scope ? loaded.result : undefined;
  return {
    data: (retained?.kind === request?.kind ? retained?.data : undefined) as
      Extract<RepositoryInspectionResult, { kind: K }>["data"] | undefined,
    error: current?.error,
    resolved: !!current?.result && !current.error && !current.pending,
    pending: enabled && !!request && (!current || !!current.pending),
    retry: () => setAttempt((value) => value + 1),
    activity,
  };
}
