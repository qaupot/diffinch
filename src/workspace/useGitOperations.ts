import { useLayoutEffect, useMemo, useRef } from "react";
import type { CloneRequest } from "../dialogs/ActionDialog";
import { errorMessage, useTranslation } from "../i18n";
import { messages, type MessageKey } from "../i18n/messages";
import { readHiddenBranches, visibleHistory } from "../lib/branches";
import { git, inAppSigning, type Action, type FileChange, type Snapshot } from "../lib/git";
import type { useCommitDraft } from "./CommitComposer";
import { chooseSelection } from "./selection";
import type { WorkspaceNotice } from "./types";
import type { GitActivity } from "./useGitActivity";
import type { RepositoryState } from "./useRepositoryState";
import type { WorkspaceDialogs } from "./useWorkspaceDialogs";
import { useSigningPassphrase } from "./useSigningPassphrase";

function operationLabel(action: Action): MessageKey {
  if (["stage", "stageFiles"].includes(action.kind)) return "stageChanges";
  if (["unstage", "unstageFiles"].includes(action.kind)) return "unstageChanges";
  if (action.kind === "hunk") return action.staged ? "unstageHunk" : "stageHunk";
  if (action.kind === "resolveConflict") return "resolveConflictTitle";
  if (action.kind === "openEditor") return "openInEditor";
  if (action.kind === "mergeTool") return "runningMergeTool";
  if (action.kind === "repositoryTool") return "runningGitOperation";
  if (Object.hasOwn(messages, action.kind) && !messages[action.kind as MessageKey][0].includes("{"))
    return action.kind as MessageKey;
  return "runningGitOperation";
}

