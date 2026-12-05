import type { DiffContext } from "./lib/git";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import DiffView from "./DiffView";
import { errorMessage, useTranslation, type LocalizedMessage } from "./i18n";
import { basename, type Action, type BlameLine, type FileRevision } from "./lib/git";
import { readEditor } from "./lib/external-tools";
import { isComposing, listNavigationIndex, navigateButtonList } from "./lib/keyboard";
import { useVirtualRows } from "./lib/virtual";
import { useFileInspection } from "./useFileInspection";
import OperationProgress from "./workspace/OperationProgress";

export default function FileHistoryView({
  path,
  head,
  initialFile,
  busy,
  split,
  setSplit,
  action,
  onTools,
  onCommit,
  active = true,
  searchInput,
}: {
  path: string;
  head: string | null;
  initialFile?: string;
  busy: boolean;
  split: boolean;
  setSplit: (value: boolean) => void;
  action: (next: Action) => Promise<void>;
  onTools: () => void;
  onCommit: (line: BlameLine) => void;
  active?: boolean;
  searchInput?: RefObject<HTMLInputElement | null>;
}) {
  const { t, dateTime } = useTranslation();
  const [revisionInput, setRevisionInput] = useState("HEAD");
  const [revision, setRevision] = useState<string | null>(null);
  const [input, setInput] = useState(initialFile ?? "");
  const [file, setFile] = useState(initialFile ?? "");
  const [limit, setLimit] = useState(100);
  const [selected, setSelected] = useState<string | null>(null);
  const localPathInput = useRef<HTMLInputElement>(null);
  const pathInput = searchInput ?? localPathInput;
  const catalogHelp = useId();
  const historyHelp = useId();
  const enabled = active && !busy;
  const reference = revision ?? "HEAD";
  const catalogRevision = reference === "HEAD" ? head : reference;
  const requestedRevision = revisionInput.trim() || "HEAD";
  const canBrowse = enabled && (requestedRevision !== "HEAD" || !!head);
  const catalog = useFileInspection<"catalog">(
    path,
    catalogRevision ? { kind: "catalog", revision: catalogRevision } : null,
    "loadingFileHistory",
    enabled,
  );
  const history = useFileInspection<"history">(
    path,
    file && catalog.data
      ? {
          kind: "history",
          revision: catalog.data.revision,
          file,
          limit,
        }
      : null,
    "loadingFileHistory",
    enabled,
  );
  const files = useMemo(
    () =>
      (catalog.data?.files ?? []).filter((file) =>
        file.toLowerCase().includes(input.toLowerCase()),
      ),
    [catalog.data, input],
  );
  const rows = useVirtualRows(files.length, 32);
  const { ref: catalogScroll, measure: measureCatalog } = rows;
  const focusRow = useRef<{ files: string[]; index: number } | null>(null);
  const catalogScope = JSON.stringify([path, catalogRevision, input]);
  const focusedCatalogRow = useRef<{ element: HTMLButtonElement; scope: string } | null>(null);
  const [catalogFocus, setCatalogFocus] = useState<{ file: string; scope: string } | null>(null);
  const renderedFiles = files.slice(rows.start, rows.end);
  const viewportFiles = files.slice(rows.firstVisible, rows.firstVisible + rows.pageSize);
  const preferredFile = catalogFocus?.scope === catalogScope ? catalogFocus.file : file;
  const catalogTabStop = viewportFiles.includes(preferredFile)
    ? preferredFile
    : viewportFiles.includes(file)
      ? file
      : files[rows.firstVisible];
  useEffect(() => {
    catalogScroll.current?.scrollTo(0, 0);
    measureCatalog();
  }, [input, path, catalog.data?.revision, catalogScroll, measureCatalog]);
  useLayoutEffect(() => {
    const pending = focusRow.current;
    if (!pending) return;
    if (!active || pending.files !== files) {
      focusRow.current = null;
      return;
    }
    const button = catalogScroll.current?.querySelector<HTMLButtonElement>(
      `[data-catalog-index="${pending.index}"]`,
    );
    if (button) {
      button.focus({ preventScroll: true });
      focusRow.current = null;
    }
  });
  useLayoutEffect(() => {
    const focused = focusedCatalogRow.current;
    if (!focused) return;
    if (focused.scope !== catalogScope) {
      focusedCatalogRow.current = null;
      return;
    }
    if (focused.element.isConnected) {
      if (document.activeElement !== focused.element) focusedCatalogRow.current = null;
      return;
    }
    focusedCatalogRow.current = null;
    if (
      !enabled ||
      document.activeElement !== document.body ||
      document.querySelector("dialog[open]") ||
      catalogScroll.current?.closest('[hidden], [inert], [aria-hidden="true"]')
    )
      return;
    const target =
      catalogScroll.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]') ??
      pathInput.current;
    target?.focus({ preventScroll: true });
  });
  function handleCatalogKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      isComposing(event.nativeEvent)
    )
      return;
    const next = listNavigationIndex(event.key, index, files.length, rows.pageSize);
    if (next === null) return;
    event.preventDefault();
    focusRow.current = { files, index: next };
    rows.reveal(next);
    const button = catalogScroll.current?.querySelector<HTMLButtonElement>(
      `[data-catalog-index="${next}"]`,
    );
    if (button) {
      button.focus({ preventScroll: true });
      focusRow.current = null;
    }
  }
  const commits = history.data?.commits ?? [];
  const current = commits.find((commit) => commit.id === selected) ?? commits[0];
  function chooseFile(next: string) {
    setFile(next);
    setInput(next);
    setLimit(100);
    setSelected(null);
  }
  return (
    <section className="file-history-view" aria-label={t("fileHistory")}>
      <header className="file-history-header">
        <div>
          <h1>{t("fileHistory")}</h1>
          <p className="muted">{t("fileHistoryHelp")}</p>
        </div>
        <button type="button" className="plain-button" onClick={onTools}>
          {t("externalTools")}
        </button>
      </header>
      <form
        className="file-history-search"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canBrowse) return;
          setRevision(requestedRevision);
          catalog.retry();
          chooseFile(input);
        }}
      >
        <label>
          {t("fileHistoryRevision")}
          <input value={revisionInput} onChange={(event) => setRevisionInput(event.target.value)} />
        </label>
        <label>
          {t("historyPath")}
          <input ref={pathInput} value={input} onChange={(event) => setInput(event.target.value)} />
        </label>
        <button className="plain-button" disabled={!canBrowse}>
          {t("browseFileHistory")}
        </button>
      </form>
      <OperationProgress activity={catalog.activity} />
      {!catalogRevision && (
        <p className="file-history-source muted">{t("fileHistoryNeedsRevision")}</p>
      )}
      {catalog.data && (
        <p className="file-history-source muted">
          {t("fileHistorySource", { reference })} <code>{catalog.data.revision}</code>
        </p>
      )}
      {catalog.error && (
        <p className="tool-error" role="alert">
          {t(catalog.error.key, catalog.error.values)}{" "}
          <button type="button" className="plain-button" onClick={catalog.retry}>
            {t("retryFileInspection")}
          </button>
        </p>
      )}
      <div className="file-history-columns">
        <aside className="file-catalog">
          <h2>{t("committedFiles")}</h2>
          <p id={catalogHelp} className="visually-hidden">
            {t("fileCatalogKeyboardHelp")}
          </p>
          {catalog.data && (
            <p className="file-catalog-count muted" role="status">
              {t("committedFileCount", { count: files.length, total: catalog.data.files.length })}
            </p>
          )}
          <div
            className="file-catalog-list"
            ref={rows.ref}
            onScroll={rows.measure}
            role="group"
            aria-label={t("committedFiles")}
            aria-describedby={catalogHelp}
            aria-busy={catalog.pending}
          >
            {catalog.resolved && !files.length && (
              <p className="empty-list">
                {t(catalog.data?.files.length ? "noMatchingFiles" : "emptyFileCatalog")}
              </p>
            )}
            <div style={{ height: rows.before }} aria-hidden="true" />
            {renderedFiles.map((name, offset) => (
              <button
                type="button"
                data-virtual-row
                data-catalog-index={rows.start + offset}
                key={name}
                className={file === name ? "selected" : ""}
                aria-pressed={file === name}
                tabIndex={name === catalogTabStop ? 0 : -1}
                title={name}
                onFocus={(event) => {
                  focusedCatalogRow.current = {
                    element: event.currentTarget,
                    scope: catalogScope,
                  };
                  setCatalogFocus({ file: name, scope: catalogScope });
                }}
                onBlur={(event) => {
                  if (event.currentTarget.isConnected) focusedCatalogRow.current = null;
                }}
                onKeyDown={(event) => handleCatalogKey(event, rows.start + offset)}
                onClick={(event) => {
                  focusRow.current = null;
                  event.currentTarget.focus({ preventScroll: true });
                  if (file !== name) chooseFile(name);
                }}
              >
                {name}
              </button>
            ))}
            <div style={{ height: rows.after }} aria-hidden="true" />
          </div>
        </aside>
        <aside className="file-revisions">
          <h2 title={file}>{file ? basename(file) : t("fileHistory")}</h2>
          {file && (
            <button
              type="button"
              className="plain-button"
              disabled={busy}
              onClick={() =>
                void action({
                  kind: "openEditor",
                  target: { kind: "path", path: file },
                  editor: readEditor(),
                })
              }
            >
              {t("openInEditor")}
            </button>
          )}
          <OperationProgress activity={history.activity} />
          {history.error && (
            <p role="alert">
              {t(history.error.key, history.error.values)}{" "}
              <button type="button" className="plain-button" onClick={history.retry}>
                {t("retryFileInspection")}
              </button>
            </p>
          )}
          {history.data && !commits.length && <p>{t("noFileHistory")}</p>}
          <div
            className="file-revisions-list"
            aria-busy={history.pending}
            role="group"
            aria-label={t("fileHistory")}
            aria-describedby={historyHelp}
          >
            <p id={historyHelp} className="visually-hidden">
              {t("reviewEntriesKeyboardHelp")}
            </p>
            {commits.map((commit) => (
              <button
                type="button"
                key={commit.id}
                data-file-revision
                aria-pressed={current?.id === commit.id}
                tabIndex={current?.id === commit.id ? 0 : -1}
                className={current?.id === commit.id ? "selected" : ""}
                onClick={() => setSelected(commit.id)}
                onKeyDown={(event) => navigateButtonList(event, "[data-file-revision]")}
              >
                <strong>{commit.subject || t("noSubject")}</strong>
                <small>
                  {commit.shortId} · {commit.author}
                </small>
                <small>{dateTime(commit.date)}</small>
                {commit.previousPath && (
                  <small>
                    {commit.previousPath} → {commit.path}
                  </small>
                )}
              </button>
            ))}
            {history.data?.hasMore &&
              (limit < 2000 ? (
                <button
                  className="plain-button"
                  disabled={history.pending}
                  onClick={() => setLimit((value) => Math.min(2000, value + 100))}
                >
                  {t("loadFileHistory")}
                </button>
              ) : (
                history.resolved && <p>{t("fileHistoryLimit")}</p>
              ))}
          </div>
        </aside>
        {current ? (
          <FileRevisionDetails
            key={`${current.id}:${current.path}`}
            path={path}
            revision={current}
            split={split}
            setSplit={setSplit}
            onCommit={onCommit}
            active={enabled}
          />
        ) : (
          <div className="file-history-empty" />
        )}
      </div>
    </section>
  );
}

