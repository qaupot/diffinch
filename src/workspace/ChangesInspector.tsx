import type { ChangeFilter, FileListOptions } from "../lib/file-list";
import { useMemo, type ReactNode, type RefObject } from "react";
import { useTranslation } from "../i18n";
import { ListFilter, RefreshCw, Search } from "../icons";
import { mac, shortcut, staged, unstaged, type Action, type FileChange } from "../lib/git";
import { isComposing } from "../lib/keyboard";
import PaneDivider from "../PaneDivider";
import FileSection from "./FileSection";
import type { WorkspaceSelection } from "./types";

export default function ChangesInspector({
  id,
  files,
  selection,
  onSelect,
  onDiscard,
  busy,
  inFlight,
  action,
  onRefresh,
  query,
  onQuery,
  searchVisible,
  onSearchVisibleChange,
  searchInput,
  saveFileSplit,
  groups,
  options,
  setOptions,
  onToggleGroup,
  children,
  active = true,
}: {
  id: string;
  files: FileChange[];
  selection: WorkspaceSelection | null;
  onSelect: (selection: WorkspaceSelection) => void;
  onDiscard?: (file: FileChange) => void;
  busy: boolean;
  inFlight: RefObject<boolean>;
  action: (action: Action) => Promise<void>;
  onRefresh: () => void;
  query: string;
  onQuery: (query: string) => void;
  searchVisible: boolean;
  onSearchVisibleChange: (visible: boolean) => void;
  searchInput: RefObject<HTMLInputElement | null>;
  saveFileSplit: (ratio: number | null) => void;
  groups: { unstaged: boolean; staged: boolean };
  options: FileListOptions;
  setOptions: (options: FileListOptions) => void;
  onToggleGroup: (kind: "unstaged" | "staged") => void;
  children: ReactNode;
  active?: boolean;
}) {
  const { t } = useTranslation();
  const { tree, filter, collapsed } = options;
  const inWorktree = useMemo(() => files.filter(unstaged), [files]);
  const onIndex = useMemo(() => files.filter(staged), [files]);
  return (
    <section
      id={id}
      className="inspector changes-inspector"
      aria-label={t("workingTreeFiles")}
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          isComposing(event.nativeEvent) ||
          event.altKey ||
          event.shiftKey ||
          !(mac ? event.metaKey : event.ctrlKey) ||
          event.key.toLowerCase() !== "f"
        )
          return;
        event.preventDefault();
        onSearchVisibleChange(true);
        window.setTimeout(() => {
          searchInput.current?.focus();
          searchInput.current?.select();
        }, 0);
      }}
    >
      <div className="inspector-heading">
        <div>
          <h2>{t("changes")}</h2>
          <p>
            {t(files.length === 1 ? "oneFileChanged" : "filesChanged", {
              count: files.length,
            })}
          </p>
        </div>
        <div className="inspector-controls">
          <button
            className="icon-button"
            title={t("filter", { shortcut: `${shortcut}F` })}
            aria-pressed={searchVisible}
            onClick={() => {
              onSearchVisibleChange(!searchVisible);
              onQuery("");
              if (!searchVisible) window.setTimeout(() => searchInput.current?.focus(), 0);
            }}
          >
            <ListFilter size={18} />
          </button>
          <button
            className="icon-button"
            title={t("refresh", { shortcut: `${shortcut}R` })}
            disabled={busy}
            onClick={onRefresh}
          >
            <RefreshCw size={15} className={busy ? "spin" : ""} />
          </button>
        </div>
      </div>
      {searchVisible && (
        <label className="search-box">
          <Search size={15} />
          <input
            ref={searchInput}
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            placeholder={t("filterFiles")}
            aria-label={t("filterFiles")}
          />
        </label>
      )}
      <div className="file-list-options">
        <button
          className="plain-button"
          aria-pressed={tree}
          onClick={() => setOptions({ ...options, tree: !tree })}
        >
          {t(tree ? "fileTree" : "fileList")}
        </button>
        <select
          aria-label={t("changeType")}
          value={filter}
          onChange={(event) =>
            setOptions({ ...options, filter: event.target.value as ChangeFilter })
          }
        >
          {(
            [
              ["all", "allChangeTypes"],
              ["A", "added"],
              ["M", "modified"],
              ["D", "deleted"],
              ["R", "renamed"],
              ["C", "copied"],
              ["T", "typeChanged"],
              ["?", "untracked"],
              ["U", "conflict"],
            ] as const
          ).map(([value, label]) => (
            <option key={value} value={value}>
              {t(label)}
            </option>
          ))}
        </select>
      </div>
      <div className="inspector-scroll">
        <div className="file-groups" data-resizable={groups.unstaged && groups.staged}>
          <FileSection
            id={`${id}-unstaged`}
            kind="unstaged"
            collapsed={collapsed.unstaged}
            onCollapse={(next) =>
              setOptions({ ...options, collapsed: { ...collapsed, unstaged: next } })
            }
            onDiscard={onDiscard}
            files={inWorktree}
            expanded={groups.unstaged}
            onToggle={() => onToggleGroup("unstaged")}
            query={query}
            tree={tree}
            filter={filter}
            selection={selection}
            onSelect={onSelect}
            busy={busy}
            inFlight={inFlight}
            action={action}
            active={active}
          />
          {groups.unstaged && groups.staged && (
            <PaneDivider
              controls={`${id}-unstaged ${id}-staged`}
              label={t("fileGroupsSplit")}
              title={t("resizeFileGroups")}
              onResize={(height, _axis, available) =>
                saveFileSplit(height === null ? null : height / available)
              }
            />
          )}
          <FileSection
            id={`${id}-staged`}
            kind="staged"
            collapsed={collapsed.staged}
            onCollapse={(next) =>
              setOptions({ ...options, collapsed: { ...collapsed, staged: next } })
            }
            files={onIndex}
            expanded={groups.staged}
            onToggle={() => onToggleGroup("staged")}
            query={query}
            tree={tree}
            filter={filter}
            selection={selection}
            onSelect={onSelect}
            busy={busy}
            inFlight={inFlight}
            action={action}
            active={active}
          />
        </div>
      </div>

      {children}
    </section>
  );
}
