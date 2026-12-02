import {
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { useVirtualRows } from "../lib/virtual";
import { fileListRows, filterChanges, type ChangeFilter } from "../lib/file-list";
import { isComposing, listNavigationIndex } from "../lib/keyboard";
import FileRow from "../FileRow";
import { errorMessage, useTranslation } from "../i18n";
import { ChevronDown, ChevronRight, Copy, FileCode2, GitCommitHorizontal } from "../icons";
import { canDiscard, mac, shortcut, type Action, type FileChange } from "../lib/git";
import { selectFile } from "./selection";
import type { WorkspaceNotice, WorkspaceSelection } from "./types";

export default function FileSection({
  id,
  kind,
  files,
  expanded,
  onToggle,
  query,
  tree = false,
  filter = "all",
  collapsed,
  onCollapse,
  selection,
  onSelect,
  onDiscard,
  busy,
  inFlight,
  action,
  active = true,
}: {
  id: string;
  kind: "unstaged" | "staged";
  files: FileChange[];
  expanded: boolean;
  onToggle: () => void;
  query: string;
  tree?: boolean;
  filter?: ChangeFilter;
  collapsed: ReadonlySet<string>;
  onCollapse: (collapsed: ReadonlySet<string>) => void;
  selection: WorkspaceSelection | null;
  onSelect: (selection: WorkspaceSelection) => void;
  onDiscard?: (file: FileChange) => void;
  busy: boolean;
  inFlight: RefObject<boolean>;
  action: (action: Action) => Promise<void>;
  active?: boolean;
}) {
  const { t } = useTranslation();
  const inIndex = kind === "staged";
  const filtered = useMemo(
    () => filterChanges(files, query, filter, inIndex),
    [files, query, filter, inIndex],
  );
  const rows = useMemo(
    () => (expanded ? fileListRows(filtered, tree, collapsed) : []),
    [expanded, filtered, tree, collapsed],
  );
  const virtual = useVirtualRows(rows.length, 54);
  const current = selection?.kind === "file" && selection.staged === inIndex ? selection : null;
  const visibleIds = useMemo(
    () => rows.flatMap((row) => (row.kind === "file" ? [row.file.id] : [])),
    [rows],
  );
  const selectionIds = current?.ids;
  const selectedFiles = useMemo(
    () => filtered.filter((file) => selectionIds?.has(file.id)),
    [filtered, selectionIds],
  );
  const selectedIds = useMemo(() => selectedFiles.map((file) => file.id), [selectedFiles]);
  const copyScope = useMemo(() => ({ selectedFiles, kind, active }), [selectedFiles, kind, active]);
  const [copyNotice, setCopyNotice] = useState<
    (WorkspaceNotice & { scope: typeof copyScope }) | null
  >(null);
  const copyAttempt = useRef(0);
  useEffect(() => {
    return () => {
      copyAttempt.current += 1;
    };
  }, []);
  const focusRow = useRef<number | null>(null);
  const groupToggle = useRef<HTMLButtonElement>(null);
  const focusScope = useMemo(
    () => ({ id, kind, query, filter, expanded }),
    [id, kind, query, filter, expanded],
  );
  const focusedControl = useRef<{
    element: HTMLButtonElement;
    scope: typeof focusScope;
  } | null>(null);
  const savedScrollTop = useRef(0);
  const { ref: scroll, measure } = virtual;
  useLayoutEffect(() => {
    focusRow.current = null;
    const node = scroll.current;
    if (!node) return;
    node.scrollTop = savedScrollTop.current;
    measure();
  }, [expanded, scroll, measure]);
  useLayoutEffect(() => {
    focusRow.current = null;
    savedScrollTop.current = 0;
    if (scroll.current) scroll.current.scrollTop = 0;
    measure();
  }, [query, filter, kind, scroll, measure]);
  useLayoutEffect(() => {
    if (focusRow.current === null) return;
    const row = virtual.ref.current?.querySelector<HTMLElement>(
      `[data-file-row-index="${focusRow.current}"]`,
    );
    const button = row?.querySelector<HTMLButtonElement>(".file-select");
    if (button) {
      button.focus({ preventScroll: true });
      focusRow.current = null;
    }
  });
  useLayoutEffect(() => {
    const focused = focusedControl.current;
    if (!focused) return;
    if (focused.scope !== focusScope) {
      focusedControl.current = null;
      return;
    }
    if (focused.element.isConnected) {
      if (document.activeElement !== focused.element) focusedControl.current = null;
      return;
    }
    focusedControl.current = null;
    const node = scroll.current;
    if (
      !node ||
      document.activeElement !== document.body ||
      document.querySelector("dialog[open]") ||
      node.closest('[hidden], [inert], [aria-hidden="true"]')
    )
      return;
    // Recover within the visible viewport, excluding virtual overscan and
    // folder controls. Moving focus alone must not change the file selection.
    const end = Math.min(
      virtual.end,
      Math.ceil((node.scrollTop + node.clientHeight) / virtual.rowHeight),
    );
    const offset = rows.slice(virtual.firstVisible, end).findIndex((row) => row.kind === "file");
    const target =
      offset < 0
        ? null
        : node.querySelector<HTMLButtonElement>(
            `[data-file-row-index="${virtual.firstVisible + offset}"] .file-select`,
          );
    (target ?? groupToggle.current)?.focus({ preventScroll: true });
  });
  const applyLabel = t(inIndex ? "unstageSelectedFiles" : "stageSelectedFiles", {
    count: selectedIds.length,
  });
  const applyShortcut = `${shortcut}⇧↵`;
  const copyLabel = t("copySelectedPaths", { count: selectedFiles.length });

  async function copyPaths() {
    if (!active || !selectedFiles.length) return;
    const attempt = ++copyAttempt.current;
    setCopyNotice(null);
    try {
      await navigator.clipboard.writeText(selectedFiles.map((file) => file.path).join("\n"));
      if (copyAttempt.current === attempt)
        setCopyNotice({
          scope: copyScope,
          message: { key: "selectedPathsCopied", values: { count: selectedFiles.length } },
          error: false,
        });
    } catch (error) {
      if (copyAttempt.current === attempt)
        setCopyNotice({ scope: copyScope, message: errorMessage(error), error: true });
    }
  }

  function select(id: string, extend = false, toggle = false) {
    const anchor = current?.anchor ?? id;
    const start = visibleIds.indexOf(anchor);
    if (extend && start >= 0) {
      const end = visibleIds.indexOf(id);
      const range = visibleIds.slice(Math.min(start, end), Math.max(start, end) + 1);
      onSelect(
        selectFile(
          id,
          inIndex,
          new Set(toggle ? [...(current?.ids ?? []), ...range] : range),
          anchor,
        ),
      );
    } else if (toggle) {
      const ids = new Set(current?.ids);
      if (ids.delete(id)) {
        const preview =
          current && ids.has(current.id)
            ? current.id
            : (visibleIds.find((candidate) => ids.has(candidate)) ??
              ids.values().next().value ??
              id);
        onSelect(selectFile(preview, inIndex, ids, id));
      } else {
        ids.add(id);
        onSelect(selectFile(id, inIndex, ids));
      }
    } else {
      onSelect(selectFile(id, inIndex));
    }
  }

  function applyFileAction(next: Action) {
    if (busy || inFlight.current) return;
    // Rows can disappear and action controls become disabled while Git runs.
    // Move focus before starting, without stealing it again on completion.
    groupToggle.current?.focus({ preventScroll: true });
    void action(next);
  }

  function applySelected() {
    if (!selectedIds.length) return;
    if (selectedIds.length === 1)
      applyFileAction({ kind: inIndex ? "unstage" : "stage", id: selectedIds[0] });
    else applyFileAction({ kind: inIndex ? "unstageFiles" : "stageFiles", ids: selectedIds });
  }

  function handleKey(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.altKey || isComposing(event.nativeEvent)) return;
    const modifier = mac ? event.metaKey : event.ctrlKey;
    const key = event.key.toLowerCase();
    if (modifier && key === "a" && !event.shiftKey) {
      if (!visibleIds.length) return;
      event.preventDefault();
      const id = current && visibleIds.includes(current.id) ? current.id : visibleIds[0];
      onSelect(selectFile(id, inIndex, new Set(visibleIds)));
    } else if (modifier && event.shiftKey && key === "c" && selectedFiles.length) {
      event.preventDefault();
      if (!event.repeat) void copyPaths();
    } else if (modifier && event.shiftKey && key === "enter") {
      event.preventDefault();
      if (!event.repeat) applySelected();
    } else if (key === "escape" && selectedIds.length) {
      event.preventDefault();
      if (current) onSelect(selectFile(current.id, inIndex, new Set()));
    } else {
      if (!visibleIds.length) return;
      const target = event.target as HTMLElement;
      if (target.closest(".file-folder")) return;
      const rowIndex = Number(
        target.closest<HTMLElement>("[data-file-row-index]")?.dataset.fileRowIndex ?? -1,
      );
      const row = rows[rowIndex];
      const index = row?.kind === "file" ? visibleIds.indexOf(row.file.id) : -1;
      if (key === " ") {
        if (index < 0 || !target.matches(".file-select")) return;
        event.preventDefault();
        if (!event.repeat) select(visibleIds[index], event.shiftKey, true);
      } else {
        const pageSize = Math.max(
          1,
          Math.floor((virtual.ref.current?.clientHeight ?? 0) / virtual.rowHeight),
        );
        let next = listNavigationIndex(key, index, visibleIds.length, pageSize);
        if (next === null) return;
        if (index >= 0 && (key === "pageup" || key === "pagedown")) {
          // Folder rows take up viewport space, but cannot become a file selection.
          const step = key === "pageup" ? -1 : 1;
          let target = Math.max(0, Math.min(rows.length - 1, rowIndex + step * pageSize));
          while (rows[target]?.kind === "folder") target += step;
          const row = rows[target];
          next =
            row?.kind === "file"
              ? visibleIds.indexOf(row.file.id)
              : step < 0
                ? 0
                : visibleIds.length - 1;
        }
        event.preventDefault();
        const id = visibleIds[next];
        const nextRow = rows.findIndex((item) => item.kind === "file" && item.file.id === id);
        focusRow.current = nextRow;
        virtual.reveal(nextRow);
        const button = virtual.ref.current?.querySelector<HTMLButtonElement>(
          `[data-file-row-index="${nextRow}"] .file-select`,
        );
        if (button) {
          button.focus({ preventScroll: true });
          focusRow.current = null;
        }
        if (!modifier || event.shiftKey) select(id, event.shiftKey, modifier);
      }
    }
  }

  return (
    <section
      id={id}
      className={`file-group scope-${kind}`}
      data-expanded={expanded}
      data-empty={!filtered.length}
      aria-label={t(inIndex ? "stagedFiles" : "unstagedFiles")}
      onKeyDown={handleKey}
    >
      <header className="group-header">
        <button
          ref={groupToggle}
          className="group-toggle"
          aria-expanded={expanded}
          onClick={() => {
            // Capture before unmounting: detached elements may report zero,
            // and a programmatic scroll event may not have arrived yet.
            if (scroll.current) savedScrollTop.current = scroll.current.scrollTop;
            onToggle();
          }}
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          {inIndex ? <GitCommitHorizontal size={15} /> : <FileCode2 size={15} />}
          <span>{t(kind)}</span>
          <span className="group-count">{files.length}</span>
        </button>
        <div className="group-actions">
          <button
            type="button"
            className="icon-button"
            disabled={!active || !selectedFiles.length}
            onClick={() => void copyPaths()}
            aria-label={copyLabel}
            title={t("shortcutLabel", { label: copyLabel, shortcut: `${shortcut}⇧C` })}
            aria-keyshortcuts={mac ? "Meta+Shift+C" : "Control+Shift+C"}
          >
            <Copy size={14} />
          </button>
          {(query.length > 0 || filter !== "all") && (
            <button
              className="text-button"
              disabled={busy || !filtered.length}
              onClick={() => {
                if (filtered.length)
                  applyFileAction({
                    kind: inIndex ? "unstageFiles" : "stageFiles",
                    ids: filtered.map((file) => file.id),
                  });
              }}
            >
              {t(inIndex ? "unstageFiltered" : "stageFiltered", { count: filtered.length })}
            </button>
          )}
          {selectedIds.length > 1 && (
            <button
              className="text-button"
              disabled={busy}
              onClick={applySelected}
              title={t("shortcutLabel", { label: applyLabel, shortcut: applyShortcut })}
              aria-keyshortcuts={mac ? "Meta+Shift+Enter" : "Control+Shift+Enter"}
            >
              {applyLabel}
            </button>
          )}
          <button
            className="text-button"
            disabled={busy || !files.length}
            onClick={() => applyFileAction({ kind: inIndex ? "unstageAll" : "stageAll" })}
          >
            {t(inIndex ? "unstageAll" : "stageAll")}
          </button>
        </div>
      </header>
      {copyNotice?.scope === copyScope && (
        <p
          className={`file-copy-notice${copyNotice.error ? " modal-error" : ""}`}
          role={copyNotice.error ? "alert" : "status"}
        >
          {t(copyNotice.message.key, copyNotice.message.values)}
        </p>
      )}
      {expanded && (
        <div
          className="file-group-content"
          ref={virtual.ref}
          onFocusCapture={(event) => {
            const element = event.target;
            focusedControl.current =
              element instanceof HTMLButtonElement && element.closest("[data-file-row-index]")
                ? { element, scope: focusScope }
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
          onScroll={(event) => {
            savedScrollTop.current = event.currentTarget.scrollTop;
            virtual.measure();
          }}
        >
          {rows.length ? (
            <>
              <div aria-hidden="true" style={{ height: virtual.before }} />
              {rows.slice(virtual.start, virtual.end).map((row, offset) => (
                <div
                  key={row.kind === "file" ? row.file.id : `folder:${row.path}`}
                  data-virtual-row
                  data-file-row-index={virtual.start + offset}
                  className="file-virtual-row"
                  style={{ paddingInlineStart: Math.min(row.depth, 8) * 12 }}
                >
                  {row.kind === "folder" ? (
                    <div className="file-folder">
                      <button
                        className="folder-toggle"
                        aria-label={t("fileFolder", { path: row.path })}
                        aria-expanded={!collapsed.has(row.path)}
                        onClick={() => {
                          const next = new Set(collapsed);
                          if (!next.delete(row.path)) next.add(row.path);
                          onCollapse(next);
                        }}
                      >
                        {collapsed.has(row.path) ? (
                          <ChevronRight size={14} />
                        ) : (
                          <ChevronDown size={14} />
                        )}
                        <span className="truncate">{row.path.split("/").at(-1)}</span>
                      </button>
                      <button
                        className="text-button"
                        aria-label={t("selectFolderFiles", { path: row.path })}
                        aria-pressed={row.files.every((file) => current?.ids.has(file.id))}
                        onClick={() =>
                          onSelect(
                            selectFile(
                              row.files[0].id,
                              inIndex,
                              new Set(row.files.map((file) => file.id)),
                            ),
                          )
                        }
                      >
                        {row.files.length}
                      </button>
                    </div>
                  ) : (
                    <FileRow
                      file={row.file}
                      inIndex={inIndex}
                      selected={current?.ids.has(row.file.id) ?? false}
                      preview={current?.id === row.file.id}
                      busy={busy}
                      onSelect={(event) => {
                        event.currentTarget.focus();
                        select(row.file.id, event.shiftKey, mac ? event.metaKey : event.ctrlKey);
                      }}
                      onStage={() =>
                        applyFileAction({ kind: inIndex ? "unstage" : "stage", id: row.file.id })
                      }
                      onDiscard={
                        onDiscard && canDiscard(row.file) ? () => onDiscard(row.file) : undefined
                      }
                    />
                  )}
                </div>
              ))}
              <div aria-hidden="true" style={{ height: virtual.after }} />
            </>
          ) : (
            <p className="empty-list">
              {query || filter !== "all"
                ? t("noMatchingFiles")
                : inIndex
                  ? t("noStagedChanges")
                  : t("cleanWorktree")}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
