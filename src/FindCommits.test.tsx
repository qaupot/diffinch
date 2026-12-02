import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef, Profiler, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import FindCommits from "./FindCommits";
import { git, type CommitSearch, type SearchCommit } from "./lib/git";
import { deferred, fileChange, snapshot } from "./test/fixtures";

const commit: SearchCommit = {
  id: "abcdef123456",
  shortId: "abcdef1",
  parents: [],
  subject: "Fix [toolbar].*",
  description: "Keep keyboard shortcuts visible",
  author: "Avery Chen",
  email: "avery@example.invalid",
  date: "2026-11-13T11:34:00+09:00",
  references: "main, release/search",
};
const matches: CommitSearch = { commits: [commit], hasMore: false };
const empty: CommitSearch = { commits: [], hasMore: false };

it("copies every loaded commit SHA in result order without rescanning or changing selection", async () => {
  const commits = Array.from({ length: 200 }, (_, index) => ({
    ...commit,
    id: index.toString(16).padStart(40, "0"),
  }));
  const search = vi.spyOn(git, "searchCommits").mockResolvedValue({ commits, hasMore: true });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const stored = vi.spyOn(Storage.prototype, "setItem");
  const { input, props, rerender } = setup();
  expect(screen.queryByRole("button", { name: /Copy loaded commit SHAs/ })).toBeNull();
  await type(input, "toolbar");
  rerender(<FindCommits {...props} selected={commits[50]} />);
  props.onSelect.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Copy loaded commit SHAs (200)" }));
  await act(async () => {});
  expect(screen.getByText("Copied commit SHAs: 200")).toBeTruthy();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(commits.map(({ id }) => id).join("\n"));
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(props.onCopyCommit).not.toHaveBeenCalled();
  expect(search).toHaveBeenCalledTimes(1);
  expect(stored).not.toHaveBeenCalled();
  expect(input.value).toBe("toolbar");
  rerender(<FindCommits {...props} selected={commits[199]} />);
  expect(screen.getByText("Copied commit SHAs: 200")).toBeTruthy();
});

it("retries SHA-list copying without rescanning and ignores superseded or unmounted replies", async () => {
  const search = vi.spyOn(git, "searchCommits").mockResolvedValue(matches);
  const superseded = deferred<void>();
  const unmounted = deferred<void>();
  const writeText = vi
    .fn()
    .mockRejectedValueOnce(new Error("clipboard denied"))
    .mockReturnValueOnce(superseded.promise)
    .mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(unmounted.promise);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { input, unmount } = setup();
  await type(input, "toolbar");
  const copy = screen.getByRole("button", { name: "Copy loaded commit SHAs (1)" });
  fireEvent.click(copy);
  await act(async () => {});
  expect(screen.getByRole("alert").textContent).toContain("clipboard denied");
  fireEvent.click(copy);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(copy);
  await act(async () => {});
  expect(screen.getByText("Copied commit SHAs: 1")).toBeTruthy();
  await act(async () => superseded.reject(new Error("old clipboard failure")));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Copied commit SHAs: 1")).toBeTruthy();
  fireEvent.click(copy);
  unmount();
  await act(async () => unmounted.reject(new Error("closed search")));
  expect(search).toHaveBeenCalledTimes(1);
});

it.each(["query", "case", "repository", "inactive", "refresh", "composition"])(
  "invalidates pending SHA-list feedback when the search changes through %s",
  async (change) => {
    const pending = deferred<void>();
    vi.spyOn(git, "searchCommits").mockResolvedValue(matches);
    const writeText = vi.fn().mockReturnValue(pending.promise);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { input, props, rerender } = setup();
    await type(input, "toolbar");
    const copy = screen.getByRole<HTMLButtonElement>("button", {
      name: "Copy loaded commit SHAs (1)",
    });
    fireEvent.click(copy);
    if (change === "query") fireEvent.change(input, { target: { value: "new query" } });
    else if (change === "case")
      fireEvent.click(screen.getByRole("checkbox", { name: "Match case" }));
    else if (change === "repository")
      rerender(<FindCommits {...props} repo={snapshot("/other-repo")} />);
    else if (change === "inactive") rerender(<FindCommits {...props} active={false} />);
    else if (change === "refresh")
      fireEvent.click(screen.getByRole("button", { name: "Refresh results" }));
    else fireEvent.compositionStart(input);
    if (["inactive", "refresh", "composition"].includes(change)) {
      expect(copy.disabled).toBe(true);
      fireEvent.click(copy);
      expect(writeText).toHaveBeenCalledTimes(1);
    } else expect(screen.queryByRole("button", { name: /Copy loaded commit SHAs/ })).toBeNull();
    await act(async () => pending.reject(new Error("obsolete clipboard failure")));
    expect(screen.queryByRole("alert")).toBeNull();
    if (change === "inactive") rerender(<FindCommits {...props} active />);
    else if (change === "composition") fireEvent.compositionEnd(input);
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Copied commit SHAs: 1")).toBeNull();
  },
);

