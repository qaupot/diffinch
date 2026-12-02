import { Channel, invoke } from "@tauri-apps/api/core";
import type { LocalizedMessage } from "../i18n";
import type { MessageKey } from "../i18n/messages";
import type {
  Action,
  ExitRequest,
  AuthorPlan,
  CommitSearch,
  CommitSearchRequest,
  Comparison,
  Conflict,
  CredentialAccount,
  CredentialAccountRequest,
  CredentialTarget,
  CredentialUpdate,
  Diff,
  DiffOptions,
  DiffRequest,
  DiscardPlan,
  FileChange,
  FileInspectionRequest,
  FileInspectionResult,
  HistoryPage,
  HistoryPageRequest,
  RepositoryInspectionRequest,
  RepositoryInspectionResult,
  RebasePlan,
  RefreshScope,
  RemoteRefKind,
  RemoteRefs,
  SearchField,
  Selection,
  Snapshot,
  SigningPrompt,
  SigningResponse,
  WorkingState,
} from "./git-types";
import type { RepositoryToolKind, RepositoryToolState } from "./repository-tools";

export type * from "./git-types";
export const maxDiffPage = 3;

export const native = "__TAURI_INTERNALS__" in window;
export const mac = /Mac/.test(navigator.platform);
export const inAppSigning = mac || /Linux/.test(navigator.platform);
export const shortcut = mac ? "⌘" : "Ctrl+";
export const historyPageSize = 160;
export const historyLimit = 2000;

export const staged = (file: FileChange) => file.index !== "." && !file.conflict;
export const unstaged = (file: FileChange) => file.worktree !== "." || file.conflict;
export const canDiscard = (file: FileChange) =>
  !file.conflict && !file.submodule && file.worktree !== "?" && file.worktree !== ".";
export const basename = (path: string) => path.split("/").at(-1) ?? path;
export const dirname = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

// Repository roots are native absolute paths. Git file paths instead use `/`
// and can contain literal backslashes, so keep their path helpers separate.
function repositoryPath(path: string) {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(path) || /Win/.test(navigator.platform);
  const normalized = windows ? path.replaceAll("\\", "/") : path;
  const prefix = windows
    ? normalized.match(
        /^(?:[A-Za-z]:\/|\/\/[?.]\/UNC\/[^/]+\/[^/]+|\/\/[?.]\/[^/]+\/|\/\/[^/]+\/[^/]+)/i,
      )?.[0]
    : undefined;
  const root = prefix?.length ?? (normalized.startsWith("/") ? 1 : 0);
  let end = normalized.length;
  while (end > root && normalized[end - 1] === "/") end -= 1;
  return { normalized, root, end };
}

export function repositoryParent(path: string) {
  const { normalized, root, end } = repositoryPath(path);
  return path.slice(0, Math.max(root, normalized.lastIndexOf("/", end - 1)));
}

export function repositoryName(path: string) {
  const { normalized, root, end } = repositoryPath(path);
  return end <= root
    ? path.slice(0, root)
    : path.slice(normalized.lastIndexOf("/", end - 1) + 1, end);
}

function desktop<T>(command: string, args?: Record<string, unknown>) {
  if (!native) return Promise.reject({ key: "desktopRequired" } satisfies LocalizedMessage);
  return invoke<T>(command, args);
}

async function cancellableRead<T>(
  command: "inspect_diff" | "inspect_repository",
  path: string,
  request: DiffRequest | RepositoryInspectionRequest,
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw { key: "operationInterrupted" } satisfies LocalizedMessage;
  const id = crypto.randomUUID();
  let ready = false;
  let sent = false;
  let settled = false;
  const cancel = () => {
    if (ready && !sent && !settled) {
      sent = true;
      void git.cancelTransfer(id).catch(() => {});
    }
  };
  signal?.addEventListener("abort", cancel);
  try {
    return await desktop<T>(command, {
      path,
      request,
      id,
      progress: new Channel<number>(() => {
        ready = true;
        if (signal?.aborted) cancel();
      }),
    });
  } finally {
    settled = true;
    signal?.removeEventListener("abort", cancel);
  }
}

