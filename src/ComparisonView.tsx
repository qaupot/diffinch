import type { DiffContext } from "./lib/git";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import DiffView from "./DiffView";
import { errorMessage, useTranslation, type LocalizedMessage } from "./i18n";
import { Copy } from "./icons";
import { basename, git, type Comparison, type Diff, type Snapshot } from "./lib/git";
import { useVirtualRows } from "./lib/virtual";
import { isComposing, listNavigationIndex } from "./lib/keyboard";

export default function ComparisonView({
  repo,
  split,
  setSplit,
  revision,
  active = true,
  searchInput,
}: {
  repo: Snapshot;
  split: boolean;
  setSplit: (split: boolean) => void;
  revision: number;
  active?: boolean;
  searchInput?: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useTranslation();
  const refsId = useId();
  const filesHelpId = useId();
  const localFileFilter = useRef<HTMLInputElement>(null);
  const fileFilter = searchInput ?? localFileFilter;
  const [base, setBase] = useState(repo.status.upstream ?? "");
  const [target, setTarget] = useState("HEAD");
  const [fromMergeBase, setFromMergeBase] = useState(true);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [compareError, setCompareError] = useState<LocalizedMessage | null>(null);
  const [comparing, setComparing] = useState(false);
  const comparisonRun = useRef<AbortController | null>(null);
  const cancelComparison = useCallback(() => {
    comparisonRun.current?.abort();
    comparisonRun.current = null;
    setComparing(false);
  }, []);
  useEffect(() => {
    if (!active) cancelComparison();
    return () => {
      comparisonRun.current?.abort();
      comparisonRun.current = null;
    };
  }, [active, cancelComparison]);
  const [selected, setSelected] = useState(0);
  const [fileQuery, setFileQuery] = useState("");
  const copyScope = useMemo(
    () => ({ comparison, fileQuery, comparing, active }),
    [comparison, fileQuery, comparing, active],
  );
  const copyAttempt = useRef(0);
  const [copyNotice, setCopyNotice] = useState<{
    scope: typeof copyScope;
    message: LocalizedMessage;
    error: boolean;
  } | null>(null);
  useEffect(() => {
    return () => {
      copyAttempt.current += 1;
    };
  }, []);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [context, setContext] = useState<DiffContext>("3");
  const [page, setPage] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    visit: typeof visit;
    diff: Diff | null;
    error: LocalizedMessage | null;
    key: string;
    selection: string;
    revision: number;
  } | null>(null);
  const files = comparison?.files ?? [];
  const current = files[selected];
  const visibleIndexes = useMemo(() => {
    const needle = fileQuery.toLowerCase();
    return (comparison?.files ?? []).flatMap((file, index) =>
      file.path.toLowerCase().includes(needle) || file.originalPath?.toLowerCase().includes(needle)
        ? [index]
        : [],
    );
  }, [comparison, fileQuery]);
  const canCopyPaths = active && !comparing && visibleIndexes.length > 0;
  const copyPathsLabel = t("copyComparisonPaths", { count: visibleIndexes.length });
  async function copyPaths() {
    if (!canCopyPaths) return;
    const attempt = ++copyAttempt.current;
    setCopyNotice(null);
    try {
      await navigator.clipboard.writeText(
        visibleIndexes.map((index) => files[index].path).join("\n"),
      );
      if (copyAttempt.current === attempt)
        setCopyNotice({
          scope: copyScope,
          message: { key: "selectedPathsCopied", values: { count: visibleIndexes.length } },
          error: false,
        });
    } catch (error) {
      if (copyAttempt.current === attempt)
        setCopyNotice({ scope: copyScope, message: errorMessage(error), error: true });
    }
  }
  const rows = useVirtualRows(visibleIndexes.length, 36);
  const { ref: fileScroll, measure: measureFiles } = rows;
  const focusRow = useRef<{ indexes: number[]; index: number } | null>(null);
  const fileFocusScope = useMemo(
    () => ({ path: repo.path, comparison, fileQuery, active, comparing }),
    [repo.path, comparison, fileQuery, active, comparing],
  );
  const focusedFile = useRef<{
    element: HTMLButtonElement;
    scope: typeof fileFocusScope;
  } | null>(null);
  const [fileFocus, setFileFocus] = useState<{
    index: number;
    scope: typeof fileFocusScope;
  } | null>(null);
  const renderedIndexes = visibleIndexes.slice(rows.start, rows.end);
  const viewportIndexes = visibleIndexes.slice(
    rows.firstVisible,
    rows.firstVisible + rows.pageSize,
  );
  const preferredIndex = fileFocus?.scope === fileFocusScope ? fileFocus.index : selected;
  const fileTabStop = viewportIndexes.includes(preferredIndex)
    ? preferredIndex
    : viewportIndexes.includes(selected)
      ? selected
      : visibleIndexes[rows.firstVisible];
  useLayoutEffect(() => {
    fileScroll.current?.scrollTo(0, 0);
    measureFiles();
  }, [fileQuery, comparison, fileScroll, measureFiles]);
  useLayoutEffect(() => {
    const pending = focusRow.current;
    if (!pending) return;
    if (!active || pending.indexes !== visibleIndexes) {
      focusRow.current = null;
      return;
    }
    const button = rows.ref.current?.querySelector<HTMLButtonElement>(
      `[data-comparison-index="${pending.index}"]`,
    );
    if (button) {
      button.focus({ preventScroll: true });
      focusRow.current = null;
    }
  });
  useLayoutEffect(() => {
    const focused = focusedFile.current;
    if (!focused) return;
    if (focused.scope !== fileFocusScope) {
      focusedFile.current = null;
      return;
    }
    if (focused.element.isConnected) {
      if (document.activeElement !== focused.element) focusedFile.current = null;
      return;
    }
    focusedFile.current = null;
    if (
      !active ||
      comparing ||
      document.activeElement !== document.body ||
      document.querySelector("dialog[open]") ||
      fileScroll.current?.closest('[hidden], [inert], [aria-hidden="true"]')
    )
      return;
    const target =
      fileScroll.current?.querySelector<HTMLButtonElement>('.compare-file[tabindex="0"]') ??
      fileFilter.current;
    // Scrolling can remove a row without choosing another file to inspect.
    target?.focus({ preventScroll: true });
  });
  function handleFileKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      isComposing(event.nativeEvent)
    )
      return;
    const pageSize = Math.max(
      1,
      Math.floor((rows.ref.current?.clientHeight ?? 0) / rows.rowHeight),
    );
    const next = listNavigationIndex(event.key, index, visibleIndexes.length, pageSize);
    if (next === null) return;
    event.preventDefault();
    focusRow.current = { indexes: visibleIndexes, index: next };
    rows.reveal(next);
    const button = rows.ref.current?.querySelector<HTMLButtonElement>(
      `[data-comparison-index="${next}"]`,
    );
    if (button) {
      button.focus({ preventScroll: true });
      focusRow.current = null;
    }
    if (selected !== visibleIndexes[next]) {
      setSelected(visibleIndexes[next]);
      setPage(0);
    }
  }
  const selectionKey = JSON.stringify([
    repo.path,
    comparison?.base,
    comparison?.target,
    current?.id,
    ignoreWhitespace,
    context,
  ]);
  const key = JSON.stringify([selectionKey, page, attempt]);
  // Failed reads are pending again on resume; successful previews keep the
  // existing text/image cache rules across those same transitions.
  const visit = useMemo(
    () => ({ key, revision, active, comparing }),
    [key, revision, active, comparing],
  );
  const display =
    loaded?.key === key &&
    (loaded.error
      ? loaded.revision === revision && loaded.visit === visit
      : !loaded.diff?.images?.length || loaded.revision === revision)
      ? loaded
      : null;
  const entry = current?.id;
  const path = repo.path;
  const cached = useEffectEvent(() => loaded);

  useEffect(() => {
    if (!active || comparing || !comparison || !entry) return;
    const previous = cached();
    if (
      previous?.key === key &&
      previous.diff &&
      !previous.error &&
      (!previous.diff.images?.length || previous.revision === revision)
    )
      return;
    const controller = new AbortController();
    const { signal } = controller;
    git
      .compareFile(
        path,
        comparison,
        entry,
        {
          page,
          ignoreWhitespace,
          ...(context === "3" ? {} : { context }),
        },
        signal,
      )
      .then(
        (diff) => {
          if (!signal.aborted)
            setLoaded({ visit, diff, error: null, key, selection: selectionKey, revision });
        },
        (error: unknown) => {
          if (!signal.aborted)
            setLoaded((previous) => ({
              visit,
              diff: previous?.selection === selectionKey ? previous.diff : null,
              error: errorMessage(error),
              key,
              selection: selectionKey,
              revision,
            }));
        },
      );
    return () => {
      controller.abort();
    };
  }, [
    active,
    visit,
    comparing,
    comparison,
    entry,
    path,
    page,
    ignoreWhitespace,
    context,
    key,
    selectionKey,
    revision,
  ]);

  async function compare(event: FormEvent) {
    event.preventDefault();
    if (!active || !base.trim() || !target.trim() || comparisonRun.current) return;
    const controller = new AbortController();
    comparisonRun.current = controller;
    setComparing(true);
    setCompareError(null);
    try {
      const next = await git.compare(
        path,
        base.trim(),
        target.trim(),
        fromMergeBase,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setComparison(next);
      setSelected(0);
      setPage(0);
      setLoaded(null);
      rows.ref.current?.scrollTo(0, 0);
    } catch (error) {
      if (!controller.signal.aborted) setCompareError(errorMessage(error));
    } finally {
      if (comparisonRun.current === controller) {
        comparisonRun.current = null;
        setComparing(false);
      }
    }
  }

  return (
    <div className="comparison">
      <form className="compare-form" onSubmit={compare}>
        <label>
          {t("compareBase")}
          <input
            list={refsId}
            required
            value={base}
            onChange={(event) => setBase(event.target.value)}
          />
        </label>
        <label>
          {t("compareTarget")}
          <input
            list={refsId}
            required
            value={target}
            onChange={(event) => setTarget(event.target.value)}
          />
        </label>
        <datalist id={refsId}>
          <option value="HEAD" />
          {repo.branches.map((branch) => (
            <option
              key={branch.name + branch.remote}
              value={`refs/${branch.remote ? "remotes" : "heads"}/${branch.name}`}
            />
          ))}
          {repo.tags.map((tag) => (
            <option key={tag.name} value={`refs/tags/${tag.name}`} />
          ))}
        </datalist>
        <label className="check-line">
          <input
            type="checkbox"
            checked={fromMergeBase}
            onChange={(event) => setFromMergeBase(event.target.checked)}
          />
          {t("compareMergeBase")}
        </label>
        <button className="primary-button" disabled={comparing || !base.trim() || !target.trim()}>
          {t(comparing ? "working" : "compare")}
        </button>
        {comparing && (
          <button type="button" className="plain-button" onClick={cancelComparison}>
            {t("cancel")}
          </button>
        )}
      </form>
      {compareError && (
        <p className="compare-error" role="alert">
          {t(compareError.key, compareError.values)}
        </p>
      )}
      {comparison && (
        <p className="compare-summary">
          <code>
            {comparison.base.slice(0, 12)} → {comparison.target.slice(0, 12)}
          </code>
          <span>
            {t(files.length === 1 ? "oneFileChanged" : "filesChanged", { count: files.length })}
          </span>
        </p>
      )}
      <div className="comparison-panes">
        <aside className="comparison-file-list" aria-label={t("comparisonFiles")}>
          {comparison && (
            <div className="comparison-file-filter">
              <input
                ref={fileFilter}
                type="search"
                aria-label={t("filterComparisonFiles")}
                placeholder={t("filterComparisonFiles")}
                value={fileQuery}
                onChange={(event) => setFileQuery(event.target.value)}
              />
              <div className="comparison-file-filter-summary">
                <span className="muted" role="status">
                  {t("comparisonFileCount", { count: visibleIndexes.length, total: files.length })}
                </span>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={copyPathsLabel}
                  title={copyPathsLabel}
                  disabled={!canCopyPaths}
                  onClick={() => void copyPaths()}
                >
                  <Copy size={14} />
                </button>
              </div>
              {copyNotice?.scope === copyScope && (
                <p
                  className={copyNotice.error ? "negative" : "muted"}
                  role={copyNotice.error ? "alert" : "status"}
                >
                  {t(copyNotice.message.key, copyNotice.message.values)}
                </p>
              )}
            </div>
          )}
          <div
            className="compare-files"
            ref={rows.ref}
            onScroll={rows.measure}
            aria-busy={comparing}
            role="group"
            aria-label={t("comparisonFiles")}
            aria-describedby={filesHelpId}
          >
            <p id={filesHelpId} className="visually-hidden">
              {t("comparisonFilesKeyboardHelp")}
            </p>
            {comparison && !visibleIndexes.length && (
              <p className="empty-list">
                {t(files.length ? "noMatchingFiles" : "emptyComparison")}
              </p>
            )}
            <div style={{ height: rows.before }} aria-hidden="true" />
            {renderedIndexes.map((originalIndex, offset) => {
              const file = files[originalIndex];
              const index = rows.start + offset;
              return (
                <button
                  data-virtual-row
                  data-comparison-index={index}
                  className="compare-file"
                  key={file.id}
                  aria-pressed={selected === originalIndex}
                  tabIndex={originalIndex === fileTabStop ? 0 : -1}
                  title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}
                  onFocus={(event) => {
                    focusedFile.current = { element: event.currentTarget, scope: fileFocusScope };
                    setFileFocus((current) =>
                      current?.scope === fileFocusScope && current.index === originalIndex
                        ? current
                        : { index: originalIndex, scope: fileFocusScope },
                    );
                  }}
                  onBlur={(event) => {
                    if (event.currentTarget.isConnected) focusedFile.current = null;
                  }}
                  onKeyDown={(event) => handleFileKey(event, index)}
                  onClick={(event) => {
                    focusRow.current = null;
                    event.currentTarget.focus({ preventScroll: true });
                    if (selected !== originalIndex) {
                      setSelected(originalIndex);
                      setPage(0);
                    }
                  }}
                >
                  <span className="truncate">{file.path}</span>
                  {file.additions === null || file.deletions === null ? (
                    <small>{t("binaryFile")}</small>
                  ) : (
                    <>
                      <small className="positive">+{file.additions}</small>
                      <small className="negative">−{file.deletions}</small>
                    </>
                  )}
                </button>
              );
            })}
            <div style={{ height: rows.after }} aria-hidden="true" />
          </div>
        </aside>
        <DiffView
          embedded
          active={active}
          title={current ? basename(current.path) : t("compare")}
          subtitle={
            current?.originalPath ? `${current.originalPath} → ${current.path}` : current?.path
          }
          diff={loaded?.selection === selectionKey ? loaded.diff : null}
          error={display?.error ?? null}
          onRetry={active ? () => setAttempt((value) => value + 1) : undefined}
          pending={!!current && !display}
          busy={comparing}
          selection={current ? { kind: "commit", id: current.id } : null}
          split={split}
          setSplit={setSplit}
          page={page}
          loadMore={() => setPage((page) => page + 1)}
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
    </div>
  );
}
