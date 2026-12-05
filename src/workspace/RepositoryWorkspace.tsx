import {
  lazy,
  memo,
  type ComponentProps,
  Suspense,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { version as appVersion } from "../../package.json";
import BranchSidebar from "../BranchSidebar";
import ConflictView, { type ConflictDrafts } from "../ConflictView";
import DiffView from "../DiffView";
import ExternalTools from "../dialogs/ExternalTools";
import { readEditor } from "../lib/external-tools";
import type { FileListOptions } from "../lib/file-list";
import Notice from "../Notice";
import PaneDivider, { type PaneAxis } from "../PaneDivider";
import PopupMenu from "../PopupMenu";
import ReferenceSidebar from "../ReferenceSidebar";
import RepositoryNavigation from "../RepositoryNavigation";
import SidebarDivider from "../SidebarDivider";
import { useTranslation } from "../i18n";
import { type Locale, type MessageKey } from "../i18n/messages";
import {
  Archive,
  ArrowDown,
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleDot,
  Cloud,
  Code2,
  FileCode2,
  Folder,
  FolderGit2,
  GitBranch,
  GitMerge,
  History,
  KeyRound,
  Plus,
  Search,
  Settings2,
  Tag,
} from "../icons";
import { branchRef } from "../lib/branches";
import { commitAuthor } from "../lib/commits";
import {
  basename,
  canDiscard,
  historyLimit,
  historyPageSize,
  mac,
  native,
  repositoryName,
  shortcut,
  staged,
  unstaged,
  type Branch,
  type SearchCommit,
  type Snapshot,
} from "../lib/git";
import OperationProgress, { OperationContext } from "./OperationProgress";
import CommitComposer, { useCommitDraft } from "./CommitComposer";
import ChangesInspector from "./ChangesInspector";
import SyncToolbar from "./SyncToolbar";
import WorkspaceDialogHost from "./WorkspaceDialogHost";
import SigningPassphrase from "../dialogs/SigningPassphrase";
import WorkspaceTitlebar from "./WorkspaceTitlebar";
import { useCommitActions } from "./useCommitActions";
import { useReferenceActions } from "./useReferenceActions";
import { useWorkspaceShortcuts } from "./useWorkspaceShortcuts";
import { chooseSelection } from "./selection";
import type { RepositoryTab, Theme, View, WorkspaceMenu, WorkspaceNotice } from "./types";
import { useGitActivity } from "./useGitActivity";
import { useGitOperations } from "./useGitOperations";
import { useRepositoryDiff } from "./useRepositoryDiff";
import { useRepositoryState } from "./useRepositoryState";
import { useWorkspaceDialogs } from "./useWorkspaceDialogs";

const RepositoryReview = lazy(() => import("../RepositoryReview"));
const ActivityView = lazy(() => import("./ActivityView"));
const ConflictDraftsView = lazy(() => import("./ConflictDraftsView"));
const ComparisonView = lazy(() => import("../ComparisonView"));
const FileHistoryView = lazy(() => import("../FileHistoryView"));
const FindCommits = lazy(() => import("../FindCommits"));
const HistoryGraph = lazy(() => import("../HistoryGraph"));
const RepositoryDetails = lazy(() => import("./RepositoryDetails"));

const nav = [
  { id: "changes", icon: FileCode2 },
  { id: "history", icon: History },
  { id: "find", icon: Search },
  { id: "compare", icon: GitMerge },
  { id: "fileHistory", icon: FileCode2 },
  { id: "syncPreview", icon: Cloud },
  { id: "reflog", icon: History },
  { id: "activity", icon: History },
  { id: "conflictDrafts", icon: FileCode2 },
  { id: "branches", icon: GitBranch },
  { id: "worktrees", icon: FolderGit2 },
  { id: "stashes", icon: Archive },
  { id: "tags", icon: Tag },
  { id: "remotes", icon: Cloud },
  { id: "submodules", icon: FolderGit2 },
  { id: "subtrees", icon: GitMerge },
  { id: "lfs", icon: Archive },
] as const;
const operationLabel = {
  merge: "operationMerge",
  rebase: "operationRebase",
  "cherry-pick": "operationCherryPick",
  revert: "operationRevert",
} as const;

function RepositoryWorkspace({
  tab,
  active,
  restoring,
  acceptRepo,
  forgetWorktree,
  repositoryControls,
  syncControls,
  onActivate,
  recents,
  split,
  setLayout,
  saveChangesWidth,
  saveSidebarWidth,
  saveFileSplit,
  saveHistorySize,
  theme,
  setTheme,
  locale,
  setLocale,
  onAbout,
  onUnsavedChange,
  onOperationChange,
  onChangeCount,
}: {
  tab: RepositoryTab;
  active: boolean;
  restoring: boolean;
  acceptRepo: (snapshot: Snapshot, message?: MessageKey, sourcePath?: string) => void;
  forgetWorktree: (path: string) => void;
  repositoryControls: HTMLElement | null;
  syncControls: HTMLElement | null;
  onActivate: (path: string) => void;
  recents: string[];
  split: boolean;
  setLayout: (split: boolean) => void;
  saveChangesWidth: (width: number | null) => void;
  saveFileSplit: (ratio: number | null) => void;
  saveSidebarWidth: (width: number | null) => void;
  saveHistorySize: (size: number | null, axis: PaneAxis) => void;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  locale: Locale;
  setLocale: (locale: Locale) => void;
  onAbout: () => void;
  onUnsavedChange?: (path: string, dirty: boolean) => void;
  onOperationChange?: (path: string, running: boolean) => void;
  onChangeCount?: (tab: RepositoryTab, count: number | null) => void;
}) {
  const { t, dateTime } = useTranslation();
  const changesId = useId();
  const sidebarId = useId();
  const historyId = useId();
  const diffId = useId();
  const [conflictDrafts] = useState<ConflictDrafts>(() => new Map());
  const [draftCount, setDraftCount] = useState(0);
  const [incoming, setIncoming] = useState(false);
  const [historyDiffVisible, setHistoryDiffVisible] = useState(false);
  const [toolsVisible, setToolsVisible] = useState(false);
  const [historyFile, setHistoryFile] = useState<string | undefined>();
  const [notice, setNotice] = useState<WorkspaceNotice | null>(null);
  const activity = useGitActivity(restoring, setNotice);
  const { busy, inFlight } = activity;
  const operationRunning = activity.transfer !== null;
  useLayoutEffect(() => {
    onOperationChange?.(tab.snapshot.path, operationRunning);
  }, [onOperationChange, tab.snapshot.path, operationRunning]);
  useLayoutEffect(
    () => () => onOperationChange?.(tab.snapshot.path, false),
    [onOperationChange, tab.snapshot.path],
  );
  const [query, setQuery] = useState("");
  const [searchVisible, setSearchVisible] = useState(false);
  const [findRequest, setFindRequest] = useState(0);
  const [findQuery, setFindQuery] = useState("");
  const [foundCommit, setFoundCommit] = useState<SearchCommit | null>(null);
  const [fileQuery, setFileQuery] = useState("");
  const [fileListOptions, setFileListOptions] = useState<FileListOptions>(() => ({
    tree: false,
    filter: "all",
    collapsed: { staged: new Set(), unstaged: new Set() },
  }));
  const [groups, setGroups] = useState({ unstaged: true, staged: true });
  const [menu, setMenu] = useState<WorkspaceMenu>(null);
  const dialogs = useWorkspaceDialogs(() => setMenu(null));
  const { modal, showModal, ask } = dialogs;
  const draft = useCommitDraft(tab.snapshot.settings.signCommits);
  const { sign } = draft;
  const reportConflictDrafts = () => {
    setDraftCount(conflictDrafts.size);
    onUnsavedChange?.(
      tab.snapshot.path,
      !!(conflictDrafts.size || draft.summary || draft.description),
    );
  };
  useLayoutEffect(() => {
    onUnsavedChange?.(tab.snapshot.path, !!(draftCount || draft.summary || draft.description));
  }, [onUnsavedChange, tab.snapshot.path, draftCount, draft.summary, draft.description]);
  useLayoutEffect(
    () => () => onUnsavedChange?.(tab.snapshot.path, false),
    [onUnsavedChange, tab.snapshot.path],
  );
  const [scrollRequest, setScrollRequest] = useState(0);
  const searchInput = useRef<HTMLInputElement>(null);
  const fileSearchInput = useRef<HTMLInputElement>(null);
  const repository = useRepositoryState({
    tab,
    active,
    restoring,
    pauseRefresh: modal === "deleteRemoteRef",
    activity,
    setNotice,
    onChangeCount,
  });
  const {
    repo,
    hiddenBranches,
    graphRepo,
    view,
    setView,
    navigation,
    viewRef,
    workspaceSelection,
    setSelection,
    diffRevision,
    loadingHistory,
    historyDepth,
    refresh,
    extendHistory,
    changeBranchVisibility,
    updateBranchVisibility,
  } = repository;

  const { openRepo, action, cloneRepository, confirmDiscard, signing } = useGitOperations({
    repository,
    activity,
    dialogs,
    draft,
    restoring,
    acceptRepo,
    forgetWorktree,
    closeMenu: () => setMenu(null),
    onConflict: () => navigate("changes"),
    onConflictResolved: (id) => {
      conflictDrafts.delete(id);
      reportConflictDrafts();
    },
    setNotice,
  });
  useEffect(() => {
    if (signing.prompt) onActivate(tab.snapshot.path);
  }, [signing.prompt, onActivate, tab.snapshot.path]);

  const isEmpty = !repo.path;
  const graphChangesVisible =
    view === "history" &&
    historyDiffVisible &&
    (workspaceSelection?.kind === "changes" || workspaceSelection?.kind === "file");
  const diffVisible =
    view === "changes" || view === "find" || (view === "history" && historyDiffVisible);
  const {
    selection,
    selectionKey,
    page,
    setDiffPage,
    currentDiff,
    previewDiff,
    retryDiff,
    file,
    conflictFile,
    ignoreWhitespace,
    setIgnoreWhitespace,
    context,
    setContext,
    parent,
    setParent,
  } = useRepositoryDiff(repository, active && !busy, diffVisible, foundCommit);
  const branch = repo.status.branch;
  const stagedCount = useMemo(() => repo.status.files.filter(staged).length, [repo.status.files]);
  const unstagedCount = useMemo(
    () => repo.status.files.filter(unstaged).length,
    [repo.status.files],
  );
  const commit =
    view === "find"
      ? foundCommit
      : selection?.kind === "commit"
        ? graphRepo.commits.find((candidate) => candidate.id === selection.id)
        : undefined;
  const localBranches = repo.branches.filter((item) => !item.remote);
  const remoteBranches = repo.branches.filter((item) => item.remote);
  const { canCommit, changeAmend, performCommit, commitCommand } = useCommitActions({
    repo,
    active,
    activity,
    dialogs,
    draft,
    restoring,
    action,
    setNotice,
  });
  const references = useReferenceActions({
    repo,
    dialogs,
    action,
    closeMenu: () => setMenu(null),
  });
  const {
    switchBranch,
    deleteBranch,
    deleteTag,
    dropStash,
    branchCommand,
    submitPush,
    submitForcePush,
  } = references;

  useEffect(() => {
    if (!active) setMenu(null);
  }, [active]);

  async function showAllBranches() {
    if (restoring || inFlight.current) return;
    const visit = navigation.current;
    const result = hiddenBranches.length
      ? await updateBranchVisibility([])
      : { snapshot: graphRepo };
    if (!result || visit !== navigation.current) return;
    navigate("history");
    setSelection((current) => chooseSelection(result.snapshot, "history", current));
    setScrollRequest((request) => request + 1);
  }

  async function jumpToCommit({
    id,
    label,
    branch: targetBranch,
  }: {
    id: string;
    label: string;
    branch?: Branch;
  }) {
    if (inFlight.current) return;
    let snapshot = repo.path ? repo : graphRepo;
    let hidden = hiddenBranches;
    const target =
      targetBranch ?? (label === "HEAD" ? repo.branches.find((item) => item.current) : undefined);
    if (target && hiddenBranches.includes(branchRef(target))) {
      const visit = navigation.current;
      const revealed = await changeBranchVisibility([target], true);
      if (!revealed || visit !== navigation.current) return;
      snapshot = revealed.snapshot;
      hidden = revealed.hidden;
    }
    navigate("history");
    if (
      !snapshot.commits.some((commit) => commit.id === id) &&
      snapshot.hasOlderCommits &&
      historyDepth.current < historyLimit
    ) {
      const extended = await extendHistory(historyLimit, snapshot, id, hidden);
      if (!extended || viewRef.current !== "history") return;
      snapshot = extended;
    }
    if (snapshot.commits.some((commit) => commit.id === id)) {
      setSelection({ kind: "commit", id });
      setScrollRequest((request) => request + 1);
    } else {
      setNotice({ message: { key: "commitNotLoaded", values: { ref: label } }, error: true });
    }
  }

  function navigate(next: View) {
    setView(next);
    setQuery("");
    setFileQuery("");
    setSearchVisible(false);
    setMenu(null);
    if (next === "changes" || next === "history")
      setSelection((current) =>
        chooseSelection(next === "history" ? graphRepo : repo, next, current),
      );
  }

  function openFind() {
    setFindQuery("");
    navigate("find");
    setFindRequest((request) => request + 1);
  }

  function findFiles() {
    if (!graphChangesVisible) navigate("changes");
    setSearchVisible(true);
    window.setTimeout(() => fileSearchInput.current?.focus(), 0);
  }

  function showSettings() {
    showModal("settings", repo.settings);
  }

  useWorkspaceShortcuts({
    active,
    isEmpty,
    modalOpen: modal !== null,
    view,
    changesVisible: view === "changes" || graphChangesVisible,
    searchInput: view === "changes" ? fileSearchInput : searchInput,
    onDismiss: () => {
      setMenu(null);
      setNotice(null);
    },
    onOpen: () => void openRepo("open"),
    onRefresh: () => void refresh(),
    onFind: openFind,
    onFilterFiles: () => setSearchVisible(true),
    onCommit: performCommit,
    onSettings: showSettings,
  });

  const detailsView =
    view !== "changes" &&
    view !== "history" &&
    view !== "compare" &&
    view !== "find" &&
    view !== "fileHistory";
  const operation = repo.operation ? t(operationLabel[repo.operation]) : null;
  const changesSelection = selection?.kind === "changes" ? selection : null;
  const changesCount = changesSelection?.id === "staged" ? stagedCount : unstagedCount;
  const displayName = changesSelection
    ? t(changesSelection.id === "staged" ? "stagedChanges" : "currentChanges")
    : file
      ? basename(file.path)
      : commit
        ? commit.subject || t("noSubject")
        : view === "find"
          ? t("findCommits")
          : view === "history"
            ? t("commitGraph")
            : t("changes");
  const displaySubtitle = file
    ? file.originalPath
      ? `${file.originalPath} → ${file.path}`
      : file.path
    : commit
      ? `${commit.shortId} · ${commitAuthor(commit)} · ${dateTime(commit.date)}`
      : changesSelection
        ? t(changesCount === 1 ? "oneFileChanged" : "filesChanged", { count: changesCount })
        : undefined;
  const loadingView = (
    <div className="review-empty" role="status">
      <p>{t("working")}</p>
    </div>
  );
  const changesInspector = (
    <ChangesInspector
      id={changesId}
      active={active}
      files={repo.status.files}
      selection={workspaceSelection}
      onSelect={setSelection}
      onDiscard={active ? confirmDiscard : undefined}
      busy={busy}
      inFlight={inFlight}
      action={action}
      onRefresh={() => void refresh()}
      query={fileQuery}
      options={fileListOptions}
      setOptions={setFileListOptions}
      onQuery={setFileQuery}
      searchVisible={searchVisible}
      onSearchVisibleChange={setSearchVisible}
      searchInput={fileSearchInput}
      saveFileSplit={saveFileSplit}
      groups={groups}
      onToggleGroup={(kind) => setGroups((current) => ({ ...current, [kind]: !current[kind] }))}
    >
      <CommitComposer
        draft={draft}
        repo={repo}
        busy={busy}
        canCommit={canCommit}
        onCommit={performCommit}
        onSettings={showSettings}
        onAmendChange={(checked) => {
          void changeAmend(checked);
        }}
        discard={
          <>
            {file && canDiscard(file) && selection?.kind === "file" && !selection.staged && (
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => void confirmDiscard(file)}
              >
                {t("discard")}
              </button>
            )}
          </>
        }
      />
    </ChangesInspector>
  );
  const changesDivider = (
    <PaneDivider
      key="changes"
      controls={changesId}
      label={t("changesPaneWidth")}
      title={t("resizeChangesPane")}
      onResize={saveChangesWidth}
    />
  );
  const review = conflictFile ? (
    <ConflictView
      key={conflictFile.id}
      active={active}
      path={repo.path}
      drafts={conflictDrafts}
      onDraftChange={reportConflictDrafts}
      file={conflictFile}
      busy={busy}
      action={action}
      onEditor={() =>
        void action({
          kind: "openEditor",
          target: { kind: "change", id: conflictFile.id },
          editor: readEditor(),
        })
      }
      onTools={() => setToolsVisible(true)}
    />
  ) : (
    <DiffView
      id={diffId}
      active={active}
      fileTools={
        file && (
          <PopupMenu
            open={menu === "fileTools"}
            onOpenChange={(open) => setMenu(open ? "fileTools" : null)}
            label={t("externalTools")}
            trigger={<FileCode2 size={16} />}
          >
            <button
              disabled={busy}
              onClick={() => {
                setMenu(null);
                void action({
                  kind: "openEditor",
                  target: { kind: "change", id: file.id },
                  editor: readEditor(),
                });
              }}
            >
              {t("openInEditor")}
            </button>
            <button
              disabled={file.historyPath === null}
              title={file.historyPath === null ? t("fileHistoryPathUnsupported") : undefined}
              onClick={() => {
                if (file.historyPath === null) return;
                setMenu(null);
                setHistoryFile(file.historyPath);
                navigate("fileHistory");
              }}
            >
              {t("fileHistory")}
            </button>
            <button
              onClick={() => {
                setMenu(null);
                setToolsVisible(true);
              }}
            >
              {t("externalTools")}
            </button>
          </PopupMenu>
        )
      }
      title={displayName}
      subtitle={displaySubtitle}
      diff={previewDiff}
      pending={!!selection && !currentDiff}
      error={currentDiff?.error ?? null}
      onRetry={active && !busy ? retryDiff : undefined}
      split={split}
      setSplit={setLayout}
      selection={selection}
      busy={busy}
      action={action}
      page={page}
      loadMore={() => setDiffPage({ selection: selectionKey, page: page + 1 })}
      ignoreWhitespace={ignoreWhitespace}
      context={context}
      setContext={setContext}
      parents={commit?.parents}
      parent={parent}
      setParent={setParent}
      setIgnoreWhitespace={setIgnoreWhitespace}
    />
  );
  return (
    <div
      className={`workspace ${native && mac ? "native-mac" : ""}`}
      hidden={!active}
      onClick={() => {
        if (menu) setMenu(null);
      }}
    >
      <WorkspaceTitlebar
        repositoryName={isEmpty ? null : repo.name}
        view={view}
        theme={theme}
        setTheme={setTheme}
        locale={locale}
        setLocale={setLocale}
        onManual={() => showModal("manual")}
        onAbout={onAbout}
        onSettings={showSettings}
      />

      {active &&
        repositoryControls &&
        createPortal(
          <PopupMenu
            open={menu === "repo"}
            onOpenChange={(open) =>
              setMenu((current) => (open ? "repo" : current === "repo" ? null : current))
            }
            label={t("addRepository")}
            className="repository-add"
            buttonClassName="icon-button"
            panelClassName="repo-menu"
            trigger={<Plus size={17} />}
          >
            <button disabled={busy} onClick={() => openRepo("open")}>
              <Folder size={15} />
              {t("openRepository")}
              <span className="menu-shortcut">{shortcut}O</span>
            </button>
            <button disabled={busy} onClick={() => showModal("clone")}>
              <ArrowDown size={15} />
              {t("cloneRepository")}
            </button>
            <button disabled={busy} onClick={() => openRepo("init")}>
              <Plus size={15} />
              {t("initRepository")}
            </button>
            {recents.length > 0 && (
              <>
                <div className="menu-label">{t("recentRepositories")}</div>
                {recents.map((path) => (
                  <button
                    key={path}
                    disabled={busy}
                    title={path}
                    onClick={() => openRepo("open", path)}
                  >
                    <FolderGit2 size={15} />
                    <span className="truncate">{repositoryName(path)}</span>
                  </button>
                ))}
              </>
            )}
          </PopupMenu>,
          repositoryControls,
        )}
      {active &&
        syncControls &&
        !isEmpty &&
        createPortal(
          <SyncToolbar
            repo={repo}
            busy={busy}
            menu={menu}
            setMenu={setMenu}
            openFind={openFind}
            findFiles={findFiles}
            action={action}
            onPreview={(value) => {
              setIncoming(value);
              navigate("syncPreview");
            }}
            submitPush={submitPush}
            submitForcePush={submitForcePush}
            dialogs={dialogs}
          />,
          syncControls,
        )}

      {operation && (
        <div className="operation-bar">
          <GitMerge size={16} />
          <span>{t("operationInProgress", { operation })}</span>
          <button
            className="plain-button"
            disabled={busy || repo.status.files.some((file) => file.conflict)}
            onClick={() => action({ kind: "continueOperation" })}
          >
            {t("continue")}
          </button>
          {repo.operation === "rebase" && (
            <button
              className="plain-button"
              disabled={busy}
              onClick={() =>
                ask({
                  title: "skipRebaseQuestion",
                  message: { key: "skipRebaseDescription" },
                  label: "skipRebase",
                  destructive: true,
                  action: { kind: "skipRebase" },
                })
              }
            >
              {t("skipRebase")}
            </button>
          )}
          <button
            className="plain-button"
            disabled={busy}
            onClick={() =>
              ask({
                title: { key: "abortOperationQuestion", values: { operation } },
                message: { key: "abortOperationDescription" },
                label: "abortOperation",
                destructive: true,
                action: { kind: "abortOperation" },
              })
            }
          >
            {t("abort")}
          </button>
        </div>
      )}

      <OperationProgress activity={activity} />

      {isEmpty ? (
        <main className="repository-start" aria-busy={restoring}>
          <div className="repository-start-content">
            <FolderGit2 size={36} className="muted" aria-hidden="true" />
            <h1>{t(restoring ? "restoreRepositories" : "noRepositoryOpen")}</h1>
            {!restoring && (
              <>
                <p className="muted">{t("openRepositoryHelp")}</p>
                <div className="repository-start-actions">
                  <button
                    className="primary-button"
                    disabled={busy}
                    onClick={() => openRepo("open")}
                  >
                    <Folder size={16} />
                    {t("openRepository")}
                    <kbd>{shortcut}O</kbd>
                  </button>
                  <button
                    className="plain-button"
                    disabled={busy}
                    onClick={() => showModal("clone")}
                  >
                    <ArrowDown size={16} />
                    {t("cloneRepository")}
                  </button>
                  <button className="plain-button" disabled={busy} onClick={() => openRepo("init")}>
                    <Plus size={16} />
                    {t("initRepository")}
                  </button>
                </div>
                {recents.length > 0 && (
                  <section
                    className="repository-start-recents"
                    aria-label={t("recentRepositories")}
                  >
                    <h2>{t("recentRepositories")}</h2>
                    {recents.map((path) => (
                      <button
                        key={path}
                        disabled={busy}
                        title={path}
                        onClick={() => openRepo("open", path)}
                      >
                        <FolderGit2 size={16} />
                        <span>
                          <strong className="truncate">{repositoryName(path)}</strong>
                          <span className="truncate muted">{path}</span>
                        </span>
                      </button>
                    ))}
                  </section>
                )}
              </>
            )}
          </div>
        </main>
      ) : (
        <div
          className={`body ${detailsView || view === "compare" || view === "fileHistory" ? "details-layout" : graphChangesVisible ? "history-changes-layout" : view === "history" && !historyDiffVisible ? "graph-only-layout" : view === "history" || view === "find" ? "history-layout" : "changes-layout"}`}
        >
          <aside id={sidebarId} className="sidebar" aria-label={t("repositoryNavigation")}>
            <div className="sidebar-branch">
              <PopupMenu
                open={menu === "branch"}
                onOpenChange={(open) =>
                  setMenu((current) => (open ? "branch" : current === "branch" ? null : current))
                }
                label={branch ?? t("detachedHead")}
                buttonClassName="toolbar-button branch-picker"
                panelClassName="branch-menu"
                trigger={
                  <>
                    <GitBranch size={16} />
                    <span className="truncate">{branch ?? t("detachedHead")}</span>
                    <ChevronDown size={13} className="muted" />
                  </>
                }
              >
                {(
                  [
                    {
                      scope: "local",
                      items: localBranches,
                      label: "localBranches",
                      Icon: GitBranch,
                    },
                    {
                      scope: "remote",
                      items: remoteBranches,
                      label: "remoteBranches",
                      Icon: Cloud,
                    },
                  ] as const
                ).map(({ scope, items, label, Icon }) => (
                  <section
                    key={scope}
                    className={`branch-menu-section scope-${scope}`}
                    aria-label={t(label)}
                  >
                    <div className="menu-label">
                      <Icon size={14} />
                      <span>{t(label)}</span>
                      <span className="group-count">{items.length}</span>
                    </div>
                    {items.map((item) => (
                      <button key={item.name} disabled={busy} onClick={() => switchBranch(item)}>
                        <Icon size={14} />
                        <span className="truncate">{item.name}</span>
                        {item.current && <Check size={14} className="menu-shortcut" />}
                      </button>
                    ))}
                    {!items.length && (
                      <p className="branch-sidebar-empty">
                        {t(scope === "remote" ? "noRemoteBranches" : "noLocalBranches")}
                      </p>
                    )}
                  </section>
                ))}
                <hr className="menu-rule" />
                <button
                  disabled={busy || !repo.status.head}
                  onClick={() => showModal("branch", { checkout: true })}
                >
                  <Plus size={15} />
                  {t("newBranch")}
                </button>
              </PopupMenu>
            </div>
            <div className="sidebar-scroll">
              <h2 className="section-label">{t("workspace")}</h2>
              <nav>
                {nav.slice(0, 5).map(({ id, icon: Icon }) => (
                  <button
                    key={id}
                    className={`nav-item ${view === id ? "current" : ""}`}
                    aria-current={view === id ? "page" : undefined}
                    title={t(id)}
                    onClick={() => navigate(id)}
                  >
                    <Icon size={17} />
                    <span>{t(id)}</span>
                    {id === "changes" && (
                      <span className="nav-count">{unstagedCount + stagedCount}</span>
                    )}
                  </button>
                ))}
              </nav>
              <RepositoryNavigation path={repo.path}>
                {nav.slice(5).map(({ id, icon: Icon }) => (
                  <button
                    key={id}
                    className={`nav-item ${view === id ? "current" : ""}`}
                    aria-current={view === id ? "page" : undefined}
                    title={t(id)}
                    onClick={() => navigate(id)}
                  >
                    <Icon size={17} />
                    <span>{t(id)}</span>
                    {id === "conflictDrafts" && <span className="nav-count">{draftCount}</span>}
                  </button>
                ))}
              </RepositoryNavigation>
              <div className="sidebar-rule" />
              <BranchSidebar
                path={repo.path}
                branches={repo.branches}
                remotes={repo.remotes}
                hidden={hiddenBranches}
                busy={busy}
                canCreate={!!repo.status.head}
                allSelected={
                  view === "history" && graphRepo.branches.length === repo.branches.length
                }
                onSelectAll={() => {
                  void showAllBranches();
                }}
                onVisibility={(items, visible) => {
                  void changeBranchVisibility(items, visible);
                }}
                onSelect={(item) => {
                  void jumpToCommit({ id: item.tip, label: item.name, branch: item });
                }}
                onCreate={() => showModal("branch", { checkout: true })}
                onDelete={deleteBranch}
                onCredentials={(remote) => showModal("credentials", { remote })}
              />
              <ReferenceSidebar
                repo={repo}
                busy={busy}
                onCreate={(kind) =>
                  showModal(kind, kind === "stash" ? { includeUntracked: true } : {})
                }
                onSelect={(target) => void jumpToCommit(target)}
                onDeleteTag={deleteTag}
                onDropStash={dropStash}
              />
            </div>
            <div className="sidebar-bottom">
              <button className="nav-item" title={t("repositorySettings")} onClick={showSettings}>
                <Settings2 size={17} />
                <span>{t("repositorySettings")}</span>
              </button>
            </div>
            <SidebarDivider controls={sidebarId} onResize={saveSidebarWidth} />
          </aside>

          {view === "compare" && (
            <Suspense fallback={loadingView}>
              <ComparisonView
                repo={repo}
                active={active && !busy}
                split={split}
                setSplit={setLayout}
                revision={diffRevision}
                searchInput={searchInput}
              />
            </Suspense>
          )}
          {view === "fileHistory" && (
            <Suspense fallback={loadingView}>
              <FileHistoryView
                path={repo.path}
                active={active && !busy}
                head={repo.status.head}
                initialFile={historyFile}
                busy={busy}
                split={split}
                setSplit={setLayout}
                searchInput={searchInput}
                action={action}
                onTools={() => setToolsVisible(true)}
                onCommit={(line) => {
                  setFindQuery(line.id);
                  navigate("find");
                }}
              />
            </Suspense>
          )}
          {!detailsView && view !== "compare" && view !== "fileHistory" && (
            <>
              {view === "find" ? (
                <Suspense fallback={loadingView}>
                  <FindCommits
                    active={active && !busy}
                    id={historyId}
                    repo={repo}
                    request={findRequest}
                    searchInput={searchInput}
                    selected={foundCommit}
                    initialQuery={findQuery}
                    onSelect={setFoundCommit}
                    onCopyCommit={commitCommand}
                  />
                </Suspense>
              ) : view === "history" ? (
                <Suspense fallback={loadingView}>
                  <HistoryGraph
                    id={historyId}
                    active={active}
                    repo={graphRepo}
                    filtered={graphRepo.branches.length !== repo.branches.length}
                    query={query}
                    searchInput={searchInput}
                    selectedId={
                      selection?.kind === "file"
                        ? selection.staged
                          ? "staged"
                          : "unstaged"
                        : (changesSelection?.id ?? commit?.id)
                    }
                    scrollRequest={scrollRequest}
                    busy={busy}
                    loadingHistory={loadingHistory}
                    onQuery={setQuery}
                    onSelect={(next) => {
                      setSelection(next);
                      if (next.kind === "changes") setHistoryDiffVisible(true);
                    }}
                    diffId={graphChangesVisible ? `${diffId}-changes` : diffId}
                    diffVisible={historyDiffVisible}
                    onToggleDiff={() => setHistoryDiffVisible((visible) => !visible)}
                    onJump={jumpToCommit}
                    onLoadMore={() =>
                      extendHistory(Math.min(historyDepth.current + historyPageSize, historyLimit))
                    }
                    onRefresh={refresh}
                    onCommitCommand={commitCommand}
                    onBranchCommand={branchCommand}
                    onDeleteTag={deleteTag}
                    onDropStash={dropStash}
                  />
                </Suspense>
              ) : (
                changesInspector
              )}
              {diffVisible && (
                <>
                  {view === "history" || view === "find" ? (
                    <PaneDivider
                      key="history"
                      controls={historyId}
                      label={t(view === "find" ? "searchResultsSize" : "commitGraphSize")}
                      title={t(view === "find" ? "resizeSearchResults" : "resizeCommitGraph")}
                      onResize={saveHistorySize}
                    />
                  ) : (
                    changesDivider
                  )}
                  {graphChangesVisible ? (
                    <div id={`${diffId}-changes`} className="history-changes-review">
                      {changesInspector}
                      {changesDivider}
                      {review}
                    </div>
                  ) : (
                    review
                  )}
                </>
              )}
            </>
          )}

          {(view === "syncPreview" || view === "reflog") && (
            <Suspense fallback={loadingView}>
              <RepositoryReview
                key={view}
                repo={repo}
                kind={view === "reflog" ? "reflog" : "sync"}
                incoming={incoming}
                onDirection={setIncoming}
                revision={diffRevision}
                active={active && !busy}
                split={split}
                setSplit={setLayout}
                searchInput={searchInput}
              />
            </Suspense>
          )}
          {view === "activity" && (
            <Suspense fallback={loadingView}>
              <ActivityView activity={activity} active={active} searchInput={searchInput} />
            </Suspense>
          )}
          {view === "conflictDrafts" && (
            <Suspense fallback={loadingView}>
              <ConflictDraftsView
                drafts={conflictDrafts}
                onChange={reportConflictDrafts}
                active={active}
                searchInput={searchInput}
              />
            </Suspense>
          )}
          {detailsView &&
            view !== "syncPreview" &&
            view !== "reflog" &&
            view !== "activity" &&
            view !== "conflictDrafts" && (
              <Suspense fallback={loadingView}>
                <RepositoryDetails
                  view={view}
                  repo={repo}
                  active={active}
                  busy={busy}
                  revision={diffRevision}
                  dialogs={dialogs}
                  references={references}
                  action={action}
                  onOpen={(path) => void openRepo("open", path)}
                  onJump={jumpToCommit}
                />
              </Suspense>
            )}
        </div>
      )}

      <footer className="statusbar">
        <span className="status-item" role={restoring ? "status" : undefined}>
          <CircleDot size={12} className={isEmpty ? undefined : "connected"} />
          {restoring
            ? t("restoreRepositories")
            : busy
              ? t("runningGit")
              : isEmpty
                ? t("noRepositoryOpen")
                : t("localRepository")}
        </span>
        {!isEmpty && (
          <>
            <span className="status-divider" />
            <span className="status-item">
              <GitBranch size={13} />
              {branch ?? t("detachedHead")}
            </span>
          </>
        )}
        {repo.status.upstream && (
          <>
            <span className="status-divider" />
            <span className="status-item status-upstream">
              <ArrowUpRight size={13} />
              {repo.status.upstream}
            </span>
          </>
        )}
        <span className="footer-spacer" />
        {sign && (
          <span className="status-item">
            <KeyRound size={13} />
            {t("signingEnabled")}
          </span>
        )}
        <span className="status-item">
          <Code2 size={15} />
          Git
        </span>
        <span className="status-divider" />
        <span className="status-item" title={t("appVersion", { version: appVersion })}>
          v{appVersion}
        </span>
      </footer>

      {notice && !modal && active && (
        <Notice {...notice} autoDismiss onDismiss={() => setNotice(null)} />
      )}

      {active && (
        <OperationContext value={activity}>
          {signing.prompt && <SigningPassphrase {...signing.prompt} onAnswer={signing.answer} />}
          <WorkspaceDialogHost
            repo={repo}
            busy={busy}
            dialogs={dialogs}
            action={action}
            cloneRepository={cloneRepository}
            setNotice={setNotice}
          />
          {toolsVisible && <ExternalTools onClose={() => setToolsVisible(false)} />}
        </OperationContext>
      )}
    </div>
  );
}

export default memo(function MemoizedWorkspace(props: ComponentProps<typeof RepositoryWorkspace>) {
  return <RepositoryWorkspace {...props} />;
});
