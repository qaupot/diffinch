import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { errorMessage, type LocalizedMessage } from "../i18n";
import { git, type Diff, type DiffContext, type SearchCommit, type Selection } from "../lib/git";
import type { RepositoryState } from "./useRepositoryState";

export function useRepositoryDiff(
  repository: Pick<RepositoryState, "repo" | "view" | "workspaceSelection" | "diffRevision">,
  active: boolean,
  diffVisible: boolean,
  foundCommit: SearchCommit | null,
) {
  const { repo, view, workspaceSelection, diffRevision } = repository;
  const [loadedDiff, setLoadedDiff] = useState<{
    visit: typeof visit;
    key: string;
    selection: string;
    revision: number;
    history: typeof history;
    diff: Diff | null;
    error: LocalizedMessage | null;
  } | null>(null);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [context, setContext] = useState<DiffContext>("3");
  const [chosenParent, setChosenParent] = useState<{
    scope: string;
    parent: number;
    id: string | null;
  }>({ scope: "", parent: 1, id: null });
  const [diffPage, setDiffPage] = useState({ selection: "", page: 0 });
  const [attempt, setAttempt] = useState(0);
  const selectionKind = workspaceSelection?.kind;
  const selectionId = workspaceSelection?.id;
  const selectionStaged = workspaceSelection?.kind === "file" && workspaceSelection.staged;
  const selection = useMemo<Selection | null>(() => {
    if (view === "find") return foundCommit ? { kind: "commit", id: foundCommit.id } : null;
    if (!selectionId) return null;
    if (selectionKind === "changes")
      return { kind: "changes", id: selectionId === "staged" ? "staged" : "unstaged" };
    return selectionKind === "file"
      ? { kind: "file", id: selectionId, staged: selectionStaged }
      : { kind: "commit", id: selectionId };
  }, [selectionKind, selectionId, selectionStaged, view, foundCommit]);
  const commit =
    selection?.kind === "commit"
      ? view === "find"
        ? foundCommit
        : repo.commits.find((commit) => commit.id === selection.id)
      : null;
  const parentScope = JSON.stringify([
    repo.path,
    selection?.kind === "commit" ? selection.id : null,
  ]);
  // Replacement refs can reorder or remove parents without changing the
  // selected commit ID. Keep the reviewed parent by identity when available.
  const chosenIndex =
    chosenParent.scope !== parentScope
      ? 1
      : chosenParent.id === null
        ? chosenParent.parent
        : (commit?.parents.indexOf(chosenParent.id) ?? -1) + 1;
  const parent =
    chosenIndex > 0 && (!commit || chosenIndex <= commit.parents.length) ? chosenIndex : 1;
  const selectionKey = JSON.stringify([repo.path, selection, ignoreWhitespace, context, parent]);
  const page = diffPage.selection === selectionKey ? diffPage.page : 0;
  const diffKey = JSON.stringify([selectionKey, page, attempt]);
  const file =
    selection?.kind === "file"
      ? repo.status.files.find((candidate) => candidate.id === selection.id)
      : undefined;
  const conflictFile =
    (view === "changes" || view === "history") && file?.conflict && !file.submodule ? file : null;
  const conflictId = conflictFile?.id;
  const commitHistory = useMemo(() => ({ commits: repo.commits, commit }), [repo.commits, commit]);
  const history = selection?.kind === "commit" ? commitHistory : null;
  // Mutable and image previews must finish the current read, even when a
  // reopened panel uses the same selection and repository revision.
  const visit = useMemo(
    () => ({ active, view, diffVisible, diffKey, diffRevision, selection, conflictId, history }),
    [active, view, diffVisible, diffKey, diffRevision, selection, conflictId, history],
  );
  const reusableCommit =
    selection?.kind === "commit" &&
    !!loadedDiff?.diff &&
    !loadedDiff.error &&
    !loadedDiff.diff.images?.length;
  const currentDiff =
    loadedDiff?.key === diffKey &&
    loadedDiff.history === history &&
    (reusableCommit || (loadedDiff.revision === diffRevision && loadedDiff.visit === visit))
      ? loadedDiff
      : null;
  const previewDiff =
    currentDiff?.diff ??
    (loadedDiff?.selection === selectionKey && !currentDiff ? loadedDiff.diff : null);
  const cached = useEffectEvent(() => loadedDiff);
  useEffect(() => {
    if (!active || !diffVisible || !repo.path || !selection || conflictId) return;
    const previous = cached();
    // Reuse text commits while the loaded history and selected metadata stay
    // unchanged. Full snapshots and search refreshes can reinterpret the same ID.
    // Working-state refreshes retain the history array and its cached patch.
    // Images may materialize LFS data and still follow the working revision.
    if (
      selection.kind === "commit" &&
      previous?.key === diffKey &&
      previous.history === history &&
      previous.diff &&
      !previous.error &&
      !previous.diff.images?.length
    )
      return;
    const controller = new AbortController();
    const { signal } = controller;
    git
      .jsonDiff(
        repo.path,
        selection,
        {
          ignoreWhitespace,
          page,
          ...(context === "3" ? {} : { context }),
          ...(parent === 1 ? {} : { parent }),
        },
        signal,
      )
      .then((result) => {
        if (signal.aborted) return;
        setLoadedDiff((previous) =>
          previous?.key === diffKey &&
          previous.revision === diffRevision &&
          previous.history === history &&
          !previous.error &&
          previous.diff?.text === result.text &&
          previous.diff.truncated === result.truncated &&
          previous.diff.hunkToken === result.hunkToken &&
          !result.images?.length &&
          !previous.diff.images?.length
            ? previous.visit === visit
              ? previous
              : { ...previous, visit }
            : {
                visit,
                key: diffKey,
                selection: selectionKey,
                revision: diffRevision,
                history,
                diff: result,
                error: null,
              },
        );
      })
      .catch((error: unknown) => {
        if (!signal.aborted)
          setLoadedDiff((previous) => ({
            visit,
            key: diffKey,
            selection: selectionKey,
            revision: diffRevision,
            history,
            diff: previous?.selection === selectionKey ? previous.diff : null,
            error: errorMessage(error),
          }));
      });
    return () => {
      controller.abort();
    };
  }, [
    active,
    visit,
    view,
    diffVisible,
    diffKey,
    diffRevision,
    history,
    repo.path,
    selection,
    selectionKey,
    conflictId,
    ignoreWhitespace,
    page,
    context,
    parent,
  ]);

  return {
    selection,
    selectionKey,
    page,
    setDiffPage,
    currentDiff,
    previewDiff,
    retryDiff: () => setAttempt((value) => value + 1),
    file,
    conflictFile,
    ignoreWhitespace,
    setIgnoreWhitespace,
    context,
    setContext,
    parent,
    setParent: (parent: number) =>
      setChosenParent({ scope: parentScope, parent, id: commit?.parents[parent - 1] ?? null }),
  };
}
