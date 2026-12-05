import type { DiffContext } from "./lib/git";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import DiffView from "./DiffView";
import { errorMessage, useTranslation, type LocalizedMessage } from "./i18n";
import type { Snapshot, TimelineEntry } from "./lib/git";
import { navigateButtonList } from "./lib/keyboard";
import { useRepositoryInspection } from "./useRepositoryInspection";
import OperationProgress from "./workspace/OperationProgress";

export default function RepositoryReview({
  repo,
  kind,
  incoming,
  onDirection,
  revision,
  active,
  split,
  setSplit,
  searchInput,
}: {
  repo: Snapshot;
  kind: "sync" | "reflog";
  incoming: boolean;
  onDirection: (incoming: boolean) => void;
  revision: number;
  active: boolean;
  split: boolean;
  setSplit: (value: boolean) => void;
  searchInput?: RefObject<HTMLInputElement | null>;
}) {
  const { t, dateTime } = useTranslation();
  const keyboardHelpId = useId();
  const [chosenReference, setReference] = useState("HEAD");
  const reference =
    chosenReference === "HEAD" ||
    repo.branches.some(
      (branch) => !branch.remote && `refs/heads/${branch.name}` === chosenReference,
    )
      ? chosenReference
      : "HEAD";
  const [limit, setLimit] = useState(100);
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const localFilter = useRef<HTMLInputElement>(null);
  const filterRef = searchInput ?? localFilter;
  const focusedEntry = useRef<{ element: HTMLButtonElement; scope: string } | null>(null);
  const [selected, setSelected] = useState<TimelineEntry | null>(null);
  const [page, setPage] = useState(0);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [context, setContext] = useState<DiffContext>("3");
  const [parent, setParent] = useState(1);
  useEffect(() => {
    if (chosenReference === reference) return;
    setReference(reference);
    setSelected(null);
    setLimit(100);
  }, [chosenReference, reference]);
  const available = kind === "reflog" || (!!repo.status.head && !!repo.status.upstream);
  const timeline = useRepositoryInspection(
    repo.path,
    !available ? null : kind === "sync" ? { kind, incoming, limit } : { kind, reference, limit },
    "loadingRepositoryReview",
    revision,
    active,
  );
  const entries = timeline.data?.entries;
  const needle = query.toLowerCase();
  const visibleIndexes = useMemo(
    () =>
      entries?.flatMap((item, index) =>
        !needle ||
        [
          item.message,
          item.selector,
          item.commit.subject,
          item.commit.author,
          item.commit.email,
          item.commit.id,
        ].some((value) => value?.toLowerCase().includes(needle))
          ? [index]
          : [],
      ) ?? [],
    [entries, needle],
  );
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query]);
  // Never show a selection from an older query or a replaced reference snapshot.
  const entry = entries?.find(
    (item) =>
      item.commit.id === selected?.commit.id &&
      item.selector === selected.selector &&
      item.eventDate === selected.eventDate &&
      item.message === selected.message,
  );
  const tabStop = visibleIndexes.find((index) => entries?.[index] === entry) ?? visibleIndexes[0];
  const focusScope = JSON.stringify([
    repo.path,
    kind,
    incoming,
    reference,
    query,
    active,
    available,
  ]);
  useLayoutEffect(() => {
    const focused = focusedEntry.current;
    if (!focused) return;
    if (focused.scope !== focusScope) {
      focusedEntry.current = null;
      return;
    }
    if (focused.element.isConnected) {
      if (document.activeElement !== focused.element) focusedEntry.current = null;
      return;
    }
    focusedEntry.current = null;
    // Recover only focus lost with a removed row in this same list visit.
    if (
      !active ||
      !available ||
      document.activeElement !== document.body ||
      document.querySelector("dialog[open]") ||
      filterRef.current?.closest('[hidden], [inert], [aria-hidden="true"]')
    )
      return;
    const target =
      listRef.current?.querySelector<HTMLButtonElement>('.review-entry[tabindex="0"]') ??
      filterRef.current;
    target?.focus();
  });
  // Retain feedback across unchanged refreshes, but give every selection visit
  // its own scope, including distinct reflog events that point to one commit.
  const copyEntry = entry ? selected : null;
  const copyScope = useMemo(
    () => ({ path: repo.path, kind, incoming, reference, entry: copyEntry, active }),
    [repo.path, kind, incoming, reference, copyEntry, active],
  );
  const [copyNotice, setCopyNotice] = useState<{
    scope: typeof copyScope;
    message: LocalizedMessage;
    error?: boolean;
  } | null>(null);
  const copyAttempt = useRef(0);
  useEffect(() => {
    return () => {
      copyAttempt.current += 1;
    };
  }, []);
  const diff = useRepositoryInspection(
    repo.path,
    entry
      ? {
          kind: "diff",
          id: entry.commit.id,
          options: {
            page,
            ignoreWhitespace,
            ...(context === "3" ? {} : { context }),
            ...(parent === 1 ? {} : { parent }),
          },
        }
      : null,
    "loadingRepositoryReview",
    0,
    active,
  );
  function choose(item: TimelineEntry) {
    if (entry === item) return;
    setSelected(item);
    setParent(1);
    setPage(0);
  }
  return (
    <section className="repository-review">
      <div className="repository-review-list">
        <header className="inspector-heading">
          <h2>{t(kind === "sync" ? "syncPreview" : "reflog")}</h2>
          <button
            className="plain-button"
            disabled={!available || timeline.pending}
            onClick={timeline.retry}
          >
            {t("reviewRefresh")}
          </button>
        </header>
        <p className="review-help">{t(kind === "sync" ? "syncPreviewHelp" : "reflogHelp")}</p>
        <div className="review-options">
          {kind === "sync" ? (
            <div className="segmented">
              <button
                aria-pressed={!incoming}
                onClick={() => {
                  if (!incoming) return;
                  onDirection(false);
                  setSelected(null);
                  setLimit(100);
                }}
              >
                {t("outgoing")}
              </button>
              <button
                aria-pressed={incoming}
                onClick={() => {
                  if (incoming) return;
                  onDirection(true);
                  setSelected(null);
                  setLimit(100);
                }}
              >
                {t("incoming")}
              </button>
            </div>
          ) : (
            <label>
              {t("reviewReference")}{" "}
              <select
                value={reference}
                onChange={(event) => {
                  setReference(event.target.value);
                  setSelected(null);
                  setLimit(100);
                }}
              >
                <option value="HEAD">HEAD</option>
                {repo.branches
                  .filter((branch) => !branch.remote)
                  .map((branch) => (
                    <option key={branch.name} value={`refs/heads/${branch.name}`}>
                      {branch.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
        </div>
        {timeline.data && (
          <p className="review-help">
            <code>{timeline.data.reference}</code>
          </p>
        )}
        <div className="review-filter">
          <input
            ref={filterRef}
            type="search"
            aria-label={t("filterReviewEntries")}
            placeholder={t("filterReviewEntries")}
            value={query}
            disabled={!available}
            onChange={(event) => setQuery(event.target.value)}
          />
          {entries && (
            <p role="status">
              {t("reviewEntryCount", { count: visibleIndexes.length, total: entries.length })}
            </p>
          )}
        </div>
        <OperationProgress activity={timeline.activity} />
        {!available ? (
          <p className="empty-list">{t("reviewNeedsUpstream")}</p>
        ) : (
          timeline.error && (
            <p className="empty-list" role="alert">
              {t(timeline.error.key, timeline.error.values)}
            </p>
          )
        )}
        {available && timeline.pending && !timeline.data && (
          <p className="empty-list" role="status">
            {t("working")}
          </p>
        )}
        {available && entries && (
          <div
            className="review-entry-list"
            ref={listRef}
            aria-busy={timeline.pending}
            role="group"
            aria-label={t("reviewEntries")}
            aria-describedby={keyboardHelpId}
          >
            <p id={keyboardHelpId} className="visually-hidden">
              {t("reviewEntriesKeyboardHelp")}
            </p>
            {visibleIndexes.map((index) => {
              const item = entries[index];
              return (
                <button
                  className="review-entry"
                  key={JSON.stringify([
                    item.commit.id,
                    item.selector,
                    item.eventDate,
                    item.message,
                  ])}
                  aria-pressed={entry === item}
                  tabIndex={index === tabStop ? 0 : -1}
                  onClick={() => choose(item)}
                  onFocus={(event) => {
                    focusedEntry.current = { element: event.currentTarget, scope: focusScope };
                  }}
                  onBlur={(event) => {
                    if (event.currentTarget.isConnected) focusedEntry.current = null;
                  }}
                  onKeyDown={(event) => navigateButtonList(event, ".review-entry")}
                >
                  <strong>{item.message || item.commit.subject || t("noSubject")}</strong>
                  <span>
                    {item.selector && `${item.selector} · `}
                    {item.commit.shortId} · {item.commit.author}
                  </span>
                  <time
                    title={t(item.eventDate ? "reflogEventTime" : "commitAuthorTime")}
                    dateTime={item.eventDate ?? item.commit.date}
                  >
                    {dateTime(item.eventDate ?? item.commit.date)}
                  </time>
                  {item.message && <span>{item.commit.subject || t("noSubject")}</span>}
                </button>
              );
            })}
            {!!entries.length && !visibleIndexes.length && (
              <p className="empty-list">{t("reviewNoMatches")}</p>
            )}
            {!entries.length && (
              <p className="empty-list">
                {t(
                  kind === "reflog" && reference === "HEAD" && !repo.status.head
                    ? "reviewUnbornHead"
                    : "reviewEmpty",
                )}
              </p>
            )}
            {timeline.data?.hasMore &&
              (limit < 2000 ? (
                <button
                  className="plain-button"
                  disabled={timeline.pending}
                  onClick={() => setLimit((value) => Math.min(2000, value + 100))}
                >
                  {t("reviewMore")}
                </button>
              ) : (
                timeline.resolved && <p>{t("reviewLimit")}</p>
              ))}
          </div>
        )}
      </div>
      <div className="repository-review-diff">
        <OperationProgress activity={diff.activity} />
        {copyNotice?.scope === copyScope && (
          <p role={copyNotice.error ? "alert" : "status"}>
            {t(copyNotice.message.key, copyNotice.message.values)}
          </p>
        )}
        <DiffView
          embedded
          active={active}
          title={entry ? entry.commit.subject || t("noSubject") : t("reviewSelect")}
          subtitle={entry?.commit.id}
          fileTools={
            entry && (
              <button
                className="plain-button"
                onClick={async () => {
                  const attempt = ++copyAttempt.current;
                  setCopyNotice(null);
                  try {
                    await navigator.clipboard.writeText(entry.commit.id);
                    if (copyAttempt.current === attempt)
                      setCopyNotice({ scope: copyScope, message: { key: "commitShaCopied" } });
                  } catch (error) {
                    if (copyAttempt.current === attempt)
                      setCopyNotice({
                        scope: copyScope,
                        message: errorMessage(error),
                        error: true,
                      });
                  }
                }}
              >
                {t("copyCommitSha")}
              </button>
            )
          }
          diff={diff.data ?? null}
          pending={diff.pending}
          error={diff.error ?? null}
          onRetry={active ? diff.retry : undefined}
          split={split}
          setSplit={setSplit}
          selection={entry ? { kind: "commit", id: entry.commit.id } : null}
          busy={false}
          page={page}
          loadMore={() => setPage((value) => value + 1)}
          parents={entry?.commit.parents}
          parent={parent}
          setParent={(value) => {
            setParent(value);
            setPage(0);
          }}
          context={context}
          setContext={(value) => {
            setContext(value);
            setPage(0);
          }}
          ignoreWhitespace={ignoreWhitespace}
          setIgnoreWhitespace={(value) => {
            setIgnoreWhitespace(value);
            setPage(0);
          }}
        />
      </div>
    </section>
  );
}
