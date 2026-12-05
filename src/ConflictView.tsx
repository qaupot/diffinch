import { useEffect, useId, useMemo, useRef, useState } from "react";
import GitModal from "./dialogs/GitModal";
import { errorMessage, useTranslation, type LocalizedMessage } from "./i18n";
import { GitMerge } from "./icons";
import { git, type Action, type Conflict, type FileChange } from "./lib/git";

export type ConflictDraft = {
  path: string;
  conflict: Conflict;
  result: string;
  undoChoice?: string;
};
export type ConflictDrafts = Map<string, ConflictDraft>;

// Match the native conflict reader and save validation's OUTPUT_LIMIT.
const maxConflictBytes = 2 * 1024 * 1024;
const caretInputTypes = new Set([
  "insertText",
  "insertLineBreak",
  "insertFromPaste",
  "insertFromYank",
  "deleteByCut",
  "deleteContentBackward",
  "deleteContentForward",
  "deleteWordBackward",
  "deleteWordForward",
  "deleteSoftLineBackward",
  "deleteSoftLineForward",
  "deleteHardLineBackward",
  "deleteHardLineForward",
  "deleteEntireSoftLine",
]);

function joinConflictText(...parts: string[]) {
  // Joining an existing CR to an LF must not collapse two visible line breaks.
  // Extend that CR to CRLF at the join, leaving the following LF separate.
  return parts.reduce(
    (before, after) =>
      before + (before.endsWith("\r") && after.startsWith("\n") ? "\n" : "") + after,
    "",
  );
}

