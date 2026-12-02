import { lazy, Suspense } from "react";
import ContextMenuRow from "../ContextMenuRow";
import WorktreesView from "../WorktreesView";
import { useTranslation } from "../i18n";
import { Archive, Cloud, Crosshair, GitBranch, KeyRound, Plus, Tag, X } from "../icons";
import { repositoryParent, type Action, type Branch, type Snapshot } from "../lib/git";
import type { View } from "./types";
import type { ReferenceActions } from "./useReferenceActions";
import type { WorkspaceDialogs } from "./useWorkspaceDialogs";

const RepositoryTools = lazy(() => import("../RepositoryTools"));

export default function RepositoryDetails({
  view,
  repo,
  active,
  busy,
  revision,
  dialogs,
  references,
  action,
  onOpen,
  onJump,
}: {
  view: Exclude<View, "changes" | "history" | "compare" | "find" | "fileHistory">;
  repo: Snapshot;
  active: boolean;
  busy: boolean;
  revision: number;
  dialogs: Pick<WorkspaceDialogs, "ask" | "showModal" | "openRemoteDelete">;
  references: Pick<
    ReferenceActions,
    "switchBranch" | "deleteBranch" | "deleteTag" | "dropStash" | "branchCommand"
  >;
  action: (action: Action) => Promise<void>;
  onOpen: (path: string) => void;
  onJump: (target: { id: string; label: string; branch?: Branch }) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { ask, showModal, openRemoteDelete } = dialogs;
  const { switchBranch, deleteBranch, deleteTag, dropStash, branchCommand } = references;
  const branch = repo.status.branch;
  const localBranches = repo.branches.filter((item) => !item.remote);
  const remoteBranches = repo.branches.filter((item) => item.remote);
  const loadingView = (
    <div className="review-empty" role="status">
      <p>{t("working")}</p>
    </div>
  );
  return (
    <main className="details">
      <header className="details-heading">
        <h1>{t(view)}</h1>
        {view === "branches" && (
          <div className="details-actions">
            {repo.remotes.length > 0 && (
              <button
                className="plain-button"
                disabled={busy}
                onClick={() => openRemoteDelete("branch")}
              >
                {t("deleteRemoteBranch")}
              </button>
            )}
            <button
              className="primary-button"
              disabled={busy || !repo.status.head}
              onClick={() => showModal("branch", { checkout: true })}
            >
              <Plus size={16} />
              {t("newBranch")}
            </button>
          </div>
        )}
        {view === "stashes" && (
          <button
            className="primary-button"
            disabled={busy || !repo.status.files.length}
            onClick={() => showModal("stash", { includeUntracked: true })}
          >
            <Plus size={16} />
            {t("stashChanges")}
          </button>
        )}
        {view === "tags" && (
          <div className="details-actions">
            {repo.remotes.length > 0 && (
              <button
                className="plain-button"
                disabled={busy}
                onClick={() => openRemoteDelete("tag")}
              >
                {t("deleteRemoteTag")}
              </button>
            )}
            <button
              className="primary-button"
              disabled={busy || !repo.status.head}
              onClick={() => showModal("tag")}
            >
              <Plus size={16} />
              {t("newTag")}
            </button>
          </div>
        )}
        {view === "remotes" && (
          <button
            className="primary-button"
            disabled={busy}
            onClick={() => showModal("remote", { name: repo.remotes.length ? "" : "origin" })}
          >
            <Plus size={16} />
            {t("addRemote")}
          </button>
        )}
        {view === "worktrees" && (
          <button
            className="primary-button"
            disabled={busy || !repo.status.head}
            onClick={() =>
              showModal("worktree", {
                mode: "newBranch",
                start: "HEAD",
                parent: repositoryParent(repo.path),
              })
            }
          >
            <Plus size={16} />
            {t("createWorktree")}
          </button>
        )}
      </header>
      {(view === "submodules" || view === "subtrees" || view === "lfs") && (
        <Suspense fallback={loadingView}>
          <RepositoryTools
            key={view}
            kind={view}
            repo={repo}
            active={active}
            busy={busy}
            revision={revision}
            onAction={action}
            onOpen={(path) => {
              onOpen(path);
            }}
            onConfirmPush={(toolAction, prefix, remote, branch) =>
              ask({
                title: "pushSubtree",
                message: {
                  key: "subtreePushDescription",
                  values: { prefix, remote, branch },
                },
                label: "pushSubtree",
                action: { kind: "repositoryTool", action: toolAction },
              })
            }
          />
        </Suspense>
      )}
      {view === "worktrees" && (
        <WorktreesView
          worktrees={repo.worktrees}
          busy={busy}
          onOpen={(path) => {
            onOpen(path);
          }}
          onRemove={(item) =>
            ask({
              title: "removeWorktree",
              message: { key: "removeWorktreeDescription", values: { path: item.path } },
              label: "removeWorktree",
              destructive: true,
              action: {
                kind: "removeWorktree",
                path: item.path,
                head: item.head,
                branch: item.branch,
              },
            })
          }
        />
      )}
      {view === "branches" && (
        <div className="branch-details">
          {(["local", "remote"] as const).map((scope) => {
            const remote = scope === "remote";
            const items = remote ? remoteBranches : localBranches;
            const label = t(remote ? "remoteBranches" : "localBranches");
            const Icon = remote ? Cloud : GitBranch;
            return (
              <section className={`details-list scope-${scope}`} key={scope} aria-label={label}>
                <header className="branch-list-heading">
                  <Icon size={17} />
                  <h2>{label}</h2>
                  <span className="group-count">{items.length}</span>
                </header>
                {items.map((item) => (
                  <ContextMenuRow
                    className="detail-row branch-detail-row"
                    key={item.name}
                    disabled={busy}
                    actionLabel={t("deleteNamed", { name: item.name })}
                    onAction={!item.current ? () => deleteBranch(item) : undefined}
                  >
                    <span className="file-tile">
                      <Icon size={17} />
                    </span>
                    <div className="detail-description truncate">
                      <strong title={item.name}>{item.name}</strong>
                      <small>
                        {item.current
                          ? t("currentBranch")
                          : item.remote
                            ? t("remoteBranch")
                            : item.upstream || t("localBranch")}
                      </small>
                    </div>
                    <div className="branch-detail-actions">
                      <button
                        className="icon-button"
                        disabled={busy}
                        title={t("showInGraph", { name: item.name })}
                        onClick={() => onJump({ id: item.tip, label: item.name, branch: item })}
                      >
                        <Crosshair size={16} />
                      </button>
                      {!item.current && (
                        <>
                          <button
                            className="plain-button"
                            disabled={busy || !!repo.operation}
                            onClick={() => switchBranch(item)}
                          >
                            {t("switch")}
                          </button>
                          <button
                            className="plain-button"
                            disabled={busy || !branch || !!repo.operation}
                            onClick={() => branchCommand("merge", item)}
                          >
                            {t("merge")}
                          </button>
                          <button
                            className="plain-button"
                            disabled={busy || !branch || !!repo.operation}
                            onClick={() => branchCommand("rebase", item)}
                          >
                            {t("rebase")}
                          </button>
                        </>
                      )}
                    </div>
                  </ContextMenuRow>
                ))}
                {!items.length && (
                  <p className="empty-list">{t(remote ? "noRemoteBranches" : "noLocalBranches")}</p>
                )}
              </section>
            );
          })}
        </div>
      )}
      {view === "stashes" && (
        <div className="details-list">
          {repo.stashes.map((item) => (
            <ContextMenuRow
              className="detail-row"
              key={`${item.id}:${item.tip}`}
              disabled={busy}
              actionLabel={t("dropNamedStash", { name: item.id })}
              onAction={() => dropStash(item)}
            >
              <span className="file-tile">
                <Archive size={17} />
              </span>
              <div className="detail-description truncate">
                <strong>{item.subject}</strong>
                <small>{item.id}</small>
              </div>
              <button
                className="icon-button"
                disabled={busy}
                title={t("showInGraph", { name: item.id })}
                onClick={() => onJump({ id: item.tip, label: item.id })}
              >
                <Crosshair size={16} />
              </button>
              <button
                className="plain-button"
                disabled={busy || !!repo.operation}
                onClick={() => action({ kind: "applyStash", id: item.id, tip: item.tip })}
              >
                {t("apply")}
              </button>
              <button
                className="plain-button"
                disabled={busy || !!repo.operation}
                onClick={() => action({ kind: "popStash", id: item.id, tip: item.tip })}
              >
                {t("pop")}
              </button>
            </ContextMenuRow>
          ))}
          {!repo.stashes.length && <p className="empty-list">{t("noStashes")}</p>}
        </div>
      )}
      {view === "tags" && (
        <div className="details-list">
          {repo.tags.map(({ name, tip }) => (
            <ContextMenuRow
              className="detail-row"
              key={`${name}:${tip}`}
              disabled={busy}
              actionLabel={t("deleteNamedTag", { name })}
              onAction={() => deleteTag(name)}
            >
              <span className="file-tile">
                <Tag size={17} />
              </span>
              <div className="detail-description truncate">
                <strong>{name}</strong>
              </div>
              <button
                className="icon-button"
                disabled={busy}
                title={t("showInGraph", { name })}
                onClick={() => onJump({ id: tip, label: name })}
              >
                <Crosshair size={16} />
              </button>
            </ContextMenuRow>
          ))}
          {!repo.tags.length && <p className="empty-list">{t("noTags")}</p>}
        </div>
      )}
      {view === "remotes" && (
        <div className="details-list">
          {repo.remotes.map(({ name, url }) => (
            <div className="detail-row" key={name}>
              <span className="file-tile">
                <Cloud size={17} />
              </span>
              <div className="detail-description truncate">
                <strong>{name}</strong>
                <small className="truncate" title={url}>
                  {url}
                </small>
              </div>
              <button
                className="plain-button"
                disabled={busy}
                title={t("remoteCredentials", { name })}
                onClick={() => showModal("credentials", { remote: name })}
              >
                <KeyRound size={15} />
                {t("credentials")}
              </button>
              <button
                className="icon-button"
                disabled={busy}
                title={t("removeNamedRemote", { name })}
                onClick={() =>
                  ask({
                    title: "removeRemoteQuestion",
                    message: { key: "removeRemoteDescription", values: { name } },
                    label: "removeRemote",
                    destructive: true,
                    action: { kind: "removeRemote", name },
                  })
                }
              >
                <X size={17} />
              </button>
            </div>
          ))}
          {!repo.remotes.length && <p className="empty-list">{t("noRemotes")}</p>}
        </div>
      )}
    </main>
  );
}