it("removes an old query's copy target during render before search cleanup runs", async () => {
  vi.spyOn(git, "searchCommits").mockResolvedValue(matches);
  let observe = false;
  const staleTargets: boolean[] = [];
  render(
    <Profiler
      id="search-render"
      onRender={() => {
        if (observe)
          staleTargets.push(!!screen.queryByRole("button", { name: /Copy loaded commit SHAs/ }));
      }}
    >
      <FindCommits
        id="render-search"
        repo={snapshot()}
        request={0}
        searchInput={createRef<HTMLInputElement>()}
        selected={null}
        onSelect={vi.fn()}
        onCopyCommit={vi.fn()}
        initialQuery="first"
      />
    </Profiler>,
  );
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(screen.getByRole("button", { name: "Copy loaded commit SHAs (1)" })).toBeTruthy();
  observe = true;
  fireEvent.change(screen.getByRole("textbox", { name: "Find a commit" }), {
    target: { value: "second" },
  });
  expect(staleTargets.length).toBeGreaterThan(0);
  expect(staleTargets.every((value) => !value)).toBe(true);
});

it("uses one Tab stop for search results and moves it with keyboard selection", async () => {
  const commits = Array.from({ length: 200 }, (_, index) => ({
    ...commit,
    id: index.toString(16).padStart(40, "0"),
    subject: `Match ${index + 1}`,
  }));
  const search = vi.spyOn(git, "searchCommits").mockResolvedValue({ commits, hasMore: true });
  const searchInput = createRef<HTMLInputElement>();
  function Search() {
    const [selected, onSelect] = useState<SearchCommit | null>(null);
    return (
      <FindCommits
        id="keyboard-search"
        repo={snapshot()}
        request={0}
        searchInput={searchInput}
        selected={selected}
        onSelect={onSelect}
        onCopyCommit={vi.fn()}
        initialQuery="Match"
      />
    );
  }
  const { container } = render(<Search />);
  await act(() => vi.advanceTimersByTimeAsync(250));
  const rows = Array.from(container.querySelectorAll<HTMLButtonElement>(".find-result"));
  expect(rows).toHaveLength(200);
  function expectTabStop(index: number) {
    const stops = rows.filter((row) => row.tabIndex === 0);
    expect(stops.length).toBe(1);
    expect(stops[0]).toBe(rows[index]);
  }
  expectTabStop(0);
  rows[0].focus();
  for (const [key, index] of [
    ["End", 199],
    ["ArrowDown", 0],
    ["ArrowUp", 199],
    ["Home", 0],
    ["ArrowDown", 1],
  ] as const) {
    fireEvent.keyDown(document.activeElement!, { key });
    expect(document.activeElement).toBe(rows[index]);
    expect(rows[index].getAttribute("aria-pressed")).toBe("true");
    expectTabStop(index);
  }
  searchInput.current!.focus();
  fireEvent.keyDown(searchInput.current!, { key: "Enter" });
  expect(document.activeElement).toBe(searchInput.current);
  expectTabStop(2);
  fireEvent.click(rows[100]);
  expectTabStop(100);
  expect(search).toHaveBeenCalledTimes(1);
});

it("names result buttons with commit metadata while keeping the full body readable separately", async () => {
  const description = `Detailed explanation\n${"Message body paragraph.\n".repeat(500)}`;
  const detailed = { ...commit, description };
  const untitled = { ...commit, id: "b".repeat(40), shortId: "bbbbbbb", subject: "" };
  vi.spyOn(git, "searchCommits").mockResolvedValue({
    commits: [detailed, untitled],
    hasMore: false,
  });
  const { input, props, rerender } = setup();
  await type(input, "body");
  rerender(<FindCommits {...props} selected={detailed} />);
  const row = screen.getByRole("button", { name: /Fix \[toolbar\]/ });
  expect(screen.queryAllByRole("button", { name: /Detailed explanation/ }).length).toBe(0);
  for (const name of [commit.shortId, commit.author, commit.email]) {
    expect(
      screen.getByRole("button", {
        name: (label) => label.includes(commit.subject) && label.includes(name),
      }),
    ).toBe(row);
  }
  expect(row.querySelector("time")?.textContent).toBeTruthy();
  expect(screen.getByRole("button", { name: /No subject/ })).toBeTruthy();
  expect(row.querySelector(".find-result-description")?.textContent).toBe(description);
  const details = screen.getByRole("region", { name: "Commit description" });
  expect(within(details).getByText(/^Detailed explanation/).textContent).toBe(description);
  expect(
    screen.getByRole("group", { name: "Matching commits" }).getAttribute("aria-describedby"),
  ).toBe("find-results-help");
  expect(document.getElementById("find-results-help")?.textContent).toContain("Arrow");
});

it("keeps a reachable first result when the selected commit is absent from the result set", async () => {
  vi.spyOn(git, "searchCommits").mockResolvedValue(matches);
  const { input, props, rerender } = setup();
  await type(input, "toolbar");
  const row = screen.getByRole<HTMLButtonElement>("button", { name: /Fix \[toolbar\]/ });
  expect(row.tabIndex).toBe(0);
  rerender(<FindCommits {...props} selected={{ ...commit, id: "b".repeat(40) }} />);
  expect(row.tabIndex).toBe(0);
  expect(row.getAttribute("aria-pressed")).toBe("false");
});

