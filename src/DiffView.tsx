import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { errorMessage, useTranslation, type LocalizedMessage } from "./i18n";
import { Columns2, Copy, FileCode2, FileDiff, Image, List, Minus, Plus } from "./icons";
import ImagePreview, { type ImagePreviewOptions } from "./ImagePreview";
import {
  mac,
  maxDiffPage,
  shortcut,
  type Action,
  type Diff,
  type DiffContext,
  type Selection,
} from "./lib/git";
import { isComposing } from "./lib/keyboard";
import {
  changedWords,
  diffLineWidth,
  parsePatch,
  searchRanges,
  splitLines,
  type DiffLine,
} from "./lib/patch";
import type { SyntaxRange } from "./lib/syntax";
import { useVirtualRows } from "./lib/virtual";
import { useDiffSyntax } from "./useDiffSyntax";

type LineRow = { kind: "line"; hunk: number; left?: DiffLine; right?: DiffLine };
type Row =
  LineRow | { kind: "file" | "meta"; text: string } | { kind: "hunk"; text: string; index: number };
const rowHeight = 28;

function Code({
  text,
  syntax,
  needle,
  matchCase,
  words,
}: {
  text: string;
  syntax?: SyntaxRange[];
  needle: string;
  matchCase: boolean;
  words?: [number, number][];
}) {
  let syntaxCursor = 0;
  function renderText(start: number, end: number) {
    if (!syntax?.length) return text.slice(start, end);
    const parts: React.ReactNode[] = [];
    let position = start;
    while (syntaxCursor < syntax.length && syntax[syntaxCursor].end <= start) syntaxCursor++;
    for (let index = syntaxCursor; index < syntax.length && syntax[index].start < end; index++) {
      const range = syntax[index];
      const from = Math.max(start, range.start);
      const to = Math.min(end, range.end);
      if (position < from) parts.push(text.slice(position, from));
      parts.push(
        <span key={from} className={`syntax-${range.kind}`}>
          {text.slice(from, to)}
        </span>,
      );
      position = to;
    }
    if (position < end) parts.push(text.slice(position, end));
    return parts;
  }
  if (!needle && !words?.length) return renderText(0, text.length);
  const matches = searchRanges(text, needle, matchCase);
  const ranges = [
    ...(words ?? []).map(([start, end]) => ({ start, end, type: "word" })),
    ...matches.map(([start, end]) => ({ start, end, type: "match" })),
  ];
  const events = ranges
    .flatMap(({ start, end, type }) => [
      { at: start, type, change: 1 },
      { at: end, type, change: -1 },
    ])
    .sort((left, right) => left.at - right.at);
  let word = 0;
  let match = 0;
  let start = 0;
  const parts = events.map(({ at, type, change }) => {
    const part =
      at > start &&
      (match ? (
        <mark key={start} className="diff-match">
          {renderText(start, at)}
        </mark>
      ) : word ? (
        <span key={start} className="diff-word">
          {renderText(start, at)}
        </span>
      ) : (
        renderText(start, at)
      ));
    start = at;
    if (type === "word") word += change;
    else match += change;
    return part;
  });
  return (
    <>
      {parts}
      {renderText(start, text.length)}
    </>
  );
}

function Line({
  line,
  syntax,
  side,
  needle,
  matchCase,
  words,
  selected,
  onToggle,
}: {
  line?: DiffLine;
  syntax?: SyntaxRange[];
  side?: "left" | "right";
  needle: string;
  matchCase: boolean;
  words?: [number, number][];
  selected?: boolean;
  onToggle?: () => void;
}) {
  const { t } = useTranslation();
  const textId = useId();
  if (!line) return <div className="diff-line empty-line" />;
  const mark = line.kind === "insert" ? "+" : line.kind === "delete" ? "−" : "";
  return (
    <div className={`diff-line ${line.kind}${selected ? " diff-line-selected" : ""}`}>
      {side !== "right" && <span className="line-number">{line.old}</span>}
      {side !== "left" && <span className="line-number">{line.next}</span>}
      {onToggle ? (
        <button
          type="button"
          className="line-mark line-picker"
          aria-label={t(line.kind === "insert" ? "selectAddedDiffLine" : "selectDeletedDiffLine", {
            line: line.old ?? line.next ?? 0,
          })}
          aria-describedby={textId}
          aria-pressed={selected}
          onClick={onToggle}
        >
          {mark}
          <span id={textId} hidden>
            {line.text}
          </span>
        </button>
      ) : (
        <span className="line-mark">{mark}</span>
      )}
      <code>
        <Code
          text={line.text}
          syntax={line.kind !== "meta" ? syntax : undefined}
          needle={needle}
          matchCase={matchCase}
          words={words}
        />
      </code>
    </div>
  );
}