function applyTextareaEdit(previous: string, input: string, original: string, caret?: number) {
  if (!previous.includes("\r")) {
    const ending = previous.includes("\n") ? "\n" : (original.match(/\r\n|\r|\n/)?.[0] ?? "\n");
    return input.replaceAll("\n", ending);
  }
  // Textareas expose LF even when the source has CRLF or CR. Map the changed
  // span back into the original text so unrelated line endings survive edits.
  const normalized = previous.replace(/\r\n?/g, "\n");
  if (normalized === input) return previous;
  let oldEnd = normalized.length;
  let newEnd = input.length;
  if (caret !== undefined) {
    // Identical lines can put the longest common prefix after the actual edit.
    // Anchor ordinary edits at their caret only if the trailing text agrees.
    const end = normalized.length - input.length + caret;
    if (end >= 0 && end <= oldEnd && normalized.slice(end) === input.slice(caret)) {
      oldEnd = end;
      newEnd = caret;
    }
  }
  let start = 0;
  while (start < oldEnd && start < newEnd && normalized[start] === input[start]) start++;
  while (oldEnd > start && newEnd > start && normalized[oldEnd - 1] === input[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  let raw = 0;
  let offset = 0;
  function originalOffset(target: number) {
    while (offset < target) {
      const character = previous[raw++];
      if (character === "\r" && previous[raw] === "\n") raw++;
      offset++;
    }
    return raw;
  }
  const rawStart = originalOffset(start);
  const rawEnd = originalOffset(oldEnd);
  const ending =
    previous.slice(rawStart).match(/\r\n|\r|\n/)?.[0] ??
    previous.match(/(\r\n|\r|\n)[^\r\n]*$/)?.[1] ??
    "\n";
  return joinConflictText(
    previous.slice(0, rawStart),
    input.slice(start, newEnd).replaceAll("\n", ending),
    previous.slice(rawEnd),
  );
}

function conflictSections(text: string, markerSize: number) {
  const sections = [];
  const blocks = new Map<
    number,
    {
      start: number;
      currentStart: number;
      base?: number;
      separator?: { start: number; end: number };
    } | null
  >();
  // Match physical CR/LF boundaries explicitly. Multiline ^/$ also recognize
  // Unicode separators inside text, unlike the native save validation.
  for (const match of text.matchAll(/(^|[\r\n])(<+|\|+|=+|>+)( [^\r\n]*)?(?=\r|\n|$)/g)) {
    const marker = match[2];
    const width = marker.length;
    if (width < markerSize) continue;
    const start = match.index + match[1].length;
    let end = match.index + match[0].length;
    if (text[end] === "\r") end++;
    if (text[end] === "\n") end++;
    const block = blocks.get(width);
    if (marker[0] === "<") {
      blocks.set(width, block === undefined ? { start, currentStart: end } : null);
    } else if (marker[0] === ">") {
      if (block?.separator) {
        sections.push({
          start: block.start,
          end,
          current: text.slice(block.currentStart, block.base ?? block.separator.start),
          incoming: text.slice(block.separator.end, start),
        });
      }
      blocks.delete(width);
    } else if (block && marker[0] === "|") {
      if (block.base !== undefined || block.separator) blocks.set(width, null);
      else block.base = start;
    } else if (block && marker[0] === "=" && !match[3]) {
      if (block.separator) blocks.set(width, null);
      else block.separator = { start, end };
    }
  }

  // A literal marker of another width can occur inside either side. If two
  // complete interpretations overlap, leave both for manual resolution.
  let previousEnd = 0;
  return sections
    .sort((a, b) => a.start - b.start)
    .filter((section, index, all) => {
      const separate =
        previousEnd <= section.start && section.end <= (all[index + 1]?.start ?? Infinity);
      previousEnd = Math.max(previousEnd, section.end);
      return separate;
    });
}

export default function ConflictView({
  path,
  file,
  busy,
  action,
  onEditor,
  onTools,
  drafts,
  onDraftChange,
  active = true,
}: {
  path: string;
  file: FileChange;
  busy: boolean;
  action: (action: Action) => Promise<void>;
  onEditor: () => void;
  onTools: () => void;
  drafts?: ConflictDrafts;
  onDraftChange?: () => void;
  active?: boolean;
}) {
  const { t } = useTranslation();
  const localDrafts = useRef<ConflictDrafts>(new Map());
  const store = drafts ?? localDrafts.current;
  const [conflict, setConflict] = useState<Conflict | null>(
    () => store.get(file.id)?.conflict ?? null,
  );
  const [result, updateResult] = useState(() => store.get(file.id)?.result ?? "");
  const [undoChoice, setUndoChoice] = useState(() => store.get(file.id)?.undoChoice);
  const resultInput = useRef<HTMLTextAreaElement>(null);
  const resultErrorId = useId();
  const resultError = useMemo(() => {
    if (result.includes("\0")) return "conflictResultNul";
    // UTF-8 takes one to three bytes per UTF-16 unit. Encode only sizes whose
    // validity is ambiguous, keeping the temporary byte buffer bounded.
    if (
      result.length > maxConflictBytes ||
      (result.length * 3 > maxConflictBytes &&
        new TextEncoder().encode(result).byteLength > maxConflictBytes)
    )
      return "conflictResultTooLarge";
    return null;
  }, [result]);
  const [validating, setValidating] = useState(true);
  const [stale, setStale] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  function setResult(value: string, previousChoice?: string) {
    updateResult(value);
    setUndoChoice(previousChoice);
    if (conflict && value !== conflict.result)
      store.set(file.id, { path: file.path, conflict, result: value, undoChoice: previousChoice });
    else store.delete(file.id);
    onDraftChange?.();
  }
  const [error, setError] = useState<LocalizedMessage | null>(null);
  const copyScope = useMemo(
    () => ({ path, id: file.id, result, token: conflict?.token, active }),
    [path, file.id, result, conflict?.token, active],
  );
  const [copyNotice, setCopyNotice] = useState<{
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
  const [revision, reload] = useState(0);
  const markerSize = conflict?.markerSize ?? 7;
  const sections = useMemo(() => conflictSections(result, markerSize), [result, markerSize]);
  // A standalone separator can be a Markdown heading, not a conflict marker.
  const hasMarkers = new RegExp(
    /(?:^|[\r\n])(?:<{7,}|\|{7,}|>{7,})(?: |(?=[\r\n]|$))/.source.replaceAll(
      "{7,}",
      `{${markerSize},}`,
    ),
  ).test(result);
  useEffect(() => {
    let active = true;
    git
      .conflict(path, file.id)
      .then((conflict) => {
        if (!active) return;
        const saved = store.get(file.id);
        setConflict(saved?.conflict ?? conflict);
        updateResult(saved?.result ?? conflict.result);
        setUndoChoice(saved?.undoChoice);
        setValidating(false);
        setStale(!!saved && saved.conflict.token !== conflict.token);
      })
      .catch((error: unknown) => {
        if (active) setError(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [path, file.id, revision, store]);

  function refresh() {
    store.delete(file.id);
    onDraftChange?.();
    setConflict(null);
    setUndoChoice(undefined);
    setStale(false);
    setValidating(true);
    setError(null);
    reload((revision) => revision + 1);
  }

  return (
    <main className="review conflict-review">
      <div className="review-header">
        <div className="review-heading">
          <span className="file-tile">
            <GitMerge size={20} />
          </span>
          <div className="truncate">
            <h1>{t("resolveConflictTitle")}</h1>
            <p title={file.path} className="truncate">
              {file.path}
            </p>
          </div>
        </div>
        <button
          className="plain-button"
          disabled={busy || (!conflict && !error)}
          onClick={() =>
            result !== conflict?.result && conflict ? setConfirmReload(true) : refresh()
          }
        >
          {t("reloadConflict")}
        </button>
      </div>
      <div className="review-scroll">
        <div className="conflict-external-tools">
          <button
            className="plain-button"
            disabled={busy || (!!conflict && result !== conflict.result)}
            onClick={onEditor}
          >
            {t("openInEditor")}
          </button>
          <button
            className="plain-button"
            disabled={busy || (!!conflict && result !== conflict.result)}
            onClick={() => void action({ kind: "mergeTool", id: file.id }).then(refresh)}
          >
            {t("openInMergeTool")}
          </button>
          <button className="plain-button" onClick={onTools}>
            {t("externalTools")}
          </button>
          {conflict && result !== conflict.result && (
            <p role="status">
              {t("mergeToolDraftWarning")} {t("conflictDraftMemory")}
            </p>
          )}
        </div>
        {stale && <p role="alert">{t("conflictDraftStale")}</p>}
        {error && <p role="alert">{t(error.key, error.values)}</p>}
        {!conflict ? (
          !error && <p role="status">{t("working")}</p>
        ) : (
          <>
            <div className="conflict-sides">
              {(["base", "current", "incoming"] as const).map((side) => (
                <details key={side} open>
                  <summary>
                    {t(
                      side === "base"
                        ? "compareBase"
                        : side === "current"
                          ? "conflictCurrent"
                          : "conflictIncoming",
                    )}
                  </summary>
                  <pre>{conflict[side] ?? t("conflictMissingSide")}</pre>
                </details>
              ))}
            </div>
            {sections.length > 0 && (
              <ol className="conflict-sections" aria-label={t("conflictingSections")}>
                {sections.map((section, index) => (
                  <li key={section.start}>
                    <span>{t("conflictSection", { count: index + 1 })}</span>
                    {(["current", "incoming"] as const).map((side) => (
                      <button
                        type="button"
                        key={side}
                        className="plain-button"
                        disabled={busy}
                        onClick={() => {
                          resultInput.current?.focus({ preventScroll: true });
                          setResult(
                            joinConflictText(
                              result.slice(0, section.start),
                              section[side],
                              result.slice(section.end),
                            ),
                            result,
                          );
                        }}
                      >
                        {t(side === "current" ? "acceptCurrent" : "acceptIncoming")}
                      </button>
                    ))}
                  </li>
                ))}
              </ol>
            )}
            <label className="conflict-result">
              <span>{t("conflictResult")}</span>
              <textarea
                ref={resultInput}
                spellCheck={false}
                value={result}
                disabled={busy}
                aria-invalid={resultError ? true : undefined}
                aria-describedby={resultError ? resultErrorId : undefined}
                onChange={(event) => {
                  const input = event.currentTarget;
                  const native = event.nativeEvent;
                  const caret =
                    native instanceof InputEvent &&
                    !native.isComposing &&
                    caretInputTypes.has(native.inputType) &&
                    input.selectionStart === input.selectionEnd
                      ? input.selectionEnd
                      : undefined;
                  setResult(applyTextareaEdit(result, input.value, conflict.result, caret));
                }}
              />
            </label>
            {resultError && (
              <p id={resultErrorId} className="tool-error" role="alert">
                {t(resultError)}
              </p>
            )}
            <div className="conflict-actions">
              {hasMarkers && <span role="status">{t("unresolvedConflict")}</span>}
              <button
                type="button"
                className="plain-button"
                title={t("undoConflictChoiceHelp")}
                disabled={busy || undoChoice === undefined}
                onClick={() => {
                  if (undoChoice === undefined) return;
                  resultInput.current?.focus({ preventScroll: true });
                  setResult(undoChoice);
                }}
              >
                {t("undoConflictChoice")}
              </button>
              <button
                type="button"
                className="plain-button"
                disabled={!active}
                onClick={async () => {
                  if (!active) return;
                  const attempt = ++copyAttempt.current;
                  setCopyNotice(null);
                  try {
                    await navigator.clipboard.writeText(result);
                    if (copyAttempt.current === attempt)
                      setCopyNotice({ scope: copyScope, message: { key: "copied" }, error: false });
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
                {t("copyConflictResult")}
              </button>
              <button
                className="primary-button"
                disabled={busy || hasMarkers || stale || validating || !!error || !!resultError}
                onClick={() =>
                  void action({
                    kind: "resolveConflict",
                    id: file.id,
                    token: conflict.token,
                    text: result,
                  })
                }
              >
                {t("saveAndStage")}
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
          </>
        )}
      </div>
      {confirmReload && (
        <GitModal title={t("discardConflictDraft")} onClose={() => setConfirmReload(false)}>
          <div className="modal-form">
            <p>{t("discardConflictDraftHelp")}</p>
            <div className="modal-actions">
              <button className="plain-button" onClick={() => setConfirmReload(false)}>
                {t("keepEditing")}
              </button>
              <button
                className="primary-button danger"
                onClick={() => {
                  setConfirmReload(false);
                  refresh();
                }}
              >
                {t("reloadConflict")}
              </button>
            </div>
          </div>
        </GitModal>
      )}
    </main>
  );
}