export function useGitOperations({
  repository,
  activity,
  dialogs,
  draft,
  restoring,
  acceptRepo,
  forgetWorktree,
  closeMenu,
  onConflict,
  onConflictResolved,
  setNotice,
}: {
  repository: RepositoryState;
  activity: GitActivity;
  dialogs: WorkspaceDialogs;
  draft: ReturnType<typeof useCommitDraft>;
  restoring: boolean;
  acceptRepo: (snapshot: Snapshot, message?: MessageKey, sourcePath?: string) => void;
  forgetWorktree: (path: string) => void;
  closeMenu: () => void;
  onConflict: () => void;
  onConflictResolved?: (id: string) => void;
  setNotice: (notice: WorkspaceNotice | null) => void;
}) {
  const { t } = useTranslation();
  const { repo, setRepo, hiddenBranches, loadSnapshot, viewRef, setSelection, setDiffRevision } =
    repository;
  const { inFlight, setBusy, runTransfer } = activity;
  const { setModal, setModalError } = dialogs;
  const { setSign } = draft;
  const signing = useSigningPassphrase(repo.path);
  const openerVisit = useMemo(() => ({ path: repo.path }), [repo.path]);
  const liveOpenerVisit = useRef<typeof openerVisit | null>(null);
  const cloneTransfer = useRef<{ id: string; ready: boolean } | null>(null);
  useLayoutEffect(() => {
    liveOpenerVisit.current = openerVisit;
    return () => {
      liveOpenerVisit.current = null;
      if (cloneTransfer.current?.ready)
        void git.cancelTransfer(cloneTransfer.current.id).catch(() => {});
    };
  }, [openerVisit]);

  async function confirmDiscard(file: FileChange) {
    if (!repo.path || restoring || inFlight.current) return;
    inFlight.current = true;
    closeMenu();
    setNotice(null);
    setBusy(true);
    try {
      const plan = await git.discardPlan(repo.path, file.id);
      const untracked = file.worktree === "?";
      dialogs.ask({
        title: untracked ? "discardUntrackedQuestion" : "discardQuestion",
        message: {
          key: untracked ? "discardUntrackedDescription" : "discardDescription",
          values: { path: file.path },
        },
        label: untracked ? "deleteUntrackedFile" : "discardChanges",
        destructive: true,
        action: { kind: "discard", ...plan },
      });
    } catch (error) {
      setNotice({ message: errorMessage(error), error: true });
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }

  async function openRepo(kind: "open" | "init", givenPath?: string) {
    if (restoring || inFlight.current || liveOpenerVisit.current !== openerVisit) return;
    inFlight.current = true;
    closeMenu();
    setNotice(null);
    setBusy(true);
    try {
      const path =
        givenPath ??
        (await git.chooseFolder(t(kind === "init" ? "initRepository" : "openRepository")));
      if (!path || liveOpenerVisit.current !== openerVisit) return;
      const snapshot = await (kind === "init"
        ? git.init(path)
        : git.snapshot(path, undefined, readHiddenBranches(path)));
      if (liveOpenerVisit.current === openerVisit) acceptRepo(snapshot, undefined, repo.path);
    } catch (error) {
      if (liveOpenerVisit.current === openerVisit)
        setNotice({ message: errorMessage(error), error: true });
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }

  async function action(next: Action, fromModal = false) {
    if (!repo.path || restoring || inFlight.current) return;
    closeMenu();
    setNotice(null);
    setModalError(null);
    inFlight.current = true;
    setBusy(true);
    let completed = false;
    try {
      const interactiveSigning =
        inAppSigning &&
        next.kind === "commit" &&
        next.sign &&
        repo.settings.signingFormat === "openpgp";
      const key =
        next.kind === "fetch" || next.kind === "fetchPrune"
          ? await runTransfer("fetch", (id, progress) =>
              git.fetch(repo.path, next.kind === "fetchPrune", id, progress),
            )
          : await runTransfer(
              "operation",
              (id, progress) =>
                interactiveSigning
                  ? signing.run(id, repo.settings.signingKey, (onPrompt) =>
                      git.action(repo.path, next, id, progress, onPrompt),
                    )
                  : git.action(repo.path, next, id, progress),
              next.kind === "push" || next.kind === "publish" || next.kind === "forcePush"
                ? "pushingRepository"
                : next.kind === "pull" || next.kind === "pullRebase"
                  ? "pullingRepository"
                  : next.kind === "commit"
                    ? "creatingCommit"
                    : next.kind === "mergeTool"
                      ? "runningMergeTool"
                      : operationLabel(next),
            );
      completed = true;
      if (next.kind === "resolveConflict") onConflictResolved?.(next.id);
      if (next.kind === "removeWorktree") forgetWorktree(next.path);
      if (fromModal) setModal(null);
      if (next.kind === "commit") {
        draft.reset();
      }
      const snapshot = await loadSnapshot(
        [
          "stage",
          "unstage",
          "stageAll",
          "unstageAll",
          "stageFiles",
          "unstageFiles",
          "hunk",
        ].includes(next.kind)
          ? "working"
          : "full",
      );
      if (snapshot) {
        if (next.kind === "saveSettings") setSign(snapshot.settings.signCommits);
        setRepo(snapshot);
        setDiffRevision((revision) => revision + 1);
        setSelection((current) =>
          chooseSelection(
            visibleHistory(snapshot, hiddenBranches),
            viewRef.current,
            next.kind === "changeAuthor" && snapshot.status.head
              ? { kind: "commit", id: snapshot.status.head }
              : current,
          ),
        );
        setNotice({ message: { key }, error: false });
      }
      if (next.kind === "createWorktree" && snapshot && liveOpenerVisit.current === openerVisit) {
        const created = snapshot.worktrees.filter(
          (item) => !repo.worktrees.some((old) => old.path === item.path),
        );
        if (created.length === 1) {
          const path = created[0].path;
          const opened = await git.snapshot(path, undefined, readHiddenBranches(path));
          if (liveOpenerVisit.current === openerVisit)
            acceptRepo(opened, "worktreeCreated", repo.path);
        }
      }
    } catch (error) {
      const message = errorMessage(error);
      const needsCredentials =
        !completed &&
        message.key === "authenticationRequired" &&
        repo.remotes.length > 0 &&
        [
          "fetch",
          "fetchPrune",
          "pull",
          "pullRebase",
          "push",
          "publish",
          "forcePush",
          "deleteRemoteRef",
        ].includes(next.kind);
      if (needsCredentials) {
        const remote =
          "remote" in next && typeof next.remote === "string"
            ? next.remote
            : next.kind === "forcePush"
              ? next.lease.remote
              : undefined;
        dialogs.showModal("credentials", {
          ...(remote ? { remote } : {}),
          authenticationRequired: true,
        });
        setNotice({ message, error: true });
      } else if (fromModal && !completed && message.key !== "operationInterrupted")
        setModalError(message);
      else setNotice({ message, error: message.key !== "transferCancelled" });
      if (message.key === "operationInterrupted") setModal(null);
      if (!completed) {
        try {
          const snapshot = await loadSnapshot();
          if (!snapshot) return;
          setRepo(snapshot);
          setDiffRevision((revision) => revision + 1);
          if (!repo.operation && snapshot.operation) {
            setModal(null);
            onConflict();
            setNotice({ message, error: true });
          }
          // A conflicted operation can change the index even when Git exits with an error.
          setSelection((current) =>
            chooseSelection(visibleHistory(snapshot, hiddenBranches), viewRef.current, current),
          );
        } catch {
          /* Retain the original Git error. */
        }
      }
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }

  async function cloneRepository(request: CloneRequest) {
    if (restoring || inFlight.current || liveOpenerVisit.current !== openerVisit) return;
    inFlight.current = true;
    setBusy(true);
    setModalError(null);
    setModal(null);
    try {
      const snapshot = await runTransfer("clone", (id, progress) => {
        const transfer = { id, ready: false };
        cloneTransfer.current = transfer;
        return git
          .clone(request.url, request.parent, request.name, id, (percent) => {
            transfer.ready = true;
            if (liveOpenerVisit.current !== openerVisit) {
              void git.cancelTransfer(id).catch(() => {});
              return;
            }
            progress(percent);
          })
          .finally(() => {
            if (cloneTransfer.current === transfer) cloneTransfer.current = null;
          });
      });
      if (liveOpenerVisit.current === openerVisit)
        acceptRepo(snapshot, "repositoryCloned", repo.path);
    } catch (error) {
      const message = errorMessage(error);
      if (liveOpenerVisit.current === openerVisit)
        setNotice({ message, error: message.key !== "transferCancelled" });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return { openRepo, action, cloneRepository, confirmDiscard, signing };
}