type Props = {
  embedded?: boolean;
  fileTools?: React.ReactNode;
  id?: string;
  title: string;
  subtitle?: string;
  diff: Diff | null;
  pending: boolean;
  error: LocalizedMessage | null;
  onRetry?: () => void;
  split: boolean;
  busy: boolean;
  active?: boolean;
  selection: Selection | null;
  setSplit: (split: boolean) => void;
  action?: (action: Action) => void;
  page: number;
  loadMore: () => void;
  ignoreWhitespace: boolean;
  setIgnoreWhitespace?: (ignore: boolean) => void;
  context?: DiffContext;
  setContext?: (context: DiffContext) => void;
  parents?: string[];
  parent?: number;
  setParent?: (parent: number) => void;
};

export default function DiffView({
  embedded = false,
  fileTools,
  id,
  title,
  subtitle,
  diff,
  pending,
  error,
  onRetry,
  split,
  busy,
  active = true,
  selection,
  setSplit,
  action,
  page,
  loadMore,
  ignoreWhitespace,
  setIgnoreWhitespace,
  context = "3",
  setContext,
  parents,
  parent = 1,
  setParent,
}: Props) {
  const { t } = useTranslation();
  const Container = embedded ? "section" : "main";
  const Heading = embedded ? "h2" : "h1";
  const [search, setSearch] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const [matchCursor, setMatchCursor] = useState<{
    scope: { selection: string; matches: number[] };
    index: number;
  } | null>(null);
  const [wordDiff, setWordDiff] = useState(true);
  const [imageOptions, setImageOptions] = useState<ImagePreviewOptions>({
    actualSize: false,
    background: "checkerboard",
  });
  const [previewMode, setPreviewMode] = useState<{ key: string; images: boolean } | null>(null);
  const previewKey = JSON.stringify(selection);
  const copyScope = useMemo(
    () => ({
      previewKey,
      text: diff?.text,
      truncated: diff?.truncated,
      context,
      parent,
      ignoreWhitespace,
      page,
      pending,
      error,
      busy,
      active,
    }),
    [
      previewKey,
      diff?.text,
      diff?.truncated,
      context,
      parent,
      ignoreWhitespace,
      page,
      pending,
      error,
      busy,
      active,
    ],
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
  const canCopy = active && !!diff?.text && !pending && !error && !busy;
  async function copyDiff() {
    if (!canCopy || !diff) return;
    const attempt = ++copyAttempt.current;
    setCopyNotice(null);
    try {
      await navigator.clipboard.writeText(diff.text);
      if (copyAttempt.current === attempt)
        setCopyNotice({
          scope: copyScope,
          message: { key: diff.truncated ? "loadedDiffCopied" : "diffCopied" },
          error: false,
        });
    } catch (error) {
      if (copyAttempt.current === attempt)
        setCopyNotice({ scope: copyScope, message: errorMessage(error), error: true });
    }
  }
  const selectionId = selection?.id;
  const staged =
    selection?.kind === "file"
      ? selection.staged
      : selection?.kind === "changes" && selection.id === "staged";
  const patch = useMemo(() => parsePatch(diff?.text ?? ""), [diff?.text]);
  const isFileSelection = selection?.kind === "file";
  const fileSelection = selection?.kind === "file" ? selection : null;
  const hunkToken = diff?.hunkToken;
  // The same patch bytes can move between the worktree and index. Retain line
  // picks only within this visit to the same selection and reviewed patch.
  const pickScope = useMemo(
    () => ({ selection: previewKey, token: hunkToken }),
    [previewKey, hunkToken],
  );
  const [picked, setPicked] = useState<{
    scope?: typeof pickScope;
    hunk?: number;
    lines: number[];
  }>({
    lines: [],
  });
  const images = diff?.images ?? [];
  const failedImageRead = images.some((image) =>
    [image.before, image.after].some(
      (version) => version?.error === "lfsImageMissing" || version?.error === "imageUnavailable",
    ),
  );
  const showImages =
    images.length > 0 &&
    (previewMode?.key === previewKey
      ? previewMode.images
      : patch.files.length <= 1 || !patch.files.some((file) => file.hunks.length));
  const syntax = useDiffSyntax(patch.files, title, active && !pending && !error && !showImages);
  const { rows, wordChanges, width } = useMemo(() => {
    const rows: Row[] = [];
    const wordChanges = new Map<DiffLine, DiffLine>();
    let width = 0;
    for (const file of patch.files) {
      if (!isFileSelection && file.label) rows.push({ kind: "file", text: file.label });
      for (const text of file.meta) rows.push({ kind: "meta", text });
      for (const hunk of file.hunks) {
        rows.push({ kind: "hunk", text: hunk.label, index: hunk.index });
        for (const line of hunk.lines) width = Math.max(width, diffLineWidth(line.text));
        for (const pair of splitLines(hunk.lines)) {
          if (pair.left?.kind === "delete" && pair.right?.kind === "insert") {
            wordChanges.set(pair.left, pair.right);
            wordChanges.set(pair.right, pair.left);
          }
          if (split) rows.push({ kind: "line", hunk: hunk.index, ...pair });
        }
        if (!split)
          for (const line of hunk.lines) rows.push({ kind: "line", hunk: hunk.index, left: line });
      }
    }
    return { rows, wordChanges, width };
  }, [patch, split, isFileSelection]);
  const viewport = useVirtualRows(rows.length, rowHeight);
  const { ref: scroll, measure } = viewport;
  const focusedControl = useRef<{
    element: HTMLButtonElement;
    scope: typeof pickScope;
  } | null>(null);
  useLayoutEffect(() => {
    const focused = focusedControl.current;
    if (!focused) return;
    if (focused.scope !== pickScope || showImages) {
      focusedControl.current = null;
      return;
    }
    if (focused.element.isConnected) {
      if (document.activeElement !== focused.element) focusedControl.current = null;
      return;
    }
    focusedControl.current = null;
    // Virtual rows can remove the focused control. Keep keyboard scrolling and
    // local search reachable without moving the viewport or stealing focus.
    if (
      document.activeElement !== document.body ||
      document.querySelector("dialog[open]") ||
      scroll.current?.closest('[hidden], [inert], [aria-hidden="true"]')
    )
      return;
    scroll.current?.focus({ preventScroll: true });
  });
  const needle = matchCase ? search : search.toLowerCase();
  const matches = useMemo(() => {
    if (!needle) return [];
    return rows.reduce<number[]>((indexes, row, index) => {
      if (
        row.kind === "line" &&
        [row.left, row.right].some(
          (line) => line && (matchCase ? line.text : line.text.toLowerCase()).includes(needle),
        )
      )
        indexes.push(index);
      return indexes;
    }, []);
  }, [rows, needle, matchCase]);
  const matchScope = useMemo(() => ({ selection: previewKey, matches }), [previewKey, matches]);
  const matchIndex = matchCursor?.scope === matchScope ? matchCursor.index : -1;

  useEffect(() => {
    scroll.current?.scrollTo(0, 0);
    measure();
  }, [selection?.kind, selectionId, staged, showImages, scroll, measure]);

  function find(direction: -1 | 1) {
    if (!matches.length) return;
    const next =
      matchIndex < 0 || matchIndex >= matches.length
        ? direction > 0
          ? 0
          : matches.length - 1
        : (matchIndex + direction + matches.length) % matches.length;
    setMatchCursor({ scope: matchScope, index: next });
    viewport.reveal(matches[next]);
  }

  function renderLine(row: LineRow, line?: DiffLine, side?: "left" | "right") {
    const counterpart = line && wordChanges.get(line);
    const highlighted = line && syntax.get(`${row.hunk}:${line.index}`);
    const canToggle =
      fileSelection &&
      hunkToken &&
      !pending &&
      !error &&
      line &&
      (line.kind === "insert" || line.kind === "delete");
    const selectedLines =
      picked.scope === pickScope && picked.hunk === row.hunk ? picked.lines : [];
    return (
      <Line
        line={line}
        side={side}
        syntax={
          side === "left" || line?.kind === "delete" ? highlighted?.before : highlighted?.after
        }
        needle={needle}
        matchCase={matchCase}
        words={
          wordDiff && line && counterpart ? changedWords(line.text, counterpart.text) : undefined
        }
        selected={line && selectedLines.includes(line.index)}
        onToggle={
          canToggle
            ? () => {
                setPicked({
                  scope: pickScope,
                  hunk: row.hunk,
                  lines: selectedLines.includes(line.index)
                    ? selectedLines.filter((index) => index !== line.index)
                    : [...selectedLines, line.index],
                });
              }
            : undefined
        }
      />
    );
  }

  const hunkCount = patch.files.reduce((count, file) => count + file.hunks.length, 0);
  const pickedHunk =
    picked.scope === pickScope && picked.lines.length > 0 ? picked.hunk : undefined;
  return (
    <Container
      id={id}
      className="review"
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.altKey ||
          isComposing(event.nativeEvent) ||
          showImages ||
          !searchInput.current ||
          document.querySelector("dialog[open]")
        )
          return;
        const modifier = mac ? event.metaKey : event.ctrlKey;
        const key = event.key.toLowerCase();
        if (modifier && key === "f" && !event.shiftKey) {
          event.preventDefault();
          searchInput.current.focus({ preventScroll: true });
          searchInput.current.select();
        } else if (
          matches.length &&
          ((key === "f3" && !event.metaKey && !event.ctrlKey) || (modifier && key === "g"))
        ) {
          event.preventDefault();
          find(event.shiftKey ? -1 : 1);
        }
      }}
    >
      <div className="review-header">
        <div className="review-heading">
          <span className="file-tile">
            {showImages ? <Image size={20} /> : <FileCode2 size={20} />}
          </span>
          <div className="truncate">
            <Heading title={title}>{title}</Heading>
            {subtitle && (
              <p className="truncate" title={subtitle}>
                {subtitle}
              </p>
            )}
          </div>
        </div>
        <div className="review-controls">
          {fileTools}
          {onRetry && (error || failedImageRead) && (
            <button
              type="button"
              className="plain-button"
              disabled={busy || pending}
              onClick={() => {
                scroll.current?.focus({ preventScroll: true });
                onRetry();
              }}
            >
              {t("retryFileInspection")}
            </button>
          )}
          {!showImages && patch.insertions + patch.deletions > 0 && (
            <>
              <span className="visually-hidden">
                {t("diffTotals", { added: patch.insertions, deleted: patch.deletions })}
              </span>
              <div className="diff-totals" aria-hidden="true">
                <span className="positive">+{patch.insertions}</span>
                <span className="negative">−{patch.deletions}</span>
              </div>
            </>
          )}
          {!showImages && (
            <div className="segmented" role="group" aria-label={t("diffLayout")}>
              <button
                aria-pressed={!split}
                onClick={() => setSplit(false)}
                title={t("unifiedDiff")}
                aria-label={t("unifiedDiff")}
              >
                <List size={15} />
                <span>{t("unified")}</span>
              </button>
              <button
                aria-pressed={split}
                onClick={() => setSplit(true)}
                title={t("splitDiff")}
                aria-label={t("splitDiff")}
              >
                <Columns2 size={15} />
                <span>{t("split")}</span>
              </button>
            </div>
          )}
        </div>
      </div>
      {parents && parents.length > 1 && setParent && (
        <div className="diff-parent">
          <label>
            {t("diffParent")}{" "}
            <select value={parent} onChange={(event) => setParent(Number(event.target.value))}>
              {parents.map((id, index) => (
                <option key={`${id}-${index}`} value={index + 1}>
                  {t("diffParentOption", { number: index + 1, sha: id.slice(0, 8) })}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {images.length > 0 && (
        <div className="preview-mode">
          <div className="segmented" role="group" aria-label={t("fileView")}>
            <button
              type="button"
              aria-pressed={showImages}
              onClick={() => setPreviewMode({ key: previewKey, images: true })}
            >
              <Image size={14} />
              {t("imagePreviews", { count: images.length })}
            </button>
            <button
              type="button"
              aria-pressed={!showImages}
              onClick={() => setPreviewMode({ key: previewKey, images: false })}
            >
              <FileDiff size={14} />
              {t("textDiff")}
            </button>
          </div>
        </div>
      )}
      {!showImages && (
        <div className="diff-tools">
          {setContext && (
            <label>
              {t("diffContext")}{" "}
              <select
                value={context}
                onChange={(event) => setContext(event.target.value as DiffContext)}
              >
                <option value="3">{t("diffContextLines", { count: 3 })}</option>
                <option value="10">{t("diffContextLines", { count: 10 })}</option>
                <option value="all">{t("diffContextAll")}</option>
              </select>
            </label>
          )}
          <label>
            <input
              type="checkbox"
              checked={wordDiff}
              onChange={(event) => setWordDiff(event.target.checked)}
            />
            {t("wordDiff")}
          </label>
          {setIgnoreWhitespace && (
            <label>
              <input
                type="checkbox"
                checked={ignoreWhitespace}
                onChange={(event) => setIgnoreWhitespace(event.target.checked)}
              />
              {t("ignoreWhitespace")}
            </label>
          )}
          <input
            ref={searchInput}
            type="search"
            value={search}
            placeholder={t("searchDiff")}
            aria-label={t("searchDiff")}
            title={t("shortcutLabel", { label: t("searchDiff"), shortcut: `${shortcut}F` })}
            aria-keyshortcuts={mac ? "Meta+F" : "Control+F"}
            onChange={(event) => {
              setSearch(event.target.value);
              setMatchCursor(null);
            }}
            onKeyDown={(event) => {
              if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
              if (event.key === "Enter") {
                event.preventDefault();
                if (isComposing(event.nativeEvent)) return;
                find(event.shiftKey ? -1 : 1);
              }
            }}
          />
          <label>
            <input
              type="checkbox"
              aria-label={t("diffMatchCase")}
              checked={matchCase}
              onChange={(event) => setMatchCase(event.target.checked)}
            />
            {t("matchCase")}
          </label>
          {needle && <span role="status">{t("matchingLines", { count: matches.length })}</span>}
          <button
            type="button"
            className="plain-button"
            disabled={!matches.length}
            aria-label={t("previousDiffMatch")}
            title={t("shortcutLabel", {
              label: t("previousDiffMatch"),
              shortcut: `Shift+F3 / ${shortcut}⇧G`,
            })}
            aria-keyshortcuts={mac ? "Shift+F3 Meta+Shift+G" : "Shift+F3 Control+Shift+G"}
            onClick={() => find(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="plain-button"
            disabled={!matches.length}
            aria-label={t("nextDiffMatch")}
            title={t("shortcutLabel", { label: t("nextDiffMatch"), shortcut: `F3 / ${shortcut}G` })}
            aria-keyshortcuts={mac ? "F3 Meta+G" : "F3 Control+G"}
            onClick={() => find(1)}
          >
            ↓
          </button>
          <button
            type="button"
            className="plain-button"
            disabled={!canCopy}
            title={t(diff?.truncated ? "copyLoadedDiffHelp" : "copyDiff")}
            onClick={() => void copyDiff()}
          >
            <Copy size={14} />
            {t(diff?.truncated ? "copyLoadedDiff" : "copyDiff")}
          </button>
          {fileSelection && hunkToken && action && pickedHunk !== undefined && (
            <>
              <button
                type="button"
                className="plain-button"
                disabled={busy || pending || !!error}
                onClick={() => {
                  scroll.current?.focus({ preventScroll: true });
                  action({
                    kind: "hunk",
                    id: fileSelection.id,
                    staged: fileSelection.staged,
                    index: pickedHunk,
                    token: hunkToken,
                    page,
                    ...(context === "3" ? {} : { context }),
                    lines: picked.lines,
                  });
                }}
              >
                {t(staged ? "unstageLines" : "stageLines", { count: picked.lines.length })}
              </button>
              <button
                type="button"
                className="plain-button"
                onClick={() => {
                  setPicked({ lines: [] });
                  scroll.current?.focus({ preventScroll: true });
                }}
              >
                {t("clearDiffLineSelection")}
              </button>
            </>
          )}
        </div>
      )}
      {copyNotice?.scope === copyScope && (
        <p
          className={`diff-copy-notice${copyNotice.error ? " tool-error" : ""}`}
          role={copyNotice.error ? "alert" : "status"}
        >
          {t(copyNotice.message.key, copyNotice.message.values)}
        </p>
      )}
      {error && diff && (
        <p className="tool-error diff-error" role="alert">
          {t(error.key, error.values)}
        </p>
      )}
      <div
        className={`review-scroll${showImages ? "" : " virtual-diff"}`}
        ref={scroll}
        tabIndex={0}
        role="region"
        aria-label={t("diffContents")}
        onScroll={viewport.measure}
        onFocusCapture={(event) => {
          const element = event.target;
          focusedControl.current =
            element instanceof HTMLButtonElement && element.closest("[data-virtual-row]")
              ? { element, scope: pickScope }
              : null;
        }}
        onBlurCapture={(event) => {
          if (
            event.target instanceof HTMLButtonElement &&
            event.target === focusedControl.current?.element &&
            event.target.isConnected
          )
            focusedControl.current = null;
        }}
        aria-busy={pending}
      >
        {error && !diff ? (
          <div className="review-empty">
            <FileDiff size={27} />
            <strong>{t("diffFailed")}</strong>
            <p>{t(error.key, error.values)}</p>
          </div>
        ) : pending && !diff ? (
          <div className="review-empty">
            <span className="spinner" />
            {t("loadingDiff")}
          </div>
        ) : showImages ? (
          <ImagePreview images={images} options={imageOptions} onOptionsChange={setImageOptions} />
        ) : !rows.length ? (
          <div className="review-empty">
            <FileDiff size={29} />
            <strong>{selection ? t("noTextChanges") : t("nothingToReview")}</strong>
            <p>{selection ? t("noPatch") : t("selectDiff")}</p>
          </div>
        ) : (
          <div
            className={`virtual-patch ${split ? "split" : "unified"}`}
            style={{ minWidth: `calc(${width * (split ? 2 : 1)}ch + ${split ? 120 : 110}px)` }}
          >
            <div style={{ height: viewport.before }} aria-hidden="true" />
            {rows.slice(viewport.start, viewport.end).map((row, offset) => {
              const index = viewport.start + offset;
              if (row.kind === "line")
                return (
                  <div
                    data-virtual-row
                    key={index}
                    className={`virtual-diff-row${split ? " split-row" : ""}${matches[matchIndex] === index ? " current-diff-match" : ""}`}
                  >
                    {renderLine(row, row.left, split ? "left" : undefined)}
                    {split && renderLine(row, row.right, "right")}
                  </div>
                );
              if (row.kind !== "hunk")
                return (
                  <div
                    data-virtual-row
                    key={index}
                    className={`virtual-diff-row diff-${row.kind}-row`}
                    title={row.text}
                  >
                    {row.text}
                  </div>
                );
              return (
                <div data-virtual-row key={index} className="virtual-diff-row hunk-heading">
                  <code title={row.text}>{row.text}</code>
                  {fileSelection && hunkToken && action && (
                    <div className="hunk-actions">
                      <button
                        className="hunk-action"
                        disabled={busy || pending || !!error}
                        onClick={() => {
                          scroll.current?.focus({ preventScroll: true });
                          action({
                            kind: "hunk",
                            id: fileSelection.id,
                            staged: fileSelection.staged,
                            index: row.index,
                            token: hunkToken,
                            page,
                            ...(context === "3" ? {} : { context }),
                          });
                        }}
                      >
                        {staged ? <Minus size={13} /> : <Plus size={13} />}
                        {t(staged ? "unstageHunk" : "stageHunk")}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
            <div style={{ height: viewport.after }} aria-hidden="true" />
          </div>
        )}
        {!showImages && diff?.truncated && (
          <div className="diff-limit">
            {t("truncatedDiff")}
            {(page < maxDiffPage || pending) && (
              <button
                type="button"
                className="plain-button"
                disabled={pending || !!error}
                onClick={() => {
                  scroll.current?.focus({ preventScroll: true });
                  loadMore();
                }}
              >
                {t(pending ? "loadingDiff" : "loadMoreDiff")}
              </button>
            )}
          </div>
        )}
      </div>
      <div className="review-footer">
        <span className={`footer-dot${staged ? " staged-dot" : ""}`} />
        {selection?.kind === "file" || selection?.kind === "changes"
          ? t(staged ? "stagedChanges" : "workingTree")
          : selection?.kind === "commit"
            ? t("commitDiff")
            : t("diffLayout")}
        <span className="footer-separator" />
        {showImages
          ? t("imagePreviews", { count: images.length })
          : t(hunkCount === 1 ? "oneHunk" : "hunks", { count: hunkCount })}
        <span className="footer-spacer" />
        {t(showImages ? "imagePreview" : split ? "splitView" : "unifiedView")}
      </div>
    </Container>
  );
}