export const git = {
  appExit: (request: ExitRequest) => desktop<void>("app_exit", { request }),
  credentialTargets: (path: string, remote: string) =>
    desktop<CredentialTarget[]>("credential_targets", { path, remote }),
  credentialAccount: (path: string, request: CredentialAccountRequest) =>
    desktop<CredentialAccount>("credential_account", { path, request }),
  updateCredentials: (path: string, update: CredentialUpdate) =>
    desktop<MessageKey>("update_credentials", { path, update }),
  repositoryTools: (path: string, kind: RepositoryToolKind) =>
    desktop<RepositoryToolState>("repository_tools", { path, kind }),
  chooseFolder: (title: string) => desktop<string | null>("choose_folder", { title }),
  snapshot: (path: string, limit?: number, hiddenBranches: readonly string[] = []) =>
    desktop<Snapshot>("snapshot", { path, historyLimit: limit, hiddenBranches }),
  historyPage: (path: string, request: HistoryPageRequest) =>
    desktop<HistoryPage>("history_page", { path, request }),
  searchCommits: async (
    path: string,
    query: string,
    field: SearchField,
    caseSensitive: boolean,
    signal: AbortSignal,
  ) => {
    if (signal.aborted) throw { key: "operationInterrupted" } satisfies LocalizedMessage;
    const request: CommitSearchRequest = { id: crypto.randomUUID(), query, field, caseSensitive };
    let ready = false;
    let sent = false;
    let settled = false;
    const cancel = () => {
      if (ready && !sent && !settled) {
        sent = true;
        void git.cancelTransfer(request.id).catch(() => {});
      }
    };
    signal.addEventListener("abort", cancel);
    try {
      return await desktop<CommitSearch>("search_commits", {
        path,
        request,
        progress: new Channel<number>(() => {
          ready = true;
          if (signal.aborted) cancel();
        }),
      });
    } finally {
      settled = true;
      signal.removeEventListener("abort", cancel);
    }
  },
  workingState: (path: string) => desktop<WorkingState>("working_state", { path }),
  watch: (path: string, id: string, onChange: (scope: RefreshScope) => void) =>
    desktop<void>("watch_repository", { path, id, changes: new Channel(onChange) }),
  unwatch: (id: string) => desktop<void>("unwatch_repository", { id }),
  init: (path: string) => desktop<Snapshot>("init_repository", { path }),
  clone: (
    url: string,
    parent: string,
    name: string,
    id: string,
    progress: (percent: number) => void,
  ) =>
    desktop<Snapshot>("clone_repository", {
      url,
      parent,
      name,
      id,
      progress: new Channel(progress),
    }),
  fetch: (path: string, prune: boolean, id: string, progress: (percent: number) => void) =>
    desktop<MessageKey>("fetch_repository", { path, prune, id, progress: new Channel(progress) }),
  cancelTransfer: (id: string) => desktop<void>("cancel_transfer", { id }),
  answerSigningPrompt: (response: SigningResponse) =>
    desktop<void>("answer_signing_prompt", { response }),
  commitMessage: (path: string, id: string) => desktop<string>("commit_message", { path, id }),
  authorPlan: (path: string, id: string) => desktop<AuthorPlan>("author_plan", { path, id }),
  rebasePlan: (path: string, base: string, fromRoot: boolean) =>
    desktop<RebasePlan>("rebase_plan", { path, base, fromRoot }),
  remoteRefs: (path: string, remote: string, kind: RemoteRefKind) =>
    desktop<RemoteRefs>("remote_refs", { path, remote, kind }),
  conflict: (path: string, id: string) => desktop<Conflict>("conflict", { path, id }),
  discardPlan: (path: string, id: string) => desktop<DiscardPlan>("discard_plan", { path, id }),
  compare: async (
    path: string,
    base: string,
    target: string,
    fromMergeBase: boolean,
    signal?: AbortSignal,
  ) => {
    const result = await cancellableRead<
      Extract<RepositoryInspectionResult, { kind: "comparison" }>
    >("inspect_repository", path, { kind: "comparison", base, target, fromMergeBase }, signal);
    return result.data;
  },
  compareFile: (
    path: string,
    comparison: Comparison,
    id: string,
    options: DiffOptions,
    signal?: AbortSignal,
  ) =>
    cancellableRead<Diff>(
      "inspect_diff",
      path,
      { kind: "comparison", base: comparison.base, target: comparison.target, id, options },
      signal,
    ),
  jsonDiff: (path: string, selection: Selection, options: DiffOptions, signal?: AbortSignal) =>
    cancellableRead<Diff>(
      "inspect_diff",
      path,
      selection.kind === "changes"
        ? { kind: "changes", staged: selection.id === "staged", options }
        : { ...selection, options },
      signal,
    ),
  inspectRepository: (
    path: string,
    request: RepositoryInspectionRequest,
    id: string,
    progress: (percent: number) => void,
  ) =>
    desktop<RepositoryInspectionResult>("inspect_repository", {
      path,
      request,
      id,
      progress: new Channel(progress),
    }),
  inspectFile: (
    path: string,
    request: FileInspectionRequest,
    id: string,
    progress: (percent: number) => void,
  ) =>
    desktop<FileInspectionResult>("inspect_file", {
      path,
      request,
      id,
      progress: new Channel(progress),
    }),
  action: (
    path: string,
    action: Action,
    id: string = crypto.randomUUID(),
    progress: (percent: number) => void = () => {},
    signing?: (prompt: SigningPrompt) => void,
  ) =>
    desktop<MessageKey>("git_action", {
      path,
      request: { action, id, interactiveSigning: !!signing },
      progress: new Channel(progress),
      signing: new Channel<SigningPrompt>(signing ?? (() => {})),
    }),
};
