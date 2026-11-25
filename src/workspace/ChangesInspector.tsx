import type { ReactNode, RefObject } from "react";
import { useTranslation } from "../i18n";
import { ListFilter, RefreshCw, Search } from "../icons";
import { mac, shortcut, staged, unstaged, type Action, type FileChange } from "../lib/git";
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
  onToggleGroup,
  children,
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
  onToggleGroup: (kind: "unstaged" | "staged") => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const inWorktree = files.filter(unstaged);
  const onIndex = files.filter(staged);
  return (
    <section
      id={id}
      className="inspector changes-inspector"
      aria-label={t("workingTreeFiles")}
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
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
      <div className="inspector-scroll">
        <div className="file-groups" data-resizable={groups.unstaged && groups.staged}>
          <FileSection
            id={`${id}-unstaged`}
            kind="unstaged"
            onDiscard={onDiscard}
            files={inWorktree}
            expanded={groups.unstaged}
            onToggle={() => onToggleGroup("unstaged")}
            query={query}
            selection={selection}
            onSelect={onSelect}
            busy={busy}
            inFlight={inFlight}
            action={action}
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
            files={onIndex}
            expanded={groups.staged}
            onToggle={() => onToggleGroup("staged")}
            query={query}
            selection={selection}
            onSelect={onSelect}
            busy={busy}
            inFlight={inFlight}
            action={action}
          />
        </div>
      </div>

      {children}
    </section>
  );
}
