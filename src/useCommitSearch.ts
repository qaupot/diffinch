import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { errorMessage, type LocalizedMessage } from "./i18n";
import { git, type CommitSearch, type SearchCommit, type Snapshot } from "./lib/git";

function searchDemo(repo: Snapshot, query: string, matchCase: boolean): CommitSearch {
  const needle = matchCase ? query : query.toLowerCase();
  const commits = repo.commits
    .map((commit): SearchCommit => ({
      ...commit,
      description: commit.description ?? "",
      references: [
        repo.status.head === commit.id ? "HEAD" : "",
        ...repo.branches.filter(({ tip }) => tip === commit.id).map(({ name }) => name),
        ...repo.tags.filter(({ tip }) => tip === commit.id).map(({ name }) => name),
        ...repo.stashes.filter(({ tip }) => tip === commit.id).map(({ id }) => id),
      ]
        .filter(Boolean)
        .join(", "),
    }))
    .filter((commit) =>
      [
        commit.subject,
        commit.description,
        commit.id,
        commit.author,
        commit.email,
        commit.references,
      ].some((value) => (matchCase ? value : value.toLowerCase()).includes(needle)),
    );
  return { commits: commits.slice(0, 200), hasMore: commits.length > 200 };
}

export function useCommitSearch(
  repo: Snapshot,
  query: string,
  matchCase: boolean,
  composing: boolean,
  onSelect: (commit: SearchCommit | null) => void,
  selected: SearchCommit | null,
  active: boolean,
) {
  const [result, setResult] = useState<{
    key: string;
    requestKey: string;
    data: CommitSearch;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [stoppedQuery, setStoppedQuery] = useState<string | null>(null);
  const running = useRef<{ controller: AbortController; timer: number } | null>(null);
  const scope = useRef<string | null>(null);
  const completed = useRef<string | null>(null);
  const text = query.trim();
  const queryKey = JSON.stringify([repo.path, text, matchCase]);
  // Ref changes can add matches or change reference labels. Working-tree edits
  // should not restart a full-history scan or clear the selected result.
  const historyKey = useMemo(
    () =>
      JSON.stringify([
        repo.status.head,
        repo.status.branch,
        repo.branches.map(({ name, remote, tip }) => [name, remote, tip]),
        repo.tags.map(({ name, tip }) => [name, tip]),
        repo.stashes.map(({ id, tip }) => [id, tip]),
      ]),
    [repo.status.head, repo.status.branch, repo.branches, repo.tags, repo.stashes],
  );
  const requestKey = JSON.stringify([queryKey, historyKey, attempt]);
  const visit = useMemo(() => ({ requestKey, active, composing }), [requestKey, active, composing]);
  const [failure, setFailure] = useState<{
    visit: typeof visit;
    message: LocalizedMessage;
  } | null>(null);
  const error = failure?.visit === visit ? failure.message : null;
  // Retain matches while refreshing, but invalidate their completion before
  // effects run. Successful requests remain reusable across tab/IME changes.
  const pending =
    active &&
    !!text &&
    !composing &&
    stoppedQuery !== queryKey &&
    result?.requestKey !== requestKey &&
    !error;
  const select = useEffectEvent(onSelect);
  const selectedId = useEffectEvent(() => selected?.id);
  const search = useEffectEvent((text: string, caseSensitive: boolean, signal: AbortSignal) =>
    repo.path
      ? git.searchCommits(repo.path, text, "all", caseSensitive, signal)
      : searchDemo(repo, text, caseSensitive),
  );

  useEffect(() => {
    const changedQuery = scope.current !== queryKey;
    if (changedQuery) {
      scope.current = queryKey;
      completed.current = null;
      setStoppedQuery(null);
      setResult(null);
      setFailure(null);
      select(null);
    }
    if (
      !active ||
      !text ||
      composing ||
      (!changedQuery && stoppedQuery === queryKey) ||
      completed.current === requestKey
    ) {
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      try {
        const next = await search(text, matchCase, signal);
        if (signal.aborted) return;
        completed.current = requestKey;
        setResult({ key: queryKey, requestKey, data: next });
        const id = selectedId();
        select(next.commits.find((commit) => commit.id === id) ?? next.commits[0] ?? null);
      } catch (error) {
        if (!signal.aborted) setFailure({ visit, message: errorMessage(error) });
      } finally {
        if (running.current?.controller === controller) running.current = null;
      }
    }, 250);
    running.current = { controller, timer };
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      if (running.current?.controller === controller) running.current = null;
    };
  }, [queryKey, requestKey, visit, text, matchCase, composing, active, stoppedQuery]);

  return {
    result: result?.key === queryKey ? result.data : null,
    error,
    pending,
    stopped: stoppedQuery === queryKey,
    cancel: () => {
      const current = running.current;
      if (!current) return;
      current.controller.abort();
      window.clearTimeout(current.timer);
      running.current = null;
      setStoppedQuery(queryKey);
    },
    refresh: () => {
      setStoppedQuery(null);
      setAttempt((value) => value + 1);
    },
  };
}