it("preserves the focused result and its Tab stop during a reordered ref refresh", async () => {
  const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
  const prepended = { ...commit, id: "c".repeat(40), subject: "New match" };
  const updated = { ...second, references: "new-tag" };
  const refreshed = deferred<CommitSearch>();
  const search = vi
    .spyOn(git, "searchCommits")
    .mockResolvedValueOnce({ commits: [commit, second], hasMore: false })
    .mockReturnValueOnce(refreshed.promise);
  const { input, props, rerender } = setup();
  await type(input, "match");
  rerender(<FindCommits {...props} selected={second} />);
  const row = screen.getByRole<HTMLButtonElement>("button", { name: /Second match/ });
  const list = screen.getByRole("group", { name: "Matching commits" });
  row.focus();
  list.scrollTop = 140;
  vi.mocked(HTMLElement.prototype.scrollIntoView).mockClear();
  const repo = {
    ...props.repo,
    tags: [...props.repo.tags, { name: "new-tag", tip: second.id, objectId: second.id }],
  };
  rerender(<FindCommits {...props} repo={repo} selected={second} />);
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(row.tabIndex).toBe(0);
  expect(document.activeElement).toBe(row);
  await act(async () =>
    refreshed.resolve({ commits: [prepended, commit, updated], hasMore: false }),
  );
  expect(props.onSelect).toHaveBeenLastCalledWith(updated);
  rerender(<FindCommits {...props} repo={repo} selected={updated} />);
  const rows = within(list).getAllByRole<HTMLButtonElement>("button");
  expect(rows.filter((button) => button.tabIndex === 0).length).toBe(1);
  expect(row.tabIndex).toBe(0);
  expect(document.activeElement).toBe(row);
  expect(list.scrollTop).toBe(140);
  expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();
  expect(search).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
  "recovers keyboard focus when a ref refresh removes the focused match (empty: %s)",
  async (noMatches) => {
    const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
    const refreshed = deferred<CommitSearch>();
    const search = vi
      .spyOn(git, "searchCommits")
      .mockResolvedValueOnce({ commits: [commit, second], hasMore: false })
      .mockReturnValueOnce(refreshed.promise);
    const { input, props, rerender } = setup();
    await type(input, "match");
    rerender(<FindCommits {...props} selected={second} />);
    const removed = screen.getByRole<HTMLButtonElement>("button", { name: /Second match/ });
    removed.focus();
    const repo = { ...props.repo, tags: [] };
    rerender(<FindCommits {...props} repo={repo} selected={second} />);
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(document.activeElement).toBe(removed);
    await act(async () => refreshed.resolve(noMatches ? empty : matches));
    expect(removed.isConnected).toBe(false);
    expect(props.onSelect).toHaveBeenLastCalledWith(noMatches ? null : commit);
    const target = noMatches
      ? input
      : screen.getByRole<HTMLButtonElement>("button", { name: /Fix \[toolbar\]/ });
    expect(document.activeElement?.tagName).toBe(target.tagName);
    expect(document.activeElement).toBe(target);
    expect(target.tabIndex).toBe(0);
    expect(input.value).toBe("match");
    expect(search).toHaveBeenCalledTimes(2);
  },
);

it.each(["input", "toolbar", "document"] as const)(
  "does not restore removed-result focus after the user moves to the %s",
  async (destination) => {
    const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
    const refreshed = deferred<CommitSearch>();
    vi.spyOn(git, "searchCommits")
      .mockResolvedValueOnce({ commits: [commit, second], hasMore: false })
      .mockReturnValueOnce(refreshed.promise);
    const { input, props, rerender } = setup();
    await type(input, "match");
    rerender(<FindCommits {...props} selected={second} />);
    const removed = screen.getByRole<HTMLButtonElement>("button", { name: /Second match/ });
    removed.focus();
    const repo = { ...props.repo, tags: [] };
    rerender(<FindCommits {...props} repo={repo} selected={second} />);
    await act(() => vi.advanceTimersByTimeAsync(250));
    if (destination === "toolbar") screen.getByRole("button", { name: "Next match" }).focus();
    else {
      input.focus();
      if (destination === "document") input.blur();
    }
    const focused = document.activeElement;
    await act(async () => refreshed.resolve(matches));
    expect(removed.isConnected).toBe(false);
    expect(document.activeElement).toBe(focused);
  },
);

it.each(["query", "case", "repository"] as const)(
  "discards old result focus when the %s changes",
  async (change) => {
    const replacement = deferred<CommitSearch>();
    vi.spyOn(git, "searchCommits")
      .mockResolvedValueOnce(matches)
      .mockReturnValueOnce(replacement.promise);
    const { input, props, rerender } = setup();
    await type(input, "match");
    rerender(<FindCommits {...props} selected={commit} />);
    const removed = screen.getByRole<HTMLButtonElement>("button", { name: /Fix \[toolbar\]/ });
    removed.focus();
    if (change === "query") fireEvent.change(input, { target: { value: "another" } });
    if (change === "case") fireEvent.click(screen.getByRole("checkbox", { name: "Match case" }));
    if (change === "repository")
      rerender(<FindCommits {...props} repo={snapshot("/another-repository")} selected={commit} />);
    expect(removed.isConnected).toBe(false);
    expect(document.activeElement?.tagName).toBe("BODY");
    await act(() => vi.advanceTimersByTimeAsync(250));
    await act(async () => replacement.resolve(matches));
    expect(document.activeElement?.tagName).toBe("BODY");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: /Fix \[toolbar\]/ }).tabIndex,
    ).toBe(0);
  },
);

