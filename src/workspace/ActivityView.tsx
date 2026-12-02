import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { errorMessage, useTranslation, type LocalizedMessage } from "../i18n";
import type { ActivityRecord, GitActivity } from "./useGitActivity";

export default function ActivityView({
  activity,
  active = true,
  searchInput,
}: {
  activity: GitActivity;
  active?: boolean;
  searchInput?: RefObject<HTMLInputElement | null>;
}) {
  const { t, dateTime } = useTranslation();
  const [query, setQuery] = useState("");
  const [failedOnly, setFailedOnly] = useState(false);
  const copyScope = useMemo(
    () => ({ query, failedOnly, records: activity.records, t, active }),
    [query, failedOnly, activity.records, t, active],
  );
  const [notice, setNotice] = useState<{
    scope: typeof copyScope;
    message: LocalizedMessage;
    error: boolean;
  } | null>(null);
  const copyAttempt = useRef(0);
  useEffect(() => {
    return () => {
      copyAttempt.current += 1;
    };
  }, []);
  const needle = query.trim().toLocaleLowerCase();
  const records = activity.records.filter(
    (record) =>
      (!failedOnly || record.status === "activityFailed") &&
      `${t(record.label)} ${t(record.status)} ${record.result ? t(record.result.key, record.result.values) : ""}`
        .toLocaleLowerCase()
        .includes(needle),
  );
  async function copy(records: ActivityRecord[]) {
    if (!active || !records.length) return;
    const attempt = ++copyAttempt.current;
    setNotice(null);
    try {
      const text = records
        .map((record) =>
          [
            t(record.label),
            t(record.status),
            new Date(record.started).toISOString(),
            record.durationMs !== undefined
              ? t("activityDuration", {
                  seconds: Math.round(record.durationMs / 100) / 10,
                })
              : "",
            record.result ? t(record.result.key, record.result.values) : "",
          ]
            .filter(Boolean)
            .join("\n"),
        )
        .join("\n\n");
      await navigator.clipboard.writeText(text);
      if (copyAttempt.current === attempt)
        setNotice({ scope: copyScope, message: { key: "copied" }, error: false });
    } catch (error) {
      if (copyAttempt.current === attempt)
        setNotice({ scope: copyScope, message: errorMessage(error), error: true });
    }
  }
  return (
    <main className="activity-view">
      <header className="inspector-heading">
        <h2>{t("activity")}</h2>
        <button
          className="plain-button"
          onClick={() => {
            copyAttempt.current += 1;
            setNotice(null);
            activity.clearRecords();
          }}
        >
          {t("clearActivity")}
        </button>
      </header>
      <p>{t("activityHelp")}</p>
      <div className="activity-filters">
        <input
          ref={searchInput}
          type="search"
          aria-label={t("searchActivity")}
          placeholder={t("searchActivity")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <label className="check-line">
          <input
            type="checkbox"
            checked={failedOnly}
            onChange={(event) => setFailedOnly(event.target.checked)}
          />
          {t("failedActivityOnly")}
        </label>
        <span>{t("activityCount", { count: records.length, total: activity.records.length })}</span>
        <button
          type="button"
          className="plain-button"
          disabled={!active || !records.length}
          onClick={() => void copy(records)}
        >
          {t("copyVisibleActivity", { count: records.length })}
        </button>
      </div>
      {notice?.scope === copyScope && (
        <p
          role={notice.error ? "alert" : "status"}
          className={notice.error ? "tool-error" : undefined}
        >
          {t(notice.message.key, notice.message.values)}
        </p>
      )}
      <ol className="activity-records">
        {records.map((record) => (
          <li key={record.id}>
            <div>
              <strong>{t(record.label)}</strong>
              <span
                className={`activity-state ${record.status}`}
                role={record.status === "activityRunning" ? "status" : undefined}
              >
                {t(record.status)}
              </span>
              <button
                className="text-button"
                aria-label={t("copyActivityFor", { name: t(record.label) })}
                disabled={!active}
                onClick={() => void copy([record])}
              >
                {t("copyActivity")}
              </button>
            </div>
            <div className="muted">
              <time>{dateTime(new Date(record.started).toISOString())}</time>
              {record.durationMs !== undefined && (
                <span>
                  {t("activityDuration", {
                    seconds: Math.round(record.durationMs / 100) / 10,
                  })}
                </span>
              )}
            </div>
            {record.result && (
              <details>
                <summary>{t("activityDetails")}</summary>
                <pre>{t(record.result.key, record.result.values)}</pre>
              </details>
            )}
          </li>
        ))}
      </ol>
      {!records.length && (
        <p className="empty-list">
          {t(activity.records.length ? "activityNoMatches" : "activityEmpty")}
        </p>
      )}
    </main>
  );
}
