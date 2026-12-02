import { useEffect, useMemo, useState } from "react";
import { errorMessage, useTranslation, type LocalizedMessage } from "./i18n";
import { splitCommitMessage } from "./lib/commits";
import { git, type Commit } from "./lib/git";

export default function GraphCommitDescription({ path, commit }: { path: string; commit: Commit }) {
  const { t } = useTranslation();
  const { id, subject, description } = commit;
  const [attempt, setAttempt] = useState(0);
  // Full snapshots can change a commit's interpreted message without changing
  // its ID. Working-state updates keep the same commit object and cached body.
  const scope = useMemo(() => ({ path, commit, attempt }), [path, commit, attempt]);
  const [loaded, setLoaded] = useState<{
    scope: typeof scope;
    body: string | LocalizedMessage;
  } | null>(null);

  useEffect(() => {
    if (!path || description !== undefined) return;
    let current = true;
    git.commitMessage(path, id).then(
      (message) => {
        if (current) setLoaded({ scope, body: splitCommitMessage(message).description });
      },
      (error: unknown) => {
        if (current) setLoaded({ scope, body: errorMessage(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [path, id, description, scope]);

  const body = description ?? (path ? (loaded?.scope === scope ? loaded.body : null) : "");
  return (
    <section className="commit-message" aria-label={t("commitDescription")}>
      <strong>{subject || t("noSubject")}</strong>
      {body === null ? (
        <p className="muted" role="status">
          {t("loadingCommitDescription")}
        </p>
      ) : typeof body !== "string" ? (
        <>
          <p className="modal-error" role="alert">
            {t(body.key, body.values)}
          </p>
          <button
            type="button"
            className="plain-button"
            onClick={() => {
              setAttempt((value) => value + 1);
            }}
          >
            {t("retryCommitDescription")}
          </button>
        </>
      ) : body ? (
        <p>{body}</p>
      ) : (
        <p className="muted">{t("noCommitDescription")}</p>
      )}
    </section>
  );
}