it("recovers a still-focused result after a busy pause interrupts its refresh", async () => {
  const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
  const paused = deferred<CommitSearch>();
  const resumed = deferred<CommitSearch>();
  const search = vi
    .spyOn(git, "searchCommits")
    .mockResolvedValueOnce({ commits: [commit, second], hasMore: false })
    .mockReturnValueOnce(paused.promise)
    .mockReturnValueOnce(resumed.promise);
  const { input, props, rerender } = setup();
  await type(input, "match");
  rerender(<FindCommits {...props} selected={second} />);
  const removed = screen.getByRole<HTMLButtonElement>("button", { name: /Second match/ });
  removed.focus();
  const repo = { ...props.repo, tags: [] };
  rerender(<FindCommits {...props} repo={repo} selected={second} />);
  await act(() => vi.advanceTimersByTimeAsync(250));
  rerender(<FindCommits {...props} repo={repo} selected={second} active={false} />);
  expect(search.mock.calls[1][4].aborted).toBe(true);
  await act(async () => paused.resolve(empty));
  expect(document.activeElement).toBe(removed);
  rerender(<FindCommits {...props} repo={repo} selected={second} active />);
  await act(() => vi.advanceTimersByTimeAsync(250));
  await act(async () => resumed.resolve(matches));
  expect(document.activeElement?.tagName).toBe("BUTTON");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /Fix \[toolbar\]/ }));
  expect(search).toHaveBeenCalledTimes(3);
});

it("opens a blame commit through its initial search query", async () => {
  vi.spyOn(git, "searchCommits").mockResolvedValue(matches);
  const onSelect = vi.fn();
  render(
    <FindCommits
      id="blame-search"
      repo={snapshot()}
      request={0}
      searchInput={createRef<HTMLInputElement>()}
      selected={null}
      onSelect={onSelect}
      onCopyCommit={vi.fn()}
      initialQuery={commit.id}
    />,
  );
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(git.searchCommits).toHaveBeenCalledWith(
    snapshot().path,
    commit.id,
    "all",
    false,
    expect.any(AbortSignal),
  );
  expect(onSelect).toHaveBeenLastCalledWith(commit);
});

it("navigates from the focused search result even when a different result is selected", async () => {
  const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
  const third = { ...commit, id: "c".repeat(40), subject: "Third match" };
  vi.spyOn(git, "searchCommits").mockResolvedValue({
    commits: [commit, second, third],
    hasMore: false,
  });
  const { input, props, rerender } = setup();
  await type(input, "match");
  rerender(<FindCommits {...props} selected={commit} />);
  const secondRow = screen.getByRole("button", { name: /Second match/ });
  secondRow.focus();
  fireEvent.keyDown(secondRow, { key: "ArrowDown" });
  expect(props.onSelect).toHaveBeenLastCalledWith(third);
  expect(document.activeElement?.textContent).toContain("Third match");
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(props.onSelect).toHaveBeenLastCalledWith(commit);
  fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
  expect(props.onSelect).toHaveBeenLastCalledWith(third);
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(props.onSelect).toHaveBeenLastCalledWith(commit);
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(props.onSelect).toHaveBeenLastCalledWith(third);

  props.onSelect.mockClear();
  for (const modifiers of [
    { ctrlKey: true },
    { altKey: true },
    { metaKey: true },
    { shiftKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ]) {
    expect(fireEvent.keyDown(secondRow, { key: "ArrowDown", ...modifiers })).toBe(true);
  }
  expect(props.onSelect).not.toHaveBeenCalled();
});

it("starts previous-match navigation at the last result when selection is absent", async () => {
  const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
  const third = { ...commit, id: "c".repeat(40), subject: "Third match" };
  vi.spyOn(git, "searchCommits").mockResolvedValue({
    commits: [commit, second, third],
    hasMore: false,
  });
  const { input, props, rerender } = setup();
  await type(input, "match");
  fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
  expect(props.onSelect).toHaveBeenLastCalledWith(third);
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(props.onSelect).toHaveBeenLastCalledWith(third);
  fireEvent.click(screen.getByRole("button", { name: "Next match" }));
  expect(props.onSelect).toHaveBeenLastCalledWith(commit);
  rerender(<FindCommits {...props} selected={commit} />);
  fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
  expect(props.onSelect).toHaveBeenLastCalledWith(third);
});

it.each(["Enter", "Escape"])(
  "preserves the query and selection for modified or consumed %s in commit search",
  async (key) => {
    const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
    const search = vi.spyOn(git, "searchCommits").mockResolvedValue({
      commits: [commit, second],
      hasMore: false,
    });
    const { input, props, rerender } = setup();
    await type(input, "match");
    rerender(<FindCommits {...props} selected={commit} />);
    props.onSelect.mockClear();
    for (const options of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { consumed: true },
    ]) {
      const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      });
      const consumed = "consumed" in options;
      if (consumed) event.preventDefault();
      fireEvent(input, event);
      expect(input.value).toBe("match");
      expect(props.onSelect).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(consumed);
    }
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(search).toHaveBeenCalledOnce();
    fireEvent.keyDown(input, { key });
    expect(props.onSelect).toHaveBeenLastCalledWith(key === "Enter" ? second : null);
    expect(input.value).toBe(key === "Enter" ? "match" : "");
  },
);

