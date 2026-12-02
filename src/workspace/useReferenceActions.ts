import type { Action, Branch, Snapshot, Stash } from "../lib/git";
import type { WorkspaceDialogs } from "./useWorkspaceDialogs";

export function useReferenceActions({
  repo,
  dialogs,
  action,
  closeMenu,
}: {
  repo: Snapshot;
  dialogs: Pick<WorkspaceDialogs, "ask" | "showModal" | "openRemoteDelete">;
  action: (action: Action) => Promise<void>;
  closeMenu: () => void;
}) {
  const { ask, showModal, openRemoteDelete } = dialogs;
  const branch = repo.status.branch;

  function switchBranch(item: Branch) {
    closeMenu();
    if (!item.current) void action({ kind: "switchBranch", name: item.name, remote: item.remote });
  }

  function deleteBranch(item: Branch) {
    if (item.current) return;
    if (item.remote) {
      const remote = repo.remotes
        .map(({ name }) => name)
        .sort((a, b) => b.length - a.length)
        .find((name) => item.name.startsWith(`${name}/`));
      openRemoteDelete(
        "branch",
        remote ? { remote, name: item.name.slice(remote.length + 1) } : undefined,
      );
      return;
    }
    ask({
      title: "deleteBranchQuestion",
      message: { key: "deleteBranchDescription", values: { name: item.name } },
      label: "deleteBranch",
      destructive: true,
      action: { kind: "deleteBranch", name: item.name, tip: item.tip },
    });
  }

  function deleteTag(name: string) {
    const tag = repo.tags.find((item) => item.name === name);
    if (!tag) return;
    ask({
      title: "deleteTagQuestion",
      message: { key: "deleteTagDescription", values: { name } },
      label: "deleteTag",
      destructive: true,
      action: { kind: "deleteTag", name, objectId: tag.objectId },
    });
  }

  function dropStash(item: Stash) {
    ask({
      title: "dropStashQuestion",
      message: { key: "dropStashDescription", values: { id: item.id, subject: item.subject } },
      label: "dropStash",
      destructive: true,
      action: { kind: "dropStash", id: item.id, tip: item.tip },
    });
  }

  function branchCommand(command: "switch" | "merge" | "rebase" | "delete", item: Branch) {
    if (command === "delete") {
      deleteBranch(item);
      return;
    }
    if (command === "switch") {
      switchBranch(item);
      return;
    }
    const merge = command === "merge";
    ask({
      title: merge ? "mergeQuestion" : "rebaseQuestion",
      message: merge
        ? { key: "mergeDescription", values: { source: item.name, target: branch ?? "HEAD" } }
        : { key: "rebaseDescription", values: { source: branch ?? "HEAD", target: item.name } },
      label: merge ? "mergeBranch" : "rebaseBranch",
      action: {
        kind: command,
        name: item.name,
        remote: item.remote,
        tip: item.tip,
        target: { branch, head: repo.status.head },
      },
    });
  }

  function submitPush() {
    if (repo.status.upstream) {
      void action({ kind: "push" });
    } else if (repo.remotes.length > 0) {
      showModal("publish", {
        remote:
          repo.remotes.find((remote) => remote.name === "origin")?.name ?? repo.remotes[0].name,
      });
    } else {
      showModal("remote", { name: "origin" });
    }
  }

  function submitForcePush() {
    const lease = repo.pushLease;
    if (!lease || !repo.status.upstream) return;
    ask({
      title: "forcePushQuestion",
      message: {
        key: "forcePushDescription",
        values: {
          branch: lease.branch,
          remote: lease.remote,
          target: lease.target.slice("refs/heads/".length),
          id: lease.expected.slice(0, 12),
        },
      },
      label: "forcePushWithLease",
      destructive: true,
      action: { kind: "forcePush", lease },
    });
  }

  return {
    switchBranch,
    deleteBranch,
    deleteTag,
    dropStash,
    branchCommand,
    submitPush,
    submitForcePush,
  };
}
export type ReferenceActions = ReturnType<typeof useReferenceActions>;
