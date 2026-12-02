import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ConflictDrafts } from "../ConflictView";
import GitModal from "../dialogs/GitModal";
import { errorMessage, useTranslation, type LocalizedMessage } from "../i18n";

export default function ConflictDraftsView({
  drafts,
  onChange,
  active = true,
  searchInput,
}: {
  drafts: ConflictDrafts;
  onChange: () => void;
  active?: boolean;
  searchInput?: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState<string | null>(null);
  const localSearch = useRef<HTMLInputElement>(null);
  const search = searchInput ?? localSearch;
  const focusAfterDiscard = useRef(false);
  const copyAttempt = useRef(0);
  const needle = query.toLowerCase();
  const entries = [...drafts].filter(([, value]) => value.path.toLowerCase().includes(needle));
  const id = entries.some(([key]) => key === selected) ? selected : entries[0]?.[0];
  const draft = id ? drafts.get(id) : undefined;
  const copyScope = useMemo(
    () => ({ id, result: draft?.result, active }),
    [id, draft?.result, active],
  );
  const [notice, setNotice] = useState<{
    scope: typeof copyScope;
    message: LocalizedMessage;
    error: boolean;
  } | null>(null);
  useEffect(() => {
    return () => {
      copyAttempt.current += 1;
    };
  }, []);
  useLayoutEffect(() => {
    if (!discarding && focusAfterDiscard.current) {
      focusAfterDiscard.current = false;
      search.current?.focus({ preventScroll: true });
    }
  }, [discarding, search]);
  return (
    <main className="activity-view conflict-drafts-view">
      <header className="inspector-heading">
        <h2>{t("conflictDrafts")}</h2>
      </header>
      <p>{t("conflictDraftsHelp")}</p>
      <div className="activity-filters">
        <input
          ref={search}
          type="search"
          aria-label={t("filterDraftPaths")}
          placeholder={t("filterDraftPaths")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <span>{t("draftCount", { count: entries.length, total: drafts.size })}</span>
      </div>
      {draft && id ? (
        <>
          <label className="draft-select">
            {t("conflictDraftFile")}
            <select
              value={id}
              onChange={(event) => {
                setSelected(event.target.value);
                setNotice(null);
              }}
            >
              {entries.map(([key, value]) => (
                <option key={key} value={key}>
                  {value.path}
                </option>
              ))}
            </select>
          </label>
          <div className="draft-actions">
            <button
              className="plain-button"
              disabled={!active}
              onClick={async () => {
                if (!active) return;
                const attempt = ++copyAttempt.current;
                setNotice(null);
                try {
                  await navigator.clipboard.writeText(draft.result);
                  if (copyAttempt.current === attempt)
                    setNotice({ scope: copyScope, message: { key: "copied" }, error: false });
                } catch (error) {
                  if (copyAttempt.current === attempt)
                    setNotice({ scope: copyScope, message: errorMessage(error), error: true });
                }
              }}
            >
              {t("copyDraft")}
            </button>
            <button className="plain-button danger" onClick={() => setDiscarding(id)}>
              {t("discard")}
            </button>
          </div>
          <textarea
            className="draft-preview"
            aria-label={t("conflictDraftContent")}
            readOnly
            value={draft.result}
          />
        </>
      ) : (
        <p className="empty-list">{t(drafts.size ? "draftNoMatches" : "reviewEmpty")}</p>
      )}
      {notice?.scope === copyScope && (
        <p
          role={notice.error ? "alert" : "status"}
          className={notice.error ? "tool-error" : undefined}
        >
          {t(notice.message.key, notice.message.values)}
        </p>
      )}
      {discarding && (
        <GitModal title={t("discardConflictDraft")} onClose={() => setDiscarding(null)}>
          <p>{t("discardSavedDraftHelp")}</p>
          <p>{drafts.get(discarding)?.path}</p>
          <div className="modal-actions">
            <button className="plain-button" onClick={() => setDiscarding(null)}>
              {t("keepEditing")}
            </button>
            <button
              className="primary-button danger"
              onClick={() => {
                focusAfterDiscard.current = true;
                drafts.delete(discarding);
                onChange();
                setDiscarding(null);
                setNotice(null);
              }}
            >
              {t("discard")}
            </button>
          </div>
        </GitModal>
      )}
    </main>
  );
}