it("preserves commit selection and focus when a result-navigation key was already consumed", async () => {
  const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
  const search = vi.spyOn(git, "searchCommits").mockResolvedValue({
    commits: [commit, second],
    hasMore: false,
  });
  const { input, props, rerender } = setup();
  await type(input, "match");
  rerender(<FindCommits {...props} selected={commit} />);
  props.onSelect.mockClear();
  const row = screen.getByRole("button", { name: /Fix \[toolbar\]/ });
  row.focus();
  for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    event.preventDefault();
    fireEvent(row, event);
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(document.activeElement === row).toBe(true);
  }
  fireEvent.keyDown(row, { key: "ArrowDown" });
  expect(props.onSelect).toHaveBeenLastCalledWith(second);
  expect(document.activeElement === screen.getByRole("button", { name: /Second match/ })).toBe(
    true,
  );
  expect(search).toHaveBeenCalledOnce();
});

function setup(path = "/repository", onRender?: () => void) {
  const repo = snapshot(path);
  repo.commits = [commit];
  repo.branches = [{ name: "main", tip: commit.id, current: true, remote: false, upstream: "" }];
  repo.tags = [{ name: "release/search", tip: commit.id, objectId: commit.id }];
  const props = {
    id: "find",
    repo,
    request: 0,
    searchInput: createRef<HTMLInputElement>(),
    selected: null,
    onSelect: vi.fn(),
    onCopyCommit: vi.fn(),
  };
  const view = render(<FindCommits {...props} />, {
    wrapper: onRender
      ? ({ children }) => (
          <Profiler id="search" onRender={onRender}>
            {children}
          </Profiler>
        )
      : undefined,
  });
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Find a commit" });
  return { ...view, props, input };
}

async function type(input: HTMLInputElement, text: string) {
  fireEvent.change(input, { target: { value: text } });
  await act(() => vi.advanceTimersByTimeAsync(250));
}

beforeEach(() => {
  vi.useFakeTimers();
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => vi.useRealTimers());

it("copies the selected search commit without changing the query or fetching results again", async () => {
  const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
  const search = vi
    .spyOn(git, "searchCommits")
    .mockResolvedValue({ commits: [commit, second], hasMore: false });
  const { input, props, rerender } = setup();
  expect(screen.queryAllByRole("button", { name: /Copy.*commit/ }).length).toBe(0);
  await type(input, "match");
  rerender(<FindCommits {...props} selected={commit} />);
  const description = within(screen.getByRole("region", { name: "Commit description" }));
  fireEvent.click(description.getByRole("button", { name: "Copy commit SHA" }));
  expect(props.onCopyCommit).toHaveBeenLastCalledWith("copySha", commit);
  fireEvent.click(description.getByRole("button", { name: "Copy full commit message" }));
  expect(props.onCopyCommit).toHaveBeenLastCalledWith("copyMessage", commit);
  rerender(<FindCommits {...props} selected={second} />);
  props.onSelect.mockClear();
  fireEvent.click(description.getByRole("button", { name: "Copy full commit message" }));
  expect(props.onCopyCommit).toHaveBeenLastCalledWith("copyMessage", second);
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(input.value).toBe("match");
  expect(search).toHaveBeenCalledTimes(1);
});

it.each(["inactive", "demo"] as const)("guards search copy controls in %s mode", (mode) => {
  const { props, rerender } = setup(mode === "demo" ? "" : "/repository");
  rerender(<FindCommits {...props} selected={commit} active={mode !== "inactive"} />);
  const description = within(screen.getByRole("region", { name: "Commit description" }));
  const sha = description.getByRole<HTMLButtonElement>("button", { name: "Copy commit SHA" });
  const message = description.getByRole<HTMLButtonElement>("button", {
    name: "Copy full commit message",
  });
  expect(sha.disabled).toBe(mode === "inactive");
  expect(message.disabled).toBe(true);
  fireEvent.click(message);
  fireEvent.click(sha);
  expect(props.onCopyCommit).toHaveBeenCalledTimes(mode === "demo" ? 1 : 0);
  if (mode === "demo") expect(props.onCopyCommit).toHaveBeenCalledWith("copySha", commit);
});

it("uses one input to find literal text across every commit field as you type", async () => {
  const { input, props, rerender } = setup("");
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(document.activeElement).toBe(input);
  for (const query of [
    "[toolbar].*",
    "SHORTCUTS",
    "abcdef",
    "Avery",
    "@example",
    "main",
    "release/search",
  ]) {
    await type(input, query);
    expect(screen.getByRole("status").textContent).toBe("1 match");
    expect(props.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: commit.id }));
  }
  rerender(<FindCommits {...props} request={1} />);
  expect(input.value).toBe("release/search");
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe(input.value.length);
  expect(screen.getByRole("status").textContent).toBe("1 match");

  await type(input, "avery");
  fireEvent.click(screen.getByRole("checkbox", { name: "Match case" }));
  await act(() => vi.advanceTimersByTimeAsync(250));
  // The lowercase email still matches when case sensitivity is enabled.
  expect(screen.getByRole("status").textContent).toBe("1 match");
  await type(input, "AVERY");
  expect(screen.getByText("No matching commits")).toBeTruthy();
});

it("debounces rapid typing and always searches all fields", async () => {
  const search = vi.spyOn(git, "searchCommits").mockResolvedValue(matches);
  const { input } = setup();
  fireEvent.change(input, { target: { value: "old" } });
  await act(() => vi.advanceTimersByTimeAsync(150));
  fireEvent.change(input, { target: { value: "toolbar" } });
  await act(() => vi.advanceTimersByTimeAsync(249));
  expect(search).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(search).toHaveBeenCalledExactlyOnceWith(
    "/repository",
    "toolbar",
    "all",
    false,
    expect.any(AbortSignal),
  );
  expect(screen.getByRole("status").textContent).toBe("1 match");
});