function FileRevisionDetails({
  path,
  revision,
  split,
  setSplit,
  onCommit,
  active,
}: {
  path: string;
  revision: FileRevision;
  split: boolean;
  setSplit: (value: boolean) => void;
  onCommit: (line: BlameLine) => void;
  active: boolean;
}) {
  const { t, dateTime } = useTranslation();
  const [mode, setMode] = useState<"diff" | "blame">("diff");
  const panelId = useId();
  const [page, setPage] = useState(0);
  const [diffPage, setDiffPage] = useState(0);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [context, setContext] = useState<DiffContext>("3");
  const copyScope = useMemo(
    () => ({ path, id: revision.id, file: revision.path, active }),
    [path, revision.id, revision.path, active],
  );
  const copyAttempt = useRef(0);
  const [copyNotice, setCopyNotice] = useState<{
    scope: typeof copyScope;
    message: LocalizedMessage;
    error: boolean;
  } | null>(null);
  useEffect(
    () => () => {
      copyAttempt.current += 1;
    },
    [],
  );
  async function copyRevision(kind: "path" | "sha") {
    if (!active) return;
    const attempt = ++copyAttempt.current;
    setCopyNotice(null);
    try {
      await navigator.clipboard.writeText(kind === "path" ? revision.path : revision.id);
      if (copyAttempt.current === attempt)
        setCopyNotice({
          scope: copyScope,
          message: { key: kind === "path" ? "historicalPathCopied" : "commitShaCopied" },
          error: false,
        });
    } catch (error) {
      if (copyAttempt.current === attempt)
        setCopyNotice({ scope: copyScope, message: errorMessage(error), error: true });
    }
  }
  const blameScroll = useRef<HTMLDivElement>(null);
  const lineInputRef = useRef<HTMLInputElement>(null);
  const [lineInput, setLineInput] = useState("");
  const lineJump = useRef<{ page: number; line: number } | null>(null);
  const diff = useFileInspection<"diff">(
    path,
    {
      kind: "diff",
      revision: revision.id,
      file: revision.path,
      previousPath: revision.previousPath,
      options: { page: diffPage, ignoreWhitespace, ...(context === "3" ? {} : { context }) },
    },
    "loadingFileHistory",
    active,
    mode === "diff",
  );
  const blame = useFileInspection<"blame">(
    path,
    !revision.deleted
      ? {
          kind: "blame",
          revision: revision.id,
          file: revision.path,
          page,
        }
      : null,
    "loadingBlame",
    active,
    mode === "blame",
  );
  const displayedPage = blame.data?.page ?? page;
  // Invalidate old focus during render, without a delayed reset that could
  // overwrite a row already focused on the newly displayed page.
  const blameFocusScope = useMemo(() => ({ page: displayedPage }), [displayedPage]);
  const [focusedBlameLine, setFocusedBlameLine] = useState<{
    scope: typeof blameFocusScope;
    line: number;
  } | null>(null);
  const focusedLine =
    focusedBlameLine?.scope === blameFocusScope ? focusedBlameLine.line : undefined;
  const blameTabStop = blame.data?.lines.some((line) => line.line === focusedLine)
    ? focusedLine
    : blame.data?.lines[0]?.line;
  useLayoutEffect(() => {
    blameScroll.current?.scrollTo(0, 0);
  }, [displayedPage]);
  useLayoutEffect(() => {
    if (!active || mode !== "blame") {
      lineJump.current = null;
      return;
    }
    const target = lineJump.current;
    if (!target || !blame.resolved || blame.data?.page !== target.page) return;
    lineJump.current = null;
    if (
      document.activeElement !== lineInputRef.current ||
      document.querySelector("dialog[open]") ||
      blameScroll.current?.closest('[hidden], [inert], [aria-hidden="true"]')
    )
      return;
    const button = blameScroll.current?.querySelector<HTMLButtonElement>(
      `[data-blame-commit="${target.line}"]`,
    );
    if (button) {
      button.focus();
    }
  }, [active, mode, blame.data, blame.resolved]);
  const requestedLine = Number(lineInput);
  const validLine =
    Number.isSafeInteger(requestedLine) &&
    requestedLine >= 1 &&
    requestedLine <= (blame.data?.totalLines ?? 0);
  function changeBlamePage(next: number) {
    if (next === page) blame.retry();
    else setPage(next);
  }
  return (
    <section className="file-revision-details">
      <div className="file-revision-toolbar">
        <div className="file-revision-tabs segmented">
          <button
            aria-controls={`${panelId}-diff`}
            aria-pressed={mode === "diff"}
            onClick={() => setMode("diff")}
          >
            {t("filePatch")}
          </button>
          <button
            aria-controls={`${panelId}-blame`}
            aria-pressed={mode === "blame"}
            disabled={revision.deleted}
            onClick={() => setMode("blame")}
          >
            {t("blame")}
          </button>
        </div>
        <button
          type="button"
          className="plain-button"
          disabled={!active}
          onClick={() => void copyRevision("path")}
        >
          {t("copyHistoricalPath")}
        </button>
        <button
          type="button"
          className="plain-button"
          disabled={!active}
          onClick={() => void copyRevision("sha")}
        >
          {t("copyCommitSha")}
        </button>
      </div>
      {copyNotice?.scope === copyScope && (
        <p
          role={copyNotice.error ? "alert" : "status"}
          className={copyNotice.error ? "tool-error" : "muted"}
        >
          {t(copyNotice.message.key, copyNotice.message.values)}
        </p>
      )}
      {revision.deleted && <p className="muted">{t("fileDeletedAtRevision")}</p>}
      <OperationProgress activity={mode === "diff" ? diff.activity : blame.activity} />
      <div className="file-revision-panels">
        <div
          className="file-revision-panel"
          id={`${panelId}-diff`}
          data-active={mode === "diff"}
          aria-hidden={mode !== "diff"}
          inert={mode !== "diff"}
        >
          <DiffView
            embedded
            active={active && mode === "diff"}
            title={revision.path}
            subtitle={`${revision.shortId} · ${revision.subject || t("noSubject")}`}
            diff={diff.data ?? null}
            pending={diff.pending}
            error={diff.error ?? null}
            onRetry={active ? diff.retry : undefined}
            split={split}
            setSplit={setSplit}
            busy={false}
            selection={{ kind: "commit", id: revision.id }}
            page={diffPage}
            loadMore={() => setDiffPage((value) => value + 1)}
            context={context}
            setContext={(value) => {
              setContext(value);
              setDiffPage(0);
            }}
            ignoreWhitespace={ignoreWhitespace}
            setIgnoreWhitespace={(value) => {
              setIgnoreWhitespace(value);
              setDiffPage(0);
            }}
          />
        </div>
        <div
          className="file-revision-panel"
          id={`${panelId}-blame`}
          data-active={mode === "blame"}
          aria-hidden={mode !== "blame"}
          inert={mode !== "blame"}
        >
          {blame.error && (
            <p className="tool-error" role="alert">
              {t(blame.error.key, blame.error.values)}{" "}
              <button
                type="button"
                className="plain-button"
                onClick={() => {
                  if (lineJump.current) lineInputRef.current?.focus({ preventScroll: true });
                  blame.retry();
                }}
              >
                {t("retryFileInspection")}
              </button>
            </p>
          )}
          {blame.data && (
            <>
              <div className="blame-pagination">
                <button
                  className="plain-button"
                  disabled={!displayedPage || blame.pending}
                  onClick={() => {
                    lineJump.current = null;
                    changeBlamePage(displayedPage - 1);
                  }}
                >
                  {t("previousBlamePage")}
                </button>
                <span>
                  {t("blamePage", {
                    start: blame.data.lines[0]?.line ?? 0,
                    end: blame.data.lines.at(-1)?.line ?? 0,
                    total: blame.data.totalLines,
                  })}
                </span>
                <button
                  className="plain-button"
                  disabled={!blame.data.hasMore || blame.pending}
                  onClick={() => {
                    lineJump.current = null;
                    changeBlamePage(displayedPage + 1);
                  }}
                >
                  {t("nextBlamePage")}
                </button>
                <form
                  className="blame-line-jump"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!active || blame.pending || !validLine || !blame.data) return;
                    const page = Math.floor((requestedLine - 1) / blame.data.pageSize);
                    if (page === blame.data.page) {
                      lineJump.current = null;
                      blameScroll.current
                        ?.querySelector<HTMLButtonElement>(`[data-blame-commit="${requestedLine}"]`)
                        ?.focus();
                      return;
                    }
                    lineJump.current = { page, line: requestedLine };
                    lineInputRef.current?.focus({ preventScroll: true });
                    changeBlamePage(page);
                  }}
                >
                  <label>
                    {t("blameLineNumber")}
                    <input
                      ref={lineInputRef}
                      type="number"
                      min={1}
                      max={blame.data.totalLines}
                      step={1}
                      value={lineInput}
                      disabled={!active || !blame.data.totalLines}
                      onChange={(event) => {
                        lineJump.current = null;
                        setLineInput(event.target.value);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && isComposing(event.nativeEvent))
                          event.preventDefault();
                      }}
                    />
                  </label>
                  <button
                    className="plain-button"
                    disabled={!active || blame.pending || !validLine}
                  >
                    {t("goToBlameLine")}
                  </button>
                </form>
              </div>
              <div className="blame-scroll" ref={blameScroll} aria-busy={blame.pending}>
                <table className="blame-table" aria-label={t("blame")}>
                  <tbody>
                    {blame.data.lines.map((line) => (
                      <tr key={line.line}>
                        <td>
                          <button
                            className="text-button"
                            data-blame-commit={line.line}
                            tabIndex={line.line === blameTabStop ? 0 : -1}
                            aria-label={t("openBlameCommit", {
                              id: line.id.slice(0, 8),
                              line: line.line,
                            })}
                            title={`${line.summary}\n${line.author} <${line.email}>\n${dateTime(line.timestamp * 1000)}\n${line.id}`}
                            onFocus={() => {
                              if (lineJump.current?.line !== line.line) lineJump.current = null;
                              setFocusedBlameLine({ scope: blameFocusScope, line: line.line });
                            }}
                            onKeyDown={(event) =>
                              navigateButtonList(event, "[data-blame-commit]", {
                                container: blameScroll.current,
                                activate: false,
                              })
                            }
                            onClick={() => onCommit(line)}
                          >
                            {line.id.slice(0, 8)}
                          </button>
                          <span>{line.author}</span>
                        </td>
                        <td className="blame-line-number">{line.line}</td>
                        <td>
                          <pre>{line.text || " "}</pre>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
