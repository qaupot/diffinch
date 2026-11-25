import type { CommitCommand } from "../HistoryGraph";
import { errorMessage } from "../i18n";
import { splitCommitMessage } from "../lib/commits";
import { git, staged, type Action, type Commit, type Snapshot } from "../lib/git";
import type { useCommitDraft } from "./CommitComposer";
import type { WorkspaceNotice } from "./types";
import type { GitActivity } from "./useGitActivity";
import type { WorkspaceDialogs } from "./useWorkspaceDialogs";

export function useCommitActions({
  repo,
  activity,
  dialogs,
  draft,
  restoring,
  action,
  setNotice,
}: {
  repo: Snapshot;
  activity: GitActivity;
  dialogs: WorkspaceDialogs;
  draft: ReturnType<typeof useCommitDraft>;
  restoring: boolean;
  action: (action: Action) => Promise<void>;
  setNotice: (notice: WorkspaceNotice | null) => void;
}) {
  const { busy, inFlight, setBusy } = activity;
  const { ask, showModal, setAuthorDraft, setRebaseDraft } = dialogs;
  const { summary, setSummary, description, setDescription, sign, amend } = draft;
  const branch = repo.status.branch;
  const canRebase = !!branch && !!repo.status.head && !repo.operation;
  const canCommit =
    !!summary.trim() &&
    !busy &&
    (repo.status.files.some(staged) || amend !== null) &&
    !repo.operation &&
    !repo.status.files.some((change) => change.conflict);

  async function changeAmend(checked: boolean) {
    if (inFlight.current) return;
    if (!checked) {
      draft.setAmend(null);
      return;
    }
    if (!repo.status.head || repo.operation) return;
    const target = { branch: repo.status.branch, head: repo.status.head };
    draft.setAmend(target);
    if (summary.trim() || description.trim()) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const message = await git.commitMessage(repo.path, target.head);
      const original = splitCommitMessage(message);
      setSummary((current) => current || original.summary);
      setDescription((current) => current || original.description);
    } catch (error) {
      setNotice({ message: errorMessage(error), error: true });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function performCommit() {
    if (!canCommit) return;
    if (amend && (amend.head !== repo.status.head || amend.branch !== repo.status.branch)) {
      setNotice({ message: { key: "staleAmendDraft" }, error: true });
      return;
    }
    const next: Action = {
      kind: "commit",
      summary,
      description,
      sign,
      amend,
    };
    if (amend) {
      ask({
        title: "amendQuestion",
        message: { key: "amendDescription" },
        label: "amendCommit",
        action: next,
      });
    } else {
      void action(next);
    }
  }

  async function commitCommand(command: CommitCommand, item: Commit) {
    if (command === "changeAuthor") {
      if (!canRebase || restoring || inFlight.current) return;
      setNotice(null);
      inFlight.current = true;
      setBusy(true);
      try {
        setAuthorDraft(await git.authorPlan(repo.path, item.id));
        showModal("changeAuthor");
      } catch (error) {
        setNotice({ message: errorMessage(error), error: true });
      } finally {
        setBusy(false);
        inFlight.current = false;
      }
      return;
    }
    if (command === "interactiveRebase" || command === "interactiveRebaseFromRoot") {
      if (!canRebase || restoring || inFlight.current) return;
      setNotice(null);
      inFlight.current = true;
      setBusy(true);
      try {
        const plan = await git.rebasePlan(
          repo.path,
          item.id,
          command === "interactiveRebaseFromRoot",
        );
        setRebaseDraft({ plan, label: item.shortId });
        showModal("interactiveRebase");
      } catch (error) {
        setNotice({ message: errorMessage(error), error: true });
      } finally {
        setBusy(false);
        inFlight.current = false;
      }
      return;
    }
    if (command === "branch" || command === "tag") {
      showModal(command, {
        start: item.id,
        startLabel: item.subject ? `${item.shortId} · ${item.subject}` : item.shortId,
        checkout: false,
      });
      return;
    }
    if (command === "copySha" || command === "copyTitle") {
      const copyTitle = command === "copyTitle";
      try {
        await navigator.clipboard.writeText(copyTitle ? item.subject : item.id);
        setNotice({
          message: { key: copyTitle ? "commitTitleCopied" : "commitShaCopied" },
          error: false,
        });
      } catch {
        setNotice({
          message: copyTitle
            ? { key: "commitTitleCopyFailed", values: { title: item.subject } }
            : { key: "commitShaCopyFailed", values: { id: item.id } },
          error: true,
        });
      }
      return;
    }
    const picking = command === "cherryPick";
    ask({
      title: picking ? "cherryPickQuestion" : "revertQuestion",
      message: picking
        ? { key: "cherryPickDescription", values: { id: item.shortId, target: branch ?? "HEAD" } }
        : { key: "revertDescription", values: { id: item.shortId } },
      label: picking ? "cherryPick" : "revertCommit",
      action: { kind: command, id: item.id, target: { branch, head: repo.status.head } },
    });
  }

  return { canCommit, changeAmend, performCommit, commitCommand };
}