it("cancels an active scan and starts the replacement before stale results arrive", async () => {
  const first = deferred<CommitSearch>();
  const latest = deferred<CommitSearch>();
  const search = vi
    .spyOn(git, "searchCommits")
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(latest.promise);
  const { input, props } = setup();
  await type(input, "first");
  fireEvent.change(input, { target: { value: "skipped" } });
  expect(search.mock.calls[0][4].aborted).toBe(true);
  await type(input, "latest");
  expect(search).toHaveBeenCalledTimes(2);
  expect(search.mock.calls[1][4].aborted).toBe(false);
  await act(async () => first.resolve(matches));
  expect(search).toHaveBeenLastCalledWith(
    "/repository",
    "latest",
    "all",
    false,
    expect.any(AbortSignal),
  );
  expect(props.onSelect).not.toHaveBeenCalledWith(commit);
  expect(screen.queryByText(commit.subject)).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Searching…");
  await act(async () => latest.resolve(empty));
  expect(screen.getByText("No matching commits")).toBeTruthy();
});

it("clears pending searches and ignores their failures", async () => {
  const first = deferred<CommitSearch>();
  const search = vi
    .spyOn(git, "searchCommits")
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue(matches);
  const { input, props } = setup();
  await type(input, "first");
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  await act(async () => first.reject(new Error("old search failed")));
  expect(input.value).toBe("");
  expect(document.activeElement).toBe(input);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Type to search all commit fields.");
  expect(props.onSelect).toHaveBeenLastCalledWith(null);
  await type(input, "new");
  expect(search).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("status").textContent).toBe("1 match");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(input.value).toBe("");
  expect(props.onSelect).toHaveBeenLastCalledWith(null);
});

it("waits for text composition to finish before searching", async () => {
  const search = vi.spyOn(git, "searchCommits").mockResolvedValue(empty);
  const { input } = setup();
  fireEvent.compositionStart(input);
  await type(input, "검색");
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(search).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(search).toHaveBeenCalledExactlyOnceWith(
    "/repository",
    "검색",
    "all",
    false,
    expect.any(AbortSignal),
  );
});

it("discards results after leaving Find", async () => {
  const pending = deferred<CommitSearch>();
  vi.spyOn(git, "searchCommits").mockReturnValue(pending.promise);
  const { input, props, unmount } = setup();
  await type(input, "toolbar");
  unmount();
  props.onSelect.mockClear();
  await act(async () => pending.resolve(matches));
  expect(props.onSelect).not.toHaveBeenCalled();
});

it.each(["head", "current branch", "branch", "tag", "stash"] as const)(
  "refreshes an existing search when the %s changes",
  async (change) => {
    const search = vi
      .spyOn(git, "searchCommits")
      .mockResolvedValueOnce(empty)
      .mockResolvedValue(matches);
    const { input, props, rerender } = setup();
    await type(input, "toolbar");
    expect(screen.getByText("No matching commits")).toBeTruthy();

    const repo = structuredClone(props.repo);
    if (change === "head") repo.status.head = "b".repeat(40);
    if (change === "current branch") repo.status.branch = null;
    if (change === "branch") repo.branches[0].tip = "b".repeat(40);
    if (change === "tag") repo.tags.push({ name: "new-tag", tip: commit.id, objectId: commit.id });
    if (change === "stash")
      repo.stashes.push({ id: "stash@{0}", tip: commit.id, subject: "Saved" });
    rerender(<FindCommits {...props} repo={repo} />);
    await act(() => vi.advanceTimersByTimeAsync(250));

    expect(search).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status").textContent).toBe("1 match");
    expect(props.onSelect).toHaveBeenLastCalledWith(commit);
  },
);

it("keeps search results and selection when only working files change", async () => {
  const search = vi.spyOn(git, "searchCommits").mockResolvedValue(matches);
  const { input, props, rerender } = setup();
  await type(input, "toolbar");
  props.onSelect.mockClear();
  const repo = structuredClone(props.repo);
  repo.status.files = [fileChange("edited")];
  rerender(<FindCommits {...props} repo={repo} />);
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(search).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("status").textContent).toBe("1 match");
  expect(props.onSelect).not.toHaveBeenCalled();
});

