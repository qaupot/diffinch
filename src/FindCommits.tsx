import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { errorMessage, useTranslation, type LocalizedMessage } from "./i18n";
import { ArrowDown, ArrowUp, Copy, GitCommitHorizontal, RefreshCw, Search, X } from "./icons";
import { commitAuthor } from "./lib/commits";
import type { SearchCommit, Snapshot } from "./lib/git";
import { isComposing } from "./lib/keyboard";
import { useCommitSearch } from "./useCommitSearch";

export default function FindCommits({
  id,
  repo,
  request,
  searchInput,
  selected,
  onSelect,
  onCopyCommit,
  initialQuery = "",
  active = true,
}: {
  id: string;
  repo: Snapshot;
  request: number;
  searchInput: RefObject<HTMLInputElement | null>;
  selected: SearchCommit | null;
  onSelect: (commit: SearchCommit | null) => void;
  onCopyCommit: (command: "copySha" | "copyMessage", commit: SearchCommit) => void;
  initialQuery?: string;
  active?: boolean;
}) {
  const { t, dateTime } = useTranslation();
  const [query, setQuery] = useState(initialQuery);
  useEffect(() => setQuery(initialQuery), [initialQuery]);
  const [matchCase, setMatchCase] = useState(false);
  const [composing, setComposing] = useState(false);
  const { result, error, pending, stopped, cancel, refresh } = useCommitSearch(
    repo,
    query,
    matchCase,
    composing,
    onSelect,
    selected,
    active,
  );
  const selectedRow = useRef<HTMLButtonElement>(null);
  const resultList = useRef<HTMLDivElement>(null);
  const focusedResult = useRef<{ element: HTMLButtonElement; scope: string } | null>(null);
  const focusScope = JSON.stringify([repo.path, query.trim(), matchCase]);
  const copyScope = useMemo(
    () => ({ focusScope, result, active, pending, error, composing }),
    [focusScope, result, active, pending, error, composing],
  );
  const copyAttempt = useRef(0);
  const [copyNotice, setCopyNotice] = useState<{
    scope: typeof copyScope;
    message: LocalizedMessage;
    error: boolean;
  } | null>(null);
  const canCopy = active && !pending && !error && !composing && !!result?.commits.length;
  const copyLabel = t("copySearchShas", { count: result?.commits.length ?? 0 });
  useEffect(
    () => () => {
      copyAttempt.current += 1;
    },
    [],
  );
  async function copyMatches() {
    if (!canCopy || !result) return;
    const attempt = ++copyAttempt.current;
    setCopyNotice(null);
    try {
      await navigator.clipboard.writeText(result.commits.map((commit) => commit.id).join("\n"));
      if (copyAttempt.current === attempt)
        setCopyNotice({
          scope: copyScope,
          message: { key: "searchShasCopied", values: { count: result.commits.length } },
          error: false,
        });
    } catch (error) {
      if (copyAttempt.current === attempt)
        setCopyNotice({ scope: copyScope, message: errorMessage(error), error: true });
    }
  }
  const tabStop =
    result?.commits.find((commit) => commit.id === selected?.id) ?? result?.commits[0];

  useLayoutEffect(() => {
    const focused = focusedResult.current;
    if (!focused) return;
    if (focused.scope !== focusScope) {
      focusedResult.current = null;
      return;
    }
    if (focused.element.isConnected) {
      if (document.activeElement !== focused.element) focusedResult.current = null;
      return;
    }
    focusedResult.current = null;
    // Removing a focused DOM node drops focus to the document. Recover only
    // that lost focus, without interrupting typing or another active control.
    if (!active || document.activeElement !== document.body) return;
    const target =
      resultList.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]') ??
      searchInput.current;
    target?.focus();
  }, [active, focusScope, result, searchInput]);

  useEffect(() => {
    searchInput.current?.focus();
    searchInput.current?.select();
  }, [request, searchInput]);
  useEffect(() => {
    selectedRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected?.id]);

  function selectMatch(index: number, focus = false) {
    const commit = result?.commits[index];
    if (!commit) return;
    onSelect(commit);
    if (focus) resultList.current?.querySelectorAll<HTMLButtonElement>("button")[index]?.focus();
  }

  function nextMatch(direction: number, focus = false, fromId = selected?.id) {
    if (!result?.commits.length) return;
    const index = result.commits.findIndex(({ id }) => id === fromId);
    const next =
      index < 0
        ? direction > 0
          ? 0
          : result.commits.length - 1
        : (index + direction + result.commits.length) % result.commits.length;
    selectMatch(next, focus);
  }

  return (
    <section id={id} className="inspector find-inspector" aria-label={t("findCommits")}>
      <div className="inspector-heading">
        <div>
          <h2>{t("findCommits")}</h2>
          <p>{t("searchRepositoryHistory")}</p>
        </div>
        <Search size={18} />
      </div>
      <div className="find-form">
        <div className="search-box">
          <Search size={15} aria-hidden="true" />
          <input
            ref={searchInput}
            value={query}
            placeholder={t("searchCommitsPlaceholder")}
            aria-label={t("findCommit")}
            aria-describedby={`${id}-search-hint`}
            onChange={(event) => setQuery(event.target.value)}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(event) => {
              if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
              if (isComposing(event.nativeEvent)) {
                if (event.key === "Enter") event.preventDefault();
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setQuery("");
              }
              if (event.key === "Enter" && result) {
                event.preventDefault();
                nextMatch(event.shiftKey ? -1 : 1);
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="icon-button"
              aria-label={t("clearSearch")}
              title={t("clearSearch")}
              onClick={() => {
                setQuery("");
                searchInput.current?.focus();
              }}
            >
              <X size={14} />
            </button>
          )}
        </div>
        <div className="find-options">
          <p id={`${id}-search-hint`} className="muted">
            {t("searchCommitsHint")}
          </p>
          <label className="check-line">
            <input
              type="checkbox"
              checked={matchCase}
              onChange={(event) => setMatchCase(event.target.checked)}
            />
            {t("matchCase")}
          </label>
        </div>
      </div>
      <div className="find-status">
        <span role="status" aria-live="polite">
          {pending
            ? t("searchingCommits")
            : stopped
              ? t("searchStopped")
              : result
                ? t(
                    result.hasMore
                      ? "searchMoreMatches"
                      : result.commits.length === 1
                        ? "oneMatch"
                        : "matches",
                    { count: result.commits.length },
                  )
                : t(error ? "searchFailed" : "searchStartHint")}
        </span>
        <div>
          {pending ? (
            <button type="button" className="plain-button" onClick={cancel}>
              {t("cancel")}
            </button>
          ) : (
            <button
              type="button"
              className="icon-button"
              aria-label={t(error || stopped ? "retrySearch" : "refreshSearch")}
              title={t(error || stopped ? "retrySearch" : "refreshSearch")}
              disabled={!active || !query.trim() || composing}
              onClick={refresh}
            >
              <RefreshCw size={14} />
            </button>
          )}
          {!!result?.commits.length && (
            <>
              <button
                type="button"
                className="icon-button"
                title={copyLabel}
                aria-label={copyLabel}
                disabled={!canCopy}
                onClick={() => void copyMatches()}
              >
                <Copy size={14} />
              </button>
              <button
                className="icon-button"
                title={t("previousMatch")}
                aria-label={t("previousMatch")}
                onClick={() => nextMatch(-1)}
              >
                <ArrowUp size={14} />
              </button>
              <button
                className="icon-button"
                title={t("nextMatch")}
                aria-label={t("nextMatch")}
                onClick={() => nextMatch(1)}
              >
                <ArrowDown size={14} />
              </button>
            </>
          )}
        </div>
      </div>
      {copyNotice?.scope === copyScope && (
        <p
          className={`find-copy-notice${copyNotice.error ? " modal-error" : ""}`}
          role={copyNotice.error ? "alert" : "status"}
        >
          {t(copyNotice.message.key, copyNotice.message.values)}
        </p>
      )}
      {error && (
        <p className="modal-error find-error" role="alert">
          {t(error.key, error.values)}
        </p>
      )}
      <div
        className="find-results"
        ref={resultList}
        role="group"
        aria-label={t("searchResults")}
        aria-describedby={`${id}-results-help`}
        aria-busy={pending}
      >
        <p id={`${id}-results-help`} className="visually-hidden">
          {t("searchResultsKeyboardHelp")}
        </p>
        {result?.commits.map((commit) => (
          <button
            type="button"
            key={commit.id}
            ref={selected?.id === commit.id ? selectedRow : undefined}
            className="find-result"
            aria-pressed={selected?.id === commit.id}
            aria-labelledby={`${id}-${commit.id}-title ${id}-${commit.id}-meta`}
            tabIndex={commit.id === tabStop?.id ? 0 : -1}
            onClick={() => onSelect(commit)}
            onFocus={(event) => {
              focusedResult.current = { element: event.currentTarget, scope: focusScope };
            }}
            onBlur={(event) => {
              if (event.currentTarget.isConnected) focusedResult.current = null;
            }}
            onKeyDown={(event) => {
              if (
                event.defaultPrevented ||
                isComposing(event.nativeEvent) ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey
              )
                return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                nextMatch(event.key === "ArrowDown" ? 1 : -1, true, commit.id);
              } else if (event.key === "Home" || event.key === "End") {
                event.preventDefault();
                selectMatch(event.key === "Home" ? 0 : result.commits.length - 1, true);
              }
            }}
          >
            <span id={`${id}-${commit.id}-title`} className="find-result-title">
              <GitCommitHorizontal size={15} />
              <strong>{commit.subject || t("noSubject")}</strong>
            </span>
            {commit.description && (
              <span className="find-result-description">{commit.description}</span>
            )}
            <span id={`${id}-${commit.id}-meta`} className="find-result-meta">
              <code>{commit.shortId}</code>
              <span className="truncate" title={commitAuthor(commit)}>
                {commitAuthor(commit)}
              </span>
              <time dateTime={commit.date}>{dateTime(commit.date)}</time>
            </span>
          </button>
        ))}
        {result && !result.commits.length && (
          <div className="graph-empty">
            <Search size={24} />
            <strong>{t("noSearchResults")}</strong>
            <p>{t("searchNoResultsHint")}</p>
          </div>
        )}
      </div>
      {selected && (
        <section className="commit-message" aria-label={t("commitDescription")}>
          <div className="commit-message-actions">
            <button
              type="button"
              className="plain-button"
              disabled={!active}
              onClick={() => onCopyCommit("copySha", selected)}
            >
              <Copy size={13} aria-hidden="true" />
              {t("copyCommitSha")}
            </button>
            <button
              type="button"
              className="plain-button"
              disabled={!active || !repo.path}
              onClick={() => onCopyCommit("copyMessage", selected)}
            >
              <Copy size={13} aria-hidden="true" />
              {t("copyCommitMessage")}
            </button>
          </div>
          <strong>{selected.subject || t("noSubject")}</strong>
          <code>{selected.id}</code>
          <span>
            {selected.author}
            {selected.email && ` <${selected.email}>`}
          </span>
          {selected.references && <span className="muted">{selected.references}</span>}
          {selected.description && <p>{selected.description}</p>}
        </section>
      )}
    </section>
  );
}