it("pauses hidden scans, ignores cancelled replies, and reuses completed results on return", async () => {
  const paused = deferred<CommitSearch>();
  const search = vi
    .spyOn(git, "searchCommits")
    .mockReturnValueOnce(paused.promise)
    .mockResolvedValue(matches);
  const { input, props, rerender } = setup();
  await type(input, "toolbar");
  rerender(<FindCommits {...props} active={false} />);
  expect(search.mock.calls[0][4].aborted).toBe(true);
  await act(async () => paused.reject({ key: "operationInterrupted" }));
  expect(screen.queryByRole("alert")).toBeNull();
  const repo = structuredClone(props.repo);
  repo.tags.push({ name: "new-tag", tip: commit.id, objectId: commit.id });
  rerender(<FindCommits {...props} repo={repo} active={false} />);
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(search).toHaveBeenCalledTimes(1);
  rerender(<FindCommits {...props} repo={repo} active />);
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(search).toHaveBeenCalledTimes(2);
  expect(props.onSelect).toHaveBeenLastCalledWith(commit);

  props.onSelect.mockClear();
  rerender(<FindCommits {...props} repo={repo} selected={commit} active={false} />);
  expect(screen.getByRole("button", { name: /Fix \[toolbar\]/ }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  rerender(<FindCommits {...props} repo={repo} selected={commit} active />);
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(search).toHaveBeenCalledTimes(2);
  expect(props.onSelect).not.toHaveBeenCalled();
});

it("retains the selected match during ref refreshes and falls back only when it disappears", async () => {
  const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
  const refresh = deferred<CommitSearch>();
  const search = vi
    .spyOn(git, "searchCommits")
    .mockResolvedValueOnce({ commits: [commit, second], hasMore: false })
    .mockReturnValueOnce(refresh.promise)
    .mockResolvedValue(matches);
  const { input, props, rerender } = setup();
  await type(input, "toolbar");
  rerender(<FindCommits {...props} selected={second} />);
  props.onSelect.mockClear();
  const repo = structuredClone(props.repo);
  repo.tags.push({ name: "new-tag", tip: second.id, objectId: second.id });
  rerender(<FindCommits {...props} repo={repo} selected={second} />);
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: /Second match/ }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  const updated = { ...second, references: "new-tag" };
  await act(async () => refresh.resolve({ commits: [commit, updated], hasMore: false }));
  expect(props.onSelect).toHaveBeenLastCalledWith(updated);

  const nextRepo = { ...repo, status: { ...repo.status, head: "c".repeat(40) } };
  rerender(<FindCommits {...props} repo={nextRepo} selected={updated} />);
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(search).toHaveBeenCalledTimes(3);
  expect(props.onSelect).toHaveBeenLastCalledWith(commit);
});

it("preserves a match chosen while refreshed search results are still loading", async () => {
  const second = { ...commit, id: "b".repeat(40), subject: "Second match" };
  const refresh = deferred<CommitSearch>();
  const search = vi
    .spyOn(git, "searchCommits")
    .mockResolvedValueOnce({ commits: [commit, second], hasMore: false })
    .mockReturnValueOnce(refresh.promise);
  const { input, props, rerender } = setup();
  await type(input, "toolbar");
  const repo = { ...props.repo, status: { ...props.repo.status, head: "c".repeat(40) } };
  rerender(<FindCommits {...props} repo={repo} selected={commit} />);
  await act(() => vi.advanceTimersByTimeAsync(250));
  rerender(<FindCommits {...props} repo={repo} selected={second} />);
  await act(async () => refresh.resolve({ commits: [commit, second], hasMore: false }));
  expect(search).toHaveBeenCalledTimes(2);
  expect(props.onSelect).toHaveBeenLastCalledWith(second);
});

it.each(["refresh", "references", "reactivation", "composition"] as const)(
  "blocks copying retained search matches from the first render of %s",
  async (change) => {
    const pending = deferred<CommitSearch>();
    const search = vi
      .spyOn(git, "searchCommits")
      .mockResolvedValueOnce(matches)
      .mockReturnValue(pending.promise);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    let observe = false;
    const frames: boolean[] = [];
    const { input, props, rerender } = setup("/repository", () => {
      if (observe)
        frames.push(
          screen.getByRole<HTMLButtonElement>("button", {
            name: "Copy loaded commit SHAs (1)",
          }).disabled,
        );
    });
    await type(input, "toolbar");
    const row = screen.getByRole("button", { name: /Fix \[toolbar\]/ });
    const group = screen.getByRole("group", { name: "Matching commits" });
    group.scrollTop = 120;
    props.onSelect.mockClear();
    const repo = { ...props.repo, status: { ...props.repo.status, head: "b".repeat(40) } };
    if (change === "reactivation") rerender(<FindCommits {...props} repo={repo} active={false} />);
    if (change === "composition") {
      fireEvent.compositionStart(input);
      rerender(<FindCommits {...props} repo={repo} />);
    }
    observe = true;
    if (change === "refresh")
      fireEvent.click(screen.getByRole("button", { name: "Refresh results" }));
    else if (change === "composition") fireEvent.compositionEnd(input);
    else rerender(<FindCommits {...props} repo={repo} />);
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every(Boolean)).toBe(true);
    expect(screen.getByRole("button", { name: /Fix \[toolbar\]/ }) === row).toBe(true);
    expect(group.scrollTop).toBe(120);
    expect(props.onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Copy loaded commit SHAs (1)" }));
    expect(writeText).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledTimes(2);
    observe = false;
    await act(async () => pending.resolve(matches));
    fireEvent.click(screen.getByRole("button", { name: "Copy loaded commit SHAs (1)" }));
    await act(async () => {});
    expect(writeText).toHaveBeenCalledExactlyOnceWith(commit.id);
  },
);

it.each(["retry", "reactivation", "query"] as const)(
  "clears a failed search from the first render of %s",
  async (change) => {
    const pending = deferred<CommitSearch>();
    vi.spyOn(git, "searchCommits")
      .mockRejectedValueOnce(new Error("old search failure"))
      .mockReturnValueOnce(pending.promise);
    let observe = false;
    const frames: { error: boolean; pending: boolean }[] = [];
    const { input, props, rerender } = setup("/repository", () => {
      if (observe)
        frames.push({
          error: !!screen.queryByRole("alert"),
          pending: screen.getByRole("status").textContent === "Searching…",
        });
    });
    await type(input, "toolbar");
    expect(screen.getByRole("alert").textContent).toContain("old search failure");
    if (change === "reactivation") rerender(<FindCommits {...props} active={false} />);
    observe = true;
    if (change === "retry") fireEvent.click(screen.getByRole("button", { name: "Retry search" }));
    else if (change === "query") fireEvent.change(input, { target: { value: "new query" } });
    else rerender(<FindCommits {...props} active />);
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((frame) => !frame.error && frame.pending)).toBe(true);
    observe = false;
    await act(async () => pending.resolve(matches));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("1 match");
  },
);

it("retries a failed search without changing its query", async () => {
  const search = vi
    .spyOn(git, "searchCommits")
    .mockRejectedValueOnce(new Error("read failed"))
    .mockResolvedValue(matches);
  const { input, props } = setup();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Refresh results" }).disabled).toBe(
    true,
  );
  await type(input, "toolbar");
  expect(screen.getByRole("alert").textContent).toContain("read failed");
  expect(screen.getByRole("status").textContent).toBe("Search failed");
  fireEvent.click(screen.getByRole("button", { name: "Retry search" }));
  expect(screen.queryByRole("alert")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(input.value).toBe("toolbar");
  expect(search).toHaveBeenCalledTimes(2);
  expect(props.onSelect).toHaveBeenLastCalledWith(commit);
  expect(screen.getByRole("status").textContent).toBe("1 match");
});

it.each(["tab", "composition"] as const)(
  "reuses a completed search from the first render after an unchanged %s visit",
  async (change) => {
    const search = vi.spyOn(git, "searchCommits").mockResolvedValue(matches);
    let observe = false;
    const frames: boolean[] = [];
    const { input, props, rerender } = setup("/repository", () => {
      if (observe)
        frames.push(
          screen.getByRole<HTMLButtonElement>("button", {
            name: "Copy loaded commit SHAs (1)",
          }).disabled,
        );
    });
    await type(input, "toolbar");
    props.onSelect.mockClear();
    if (change === "tab") rerender(<FindCommits {...props} active={false} />);
    else fireEvent.compositionStart(input);
    observe = true;
    if (change === "tab") rerender(<FindCommits {...props} active />);
    else fireEvent.compositionEnd(input);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.some(Boolean)).toBe(false);
    expect(search).toHaveBeenCalledTimes(1);
    expect(props.onSelect).not.toHaveBeenCalled();
  },
);

it("reuses a completed ref snapshot after another snapshot fails without staying pending", async () => {
  const search = vi
    .spyOn(git, "searchCommits")
    .mockResolvedValueOnce(matches)
    .mockRejectedValueOnce(new Error("changed refs failed"));
  const { input, props, rerender } = setup();
  await type(input, "toolbar");
  const repo = { ...props.repo, status: { ...props.repo.status, head: "b".repeat(40) } };
  rerender(<FindCommits {...props} repo={repo} />);
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(screen.getByRole("alert").textContent).toContain("changed refs failed");
  rerender(<FindCommits {...props} />);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("1 match");
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Copy loaded commit SHAs (1)",
    }).disabled,
  ).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(search).toHaveBeenCalledTimes(2);
});

it("stops a debounced search until retry or a changed query, even after tab and ref changes", async () => {
  const search = vi.spyOn(git, "searchCommits").mockResolvedValue(matches);
  const { input, props, rerender } = setup();
  fireEvent.change(input, { target: { value: "toolbar" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("status").textContent).toBe("Search stopped");
  const repo = { ...props.repo, status: { ...props.repo.status, head: "b".repeat(40) } };
  rerender(<FindCommits {...props} repo={repo} active={false} />);
  rerender(<FindCommits {...props} repo={repo} active />);
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(search).not.toHaveBeenCalled();
  expect(input.value).toBe("toolbar");
  fireEvent.click(screen.getByRole("button", { name: "Retry search" }));
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(search).toHaveBeenCalledTimes(1);

  fireEvent.change(input, { target: { value: "cancelled" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await type(input, "replacement");
  await type(input, "cancelled");
  expect(search).toHaveBeenCalledTimes(3);
  expect(screen.getByRole("status").textContent).toBe("1 match");
});

it("cancels an active refresh while keeping its results and ignores late replies during retry", async () => {
  const cancelled = deferred<CommitSearch>();
  const retry = deferred<CommitSearch>();
  const search = vi
    .spyOn(git, "searchCommits")
    .mockResolvedValueOnce(matches)
    .mockReturnValueOnce(cancelled.promise)
    .mockReturnValueOnce(retry.promise);
  const { input, props, rerender } = setup();
  await type(input, "toolbar");
  rerender(<FindCommits {...props} selected={commit} />);
  props.onSelect.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Refresh results" }));
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(screen.getByRole("status").textContent).toContain("Searching…");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(search.mock.calls[1][4].aborted).toBe(true);
  expect(input.value).toBe("toolbar");
  expect(screen.getByRole("button", { name: /Fix \[toolbar\]/ }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(props.onSelect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry search" }));
  await act(() => vi.advanceTimersByTimeAsync(250));
  await act(async () => cancelled.resolve(empty));
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  expect(screen.queryByText("No matching commits")).toBeNull();
  await act(async () => retry.resolve(matches));
  expect(search).toHaveBeenCalledTimes(3);
  expect(screen.getByRole("status").textContent).toBe("1 match");
  expect(props.onSelect).toHaveBeenLastCalledWith(commit);
});
