import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler } from "react";
import { beforeAll, expect, it, vi } from "vitest";
import RepositoryReview from "./RepositoryReview";
import { LocaleContext } from "./i18n";
import { git, type RepositoryInspectionResult, type TimelineEntry } from "./lib/git";
import { deferred, snapshot } from "./test/fixtures";

beforeAll(() =>
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  ),
);
beforeAll(() => {
  HTMLElement.prototype.scrollTo = vi.fn();
});
const entry: TimelineEntry = {
  commit: {
    id: "a".repeat(40),
    shortId: "aaaaaaa",
    parents: [],
    subject: "Unpublished work",
    author: "Author",
    email: "a@example.invalid",
    date: "2026-11-20T12:00:00Z",
  },
  selector: null,
  eventDate: null,
  message: null,
};
const diff = {
  text: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+after\n",
  truncated: false,
  hunkToken: null,
};
function setup(
  kind: "sync" | "reflog",
  item: TimelineEntry | TimelineEntry[] = entry,
  hasMore = false,
  incoming = false,
  onRender?: () => void,
) {
  const repo = snapshot();
  repo.status.upstream = "origin/main";
  repo.branches = [
    { name: "main", remote: false, current: true, tip: entry.commit.id, upstream: "origin/main" },
  ];
  const read = vi.spyOn(git, "inspectRepository").mockImplementation(async (_path, request) => {
    if (request.kind === "tools") throw new Error("Unexpected tool inspection in timeline view");
    return request.kind === "comparison"
      ? { kind: "comparison", data: { base: "a", target: "b", files: [] } }
      : request.kind === "diff"
        ? { kind: "diff", data: diff }
        : ({
            kind: request.kind,
            data: {
              entries: Array.isArray(item) ? item : [item],
              hasMore,
              reference: "refs/remotes/origin/main",
            },
          } satisfies RepositoryInspectionResult);
  });
  vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
  const mutate = vi.spyOn(git, "action");
  const fetch = vi.spyOn(git, "fetch");
  const direction = vi.fn();
  const props = {
    repo,
    kind,
    incoming,
    onDirection: direction,
    revision: 0,
    active: true,
    split: false,
    setSplit: vi.fn(),
  };
  const contents = <RepositoryReview {...props} />;
  const view = render(
    onRender ? (
      <Profiler id="review" onRender={onRender}>
        {contents}
      </Profiler>
    ) : (
      contents
    ),
  );
  return { ...view, props, read, mutate, fetch, direction };
}

it.each([
  ["sync", "en", "(No subject)"],
  ["sync", "ko", "(제목 없음)"],
  ["sync", "ja", "（件名なし）"],
  ["reflog", "en", "(No subject)"],
  ["reflog", "ko", "(제목 없음)"],
  ["reflog", "ja", "（件名なし）"],
] as const)(
  "labels an untitled %s commit in %s without changing its inspection target",
  async (kind, locale, label) => {
    const item = {
      ...entry,
      commit: { ...entry.commit, subject: "" },
      message: kind === "reflog" ? "reset: moving to main" : null,
    };
    const { props, rerender, read, mutate, fetch, container } = setup(kind, item);
    await waitFor(() => expect(container.querySelector(".review-entry")).toBeTruthy());
    rerender(
      <LocaleContext.Provider value={locale}>
        <RepositoryReview {...props} />
      </LocaleContext.Provider>,
    );
    const row = await screen.findByRole("button", {
      name: new RegExp(label.replace(/[()]/g, "\\$&")),
    });
    expect(within(row).getByText(label)).toBeTruthy();
    expect(row.querySelector("strong")?.textContent).toBe(item.message || label);
    fireEvent.click(row);
    await screen.findByRole("heading", { name: label });
    await act(async () => {});
    expect(
      read.mock.calls
        .filter(([, request]) => request.kind === "diff")
        .map(([, request]) => request),
    ).toEqual([
      { kind: "diff", id: item.commit.id, options: { page: 0, ignoreWhitespace: false } },
    ]);
    expect(item.commit.subject).toBe("");
    expect(mutate).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(["", "Existing title"])(
  "uses the commit title when a reflog message is empty (subject: %s)",
  async (subject) => {
    const item = { ...entry, commit: { ...entry.commit, subject }, message: "" };
    const { container } = setup("reflog", item);
    await waitFor(() => expect(container.querySelector(".review-entry")).toBeTruthy());
    const row = screen.getByRole("button", {
      name: subject ? /^Existing title/ : /^\(No subject\)/,
    });
    expect(row.querySelector("strong")?.textContent).toBe(subject || "(No subject)");
    fireEvent.click(row);
    expect(screen.getByRole("heading", { name: subject || "(No subject)" })).toBeTruthy();
    expect(item.message).toBe("");
  },
);

it.each(["sync", "reflog"] as const)(
  "filters loaded %s entries without losing the selected diff or querying Git",
  async (kind) => {
    const items = [
      {
        ...entry,
        commit: { ...entry.commit, parents: ["b".repeat(40), "c".repeat(40)] },
      },
      {
        ...entry,
        commit: {
          ...entry.commit,
          id: "b".repeat(40),
          shortId: "bbbbbbb",
          subject: "Fix parser",
          author: "Kim",
          email: "kim@example.invalid",
        },
        selector: kind === "reflog" ? "HEAD@{4}" : null,
        message: kind === "reflog" ? "reset: moving to main" : null,
      },
    ];
    const { read, container, mutate, fetch } = setup(kind, items);
    const first = await screen.findByRole("button", { name: /^Unpublished work/ });
    read.mockResolvedValue({ kind: "diff", data: { ...diff, truncated: true } });
    fireEvent.click(first);
    await act(async () => {});
    fireEvent.change(screen.getByRole("combobox", { name: "Compare parent" }), {
      target: { value: "2" },
    });
    await act(async () => {});
    fireEvent.change(screen.getByRole("combobox", { name: "Context" }), {
      target: { value: "10" },
    });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
    await act(async () => {});
    const requests = read.mock.calls.length;
    const filter = screen.getByRole("searchbox", { name: "Filter loaded entries" });
    const list = container.querySelector<HTMLElement>(".review-entry-list")!;
    const patch = screen.getByRole("region", { name: "Diff contents" });
    patch.scrollTop = 140;
    filter.focus();
    for (const query of [
      "PARSER",
      "kim",
      "KIM@EXAMPLE",
      "bbbbbbb",
      ...(kind === "reflog" ? ["HEAD@{4}", "RESET:"] : []),
    ]) {
      list.scrollTop = 200;
      fireEvent.change(filter, { target: { value: query } });
      expect(list.querySelectorAll(".review-entry")).toHaveLength(1);
      expect(list.querySelectorAll('.review-entry[tabindex="0"]')).toHaveLength(1);
      expect(list.textContent).toContain("Fix parser");
      expect(screen.getByText("1 of 2 loaded entries")).toBeTruthy();
      expect(list.scrollTop).toBe(0);
      expect(document.activeElement).toBe(filter);
      expect(screen.getByRole("region", { name: "Diff contents" })).toBe(patch);
      expect(patch.scrollTop).toBe(140);
    }
    fireEvent.change(filter, { target: { value: "missing entry" } });
    expect(list.querySelector('.review-entry[tabindex="0"]')).toBeNull();
    expect(screen.getByText("No loaded entries match the filter")).toBeTruthy();
    expect(screen.queryByText("No entries to show")).toBeNull();
    expect(screen.getByText("0 of 2 loaded entries")).toBeTruthy();
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Compare parent" }).value).toBe(
      "2",
    );
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("10");
    fireEvent.change(filter, { target: { value: "" } });
    expect(
      list.querySelector<HTMLButtonElement>('.review-entry[tabindex="0"]')?.textContent,
    ).toContain("Unpublished work");
    expect(
      screen.getByRole("button", { name: /^Unpublished work/ }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(read).toHaveBeenCalledTimes(requests);
    expect(mutate).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(["sync", "reflog"] as const)(
  "keeps the %s filter when loading more entries fails and a retry adds matches",
  async (kind) => {
    const { read, container } = setup(kind, entry, true);
    await screen.findByRole("button", { name: /^Unpublished work/ });
    const filter = screen.getByRole<HTMLInputElement>("searchbox", {
      name: "Filter loaded entries",
    });
    fireEvent.change(filter, { target: { value: "older" } });
    expect(screen.getByText("0 of 1 loaded entries")).toBeTruthy();
    const more = deferred<RepositoryInspectionResult>();
    read.mockReturnValueOnce(more.promise);
    fireEvent.click(screen.getByRole("button", { name: "Load more entries" }));
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Load more entries" }).disabled,
    ).toBe(true);
    expect(filter.value).toBe("older");
    expect(screen.getByText("No loaded entries match the filter")).toBeTruthy();
    await act(async () => more.reject({ key: "operationInterrupted" }));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(filter.value).toBe("older");
    const retry = deferred<RepositoryInspectionResult>();
    read.mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
    expect(read.mock.calls.at(-1)![1]).toEqual({
      kind,
      limit: 200,
      ...(kind === "sync" ? { incoming: false } : { reference: "HEAD" }),
    });
    await act(async () =>
      retry.resolve({
        kind,
        data: {
          reference: "HEAD",
          hasMore: false,
          entries: [
            entry,
            {
              ...entry,
              commit: { ...entry.commit, id: "b".repeat(40), subject: "Older matching work" },
            },
          ],
        },
      }),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("1 of 2 loaded entries")).toBeTruthy();
    expect(container.querySelectorAll(".review-entry")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^Older matching work/ })).toBeTruthy();
    expect(filter.value).toBe("older");
    expect(screen.queryByRole("button", { name: "Load more entries" })).toBeNull();
    expect(read).toHaveBeenCalledTimes(3);
  },
);

it.each(["sync", "reflog"] as const)(
  "navigates only filtered %s rows and keeps their original identities",
  async (kind) => {
    const items = ["Keep first", "Excluded middle", "Keep last"].map((subject, index) => ({
      ...entry,
      selector: kind === "reflog" ? `HEAD@{${index}}` : null,
      commit: { ...entry.commit, id: String(index + 1).repeat(40), subject },
    }));
    const { read, container } = setup(kind, items);
    const first = await screen.findByRole("button", { name: /^Keep first/ });
    const last = screen.getByRole("button", { name: /^Keep last/ });
    const filter = screen.getByRole("searchbox", { name: "Filter loaded entries" });
    fireEvent.change(filter, { target: { value: "keep" } });
    expect(screen.queryByRole("button", { name: /^Excluded middle/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Keep last/ })).toBe(last);
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(last);
    expect(last.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {});
    expect(read.mock.calls.at(-1)![1]).toMatchObject({ kind: "diff", id: items[2].commit.id });
    fireEvent.keyDown(last, { key: "Home" });
    expect(document.activeElement).toBe(first);
    await act(async () => {});
    expect(read.mock.calls.at(-1)![1]).toMatchObject({ kind: "diff", id: items[0].commit.id });
    fireEvent.change(filter, { target: { value: "" } });
    expect(container.querySelectorAll(".review-entry")).toHaveLength(3);
    expect(screen.getByRole("button", { name: /^Keep first/ })).toBe(first);
    expect(read.mock.calls.filter(([, request]) => request.kind === kind)).toHaveLength(1);
  },
);

it.each(["sync", "reflog"] as const)(
  "distinguishes an empty %s history from a filter with no matches",
  async (kind) => {
    const { read } = setup(kind, []);
    const filter = screen.getByRole("searchbox", { name: "Filter loaded entries" });
    fireEvent.change(filter, { target: { value: "missing" } });
    await screen.findByText("No entries to show");
    expect(screen.queryByText("No loaded entries match the filter")).toBeNull();
    expect(screen.getByText("0 of 0 loaded entries")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);
  },
);

it.each(["sync", "reflog"] as const)(
  "blocks %s pagination while reactivating without replacing the displayed list",
  async (kind) => {
    const { props, rerender, read, container } = setup(kind, entry, true);
    const row = await screen.findByRole("button", { name: /^Unpublished work/ });
    const list = container.querySelector<HTMLElement>(".review-entry-list")!;
    list.scrollTop = 125;
    const more = screen.getByRole<HTMLButtonElement>("button", { name: "Load more entries" });
    expect(more.disabled).toBe(false);
    const resumed = deferred<RepositoryInspectionResult>();
    read.mockReturnValueOnce(resumed.promise);
    rerender(<RepositoryReview {...props} active={false} />);
    rerender(<RepositoryReview {...props} active />);
    expect(list.getAttribute("aria-busy")).toBe("true");
    expect(more.disabled).toBe(true);
    fireEvent.click(more);
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: /^Unpublished work/ })).toBe(row);
    expect(list.scrollTop).toBe(125);
    await act(async () =>
      resumed.resolve({ kind, data: { entries: [entry], hasMore: true, reference: "HEAD" } }),
    );
    expect(list.getAttribute("aria-busy")).toBe("false");
    expect(more.disabled).toBe(false);
  },
);

it.each(["sync", "reflog"] as const)(
  "navigates %s entries by keyboard using measured page distances and keeps the patch aligned",
  async (kind) => {
    const entries = Array.from({ length: 5 }, (_, index) => ({
      ...entry,
      commit: {
        ...entry.commit,
        id: String(index + 1).repeat(40),
        shortId: String(index + 1).repeat(7),
        subject: `Entry ${index}`,
        parents: ["b".repeat(40), "c".repeat(40)],
      },
      selector: kind === "reflog" ? `HEAD@{${index}}` : null,
    }));
    const { read, mutate, fetch } = setup(kind, entries, true);
    await screen.findByRole("button", { name: /^Entry 0/ });
    const list = screen.getByRole("group", {
      name: "Loaded history entries",
      description: /Arrow Up\/Down.*Tab to leave/,
    });
    Object.defineProperty(list, "clientHeight", { value: 120 });
    const rows = [...list.querySelectorAll<HTMLButtonElement>(".review-entry")];
    expect(rows.flatMap((row, index) => (row.tabIndex === 0 ? [index] : []))).toEqual([0]);
    [0, 40, 130, 180, 300].forEach((top, index) => {
      vi.spyOn(rows[index], "getBoundingClientRect").mockReturnValue({ top } as DOMRect);
    });
    rows[0].focus();
    for (const [key, index] of [
      ["ArrowDown", 1],
      ["Home", 0],
      ["PageDown", 2],
      ["PageDown", 4],
      ["PageUp", 3],
      ["End", 4],
      ["ArrowUp", 3],
    ] as const) {
      fireEvent.keyDown(document.activeElement!, { key });
      expect(document.activeElement).toBe(rows[index]);
      expect(rows[index].getAttribute("aria-pressed")).toBe("true");
      expect(rows.flatMap((row, index) => (row.tabIndex === 0 ? [index] : []))).toEqual([index]);
      await act(async () => {});
      expect(read).toHaveBeenLastCalledWith(
        "/repository",
        {
          kind: "diff",
          id: entries[index].commit.id,
          options: { page: 0, ignoreWhitespace: false },
        },
        expect.any(String),
        expect.any(Function),
      );
    }
    for (const modifiers of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true },
      { isComposing: true },
      { keyCode: 229 },
    ]) {
      expect(fireEvent.keyDown(document.activeElement!, { key: "Home", ...modifiers })).toBe(true);
      expect(document.activeElement).toBe(rows[3]);
    }
    rows[3].addEventListener("keydown", (event) => event.preventDefault(), { once: true });
    fireEvent.keyDown(rows[3], { key: "Home" });
    expect(document.activeElement).toBe(rows[3]);
    fireEvent.keyDown(rows[3], { key: "End" });
    fireEvent.change(screen.getByRole("combobox", { name: "Compare parent" }), {
      target: { value: "2" },
    });
    await act(async () => {});
    const reads = read.mock.calls.length;
    fireEvent.keyDown(rows[4], { key: "ArrowDown" });
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Compare parent" }).value).toBe(
      "2",
    );
    expect(read).toHaveBeenCalledTimes(reads);
    expect(read.mock.calls.filter(([, request]) => request.kind === kind)).toHaveLength(1);
    expect(mutate).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(["sync", "reflog"] as const)(
  "retains the focused %s row when refresh changes its list position",
  async (kind) => {
    const second = {
      ...entry,
      commit: { ...entry.commit, id: "b".repeat(40), subject: "Keep focused entry" },
      selector: kind === "reflog" ? "HEAD@{3}" : null,
    };
    const added = {
      ...entry,
      commit: { ...entry.commit, id: "c".repeat(40), subject: "New entry" },
    };
    const { read, container, mutate, fetch } = setup(kind, [entry, second]);
    const row = await screen.findByRole<HTMLButtonElement>("button", {
      name: /^Keep focused entry/,
    });
    fireEvent.click(row);
    await act(async () => {});
    const refreshed = deferred<RepositoryInspectionResult>();
    read.mockReturnValueOnce(refreshed.promise);
    fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
    row.focus();
    const list = container.querySelector<HTMLElement>(".review-entry-list")!;
    list.scrollTop = 140;
    const next = kind === "sync" ? [added, entry, { ...second }] : [{ ...second }];
    await act(async () =>
      refreshed.resolve({
        kind,
        data: { entries: next, hasMore: false, reference: "HEAD" },
      }),
    );
    expect(row.isConnected).toBe(true);
    expect(document.activeElement === row).toBe(true);
    expect(row.tabIndex).toBe(0);
    expect(list.scrollTop).toBe(140);
    expect(read.mock.calls.filter(([, request]) => request.kind === "diff")).toHaveLength(1);
    expect(mutate).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each([
  ["sync", false],
  ["sync", true],
  ["reflog", false],
  ["reflog", true],
] as const)(
  "recovers lost %s row focus after refresh without selecting a replacement (empty: %s)",
  async (kind, empty) => {
    const second = {
      ...entry,
      commit: { ...entry.commit, id: "b".repeat(40), subject: "Removed entry" },
    };
    const { read, container } = setup(kind, [entry, second]);
    const removed = await screen.findByRole<HTMLButtonElement>("button", {
      name: /^Removed entry/,
    });
    fireEvent.click(removed);
    await act(async () => {});
    const refreshed = deferred<RepositoryInspectionResult>();
    read.mockReturnValueOnce(refreshed.promise);
    fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
    removed.focus();
    await act(async () =>
      refreshed.resolve({
        kind,
        data: { entries: empty ? [] : [entry], hasMore: false, reference: "HEAD" },
      }),
    );
    const target = empty
      ? screen.getByRole("searchbox", { name: "Filter loaded entries" })
      : screen.getByRole("button", { name: /^Unpublished work/ });
    expect(removed.isConnected).toBe(false);
    expect(document.activeElement === target).toBe(true);
    expect(target.tabIndex).toBe(0);
    expect(container.querySelector('.review-entry[aria-pressed="true"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy commit SHA" })).toBeNull();
    expect(read.mock.calls.filter(([, request]) => request.kind === "diff")).toHaveLength(1);
  },
);

it.each([
  "filter",
  "outside",
  "blur",
  "dialog",
  "hidden",
  "inert",
  "aria-hidden",
  "query",
  "inactive",
])(
  "does not recover removed-row focus after the user changes context through %s",
  async (change) => {
    const second = {
      ...entry,
      commit: { ...entry.commit, id: "b".repeat(40), subject: "Removed entry" },
    };
    const { read, props, rerender, container } = setup("sync", [entry, second]);
    const removed = await screen.findByRole<HTMLButtonElement>("button", {
      name: /^Removed entry/,
    });
    const refreshed = deferred<RepositoryInspectionResult>();
    read.mockReturnValueOnce(refreshed.promise);
    const refresh = screen.getByRole("button", { name: "Refresh history" });
    fireEvent.click(refresh);
    removed.focus();
    const filter = screen.getByRole("searchbox", { name: "Filter loaded entries" });
    let target: Element = document.body;
    const dialog = document.createElement("dialog");
    try {
      if (change === "filter" || change === "outside") {
        target = change === "filter" ? filter : screen.getByRole("button", { name: "Outgoing" });
        (target as HTMLElement).focus();
      } else if (change === "blur") removed.blur();
      else if (change === "dialog") {
        dialog.open = true;
        document.body.append(dialog);
      } else if (["hidden", "inert", "aria-hidden"].includes(change)) {
        container.setAttribute(change, change === "aria-hidden" ? "true" : "");
      } else if (change === "query") {
        fireEvent.change(filter, { target: { value: "Unpublished" } });
      } else rerender(<RepositoryReview {...props} active={false} />);
      const next: RepositoryInspectionResult = {
        kind: "sync",
        data: { entries: [entry], hasMore: false, reference: "HEAD" },
      };
      await act(async () => refreshed.resolve(next));
      if (change === "inactive") {
        read.mockResolvedValue(next);
        rerender(<RepositoryReview {...props} />);
        await act(async () => {});
      }
      expect(removed.isConnected).toBe(false);
      expect(document.activeElement === target).toBe(true);
      dialog.remove();
      for (const attribute of ["hidden", "inert", "aria-hidden"])
        container.removeAttribute(attribute);
      if (change === "query") fireEvent.change(filter, { target: { value: "" } });
      rerender(<RepositoryReview {...props} />);
      expect(document.activeElement === target).toBe(true);
      expect(read.mock.calls.filter(([, request]) => request.kind === "diff")).toHaveLength(0);
    } finally {
      dialog.remove();
    }
  },
);

it.each(["eventDate", "message"] as const)(
  "replaces a focused reflog event when its %s changes without selecting its replacement",
  async (field) => {
    const original = {
      ...entry,
      selector: "HEAD@{0}",
      eventDate: "2030-04-05T06:07:08+09:00",
      message: "reset: old event",
    };
    const { read, container } = setup("reflog", original);
    const removed = await screen.findByRole("button", { name: /^reset: old event/ });
    fireEvent.click(removed);
    await act(async () => {});
    const refreshed = deferred<RepositoryInspectionResult>();
    read.mockReturnValueOnce(refreshed.promise);
    fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
    removed.focus();
    const changed = {
      ...original,
      [field]: field === "eventDate" ? "2030-04-05T07:08:09+09:00" : "reset: new event",
    };
    await act(async () =>
      refreshed.resolve({
        kind: "reflog",
        data: { entries: [changed], hasMore: false, reference: "HEAD" },
      }),
    );
    const replacement = container.querySelector<HTMLButtonElement>(".review-entry")!;
    expect(removed.isConnected).toBe(false);
    expect(document.activeElement === replacement).toBe(true);
    expect(replacement.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("button", { name: "Copy commit SHA" })).toBeNull();
    expect(read.mock.calls.filter(([, request]) => request.kind === "diff")).toHaveLength(1);
  },
);

it.each(["sync", "reflog"] as const)(
  "keeps %s rows, scroll position, and the selected patch while loading more and retrying",
  async (kind) => {
    const { container, read } = setup(kind, entry, true);
    const row = await screen.findByRole("button", { name: /Unpublished work/ });
    fireEvent.click(row);
    await act(async () => {});
    const list = container.querySelector<HTMLElement>(".review-entry-list")!;
    list.scrollTop = 240;
    const more = deferred<RepositoryInspectionResult>();
    const retry = deferred<RepositoryInspectionResult>();
    read.mockReturnValueOnce(more.promise).mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByRole("button", { name: "Load more entries" }));
    expect(screen.getByRole("button", { name: /Unpublished work/ })).toBe(row);
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(list.scrollTop).toBe(240);
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Load more entries" }).disabled,
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Copy commit SHA" })).toBeTruthy();
    await act(async () => more.reject({ key: "operationInterrupted" }));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Unpublished work/ })).toBe(row);
    fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: /Unpublished work/ })).toBe(row);
    await act(async () =>
      retry.resolve({
        kind,
        data: {
          reference: "refs/remotes/origin/main",
          hasMore: false,
          entries: [
            entry,
            { ...entry, commit: { ...entry.commit, id: "b".repeat(40), subject: "Older work" } },
          ],
        },
      }),
    );
    expect(screen.getByRole("button", { name: /Older work/ })).toBeTruthy();
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(list.scrollTop).toBe(240);
    expect(read.mock.calls.filter(([, request]) => request.kind === "diff")).toHaveLength(1);
  },
);

it.each([
  ["sync", false],
  ["sync", true],
  ["reflog", false],
] as const)(
  "preserves the %s review when reselecting the current entry or direction (incoming: %s)",
  async (kind, incoming) => {
    const item = {
      ...entry,
      commit: { ...entry.commit, parents: ["b".repeat(40), "c".repeat(40)] },
    };
    const { read, direction, mutate, fetch } = setup(kind, item, false, incoming);
    const row = await screen.findByRole("button", { name: /Unpublished work/ });
    read.mockResolvedValue({ kind: "diff", data: { ...diff, truncated: true } });
    fireEvent.click(row);
    await act(async () => {});
    fireEvent.change(screen.getByRole("combobox", { name: "Compare parent" }), {
      target: { value: "2" },
    });
    await act(async () => {});
    fireEvent.change(screen.getByRole("combobox", { name: "Context" }), {
      target: { value: "10" },
    });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
    await act(async () => {});
    expect(read.mock.calls.at(-1)![1]).toEqual({
      kind: "diff",
      id: item.commit.id,
      options: { page: 1, ignoreWhitespace: false, parent: 2, context: "10" },
    });
    read.mockResolvedValueOnce({
      kind,
      data: {
        entries: [{ ...item, commit: { ...item.commit } }],
        reference: kind === "sync" ? "refs/remotes/origin/main" : "HEAD",
        hasMore: false,
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
    await act(async () => {});
    const requests = read.mock.calls.length;
    fireEvent.click(row);
    if (kind === "sync")
      fireEvent.click(screen.getByRole("button", { name: incoming ? "Incoming" : "Outgoing" }));
    await act(async () => {});
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Compare parent" }).value).toBe(
      "2",
    );
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("10");
    expect(read).toHaveBeenCalledTimes(requests);
    expect(direction).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("treats another reflog event for the same commit as a new selection", async () => {
  const commit = { ...entry.commit, parents: ["b".repeat(40), "c".repeat(40)] };
  const first = {
    ...entry,
    commit,
    selector: "HEAD@{0}",
    message: "first event",
    eventDate: "2026-11-20T12:00:00Z",
  };
  const second = { ...first, selector: "HEAD@{1}", message: "second event" };
  const { read } = setup("reflog", [first, second]);
  const firstRow = await screen.findByRole("button", { name: /^first event/ });
  read.mockResolvedValue({ kind: "diff", data: { ...diff, truncated: true } });
  fireEvent.click(firstRow);
  await act(async () => {});
  fireEvent.change(screen.getByRole("combobox", { name: "Compare parent" }), {
    target: { value: "2" },
  });
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
  await act(async () => {});
  const secondRow = screen.getByRole("button", { name: /^second event/ });
  fireEvent.click(secondRow);
  await act(async () => {});
  expect(firstRow.getAttribute("aria-pressed")).toBe("false");
  expect(secondRow.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Compare parent" }).value).toBe(
    "1",
  );
  expect(read.mock.calls.at(-1)![1]).toEqual({
    kind: "diff",
    id: commit.id,
    options: { page: 0, ignoreWhitespace: false },
  });
});

it("reports the timeline limit only after its final window loads successfully", async () => {
  const { read } = setup("sync", entry, true);
  await screen.findByRole("button", { name: /Unpublished work/ });
  for (let page = 1; page < 19; page++) {
    fireEvent.click(screen.getByRole("button", { name: "Load more entries" }));
    await act(async () => {});
  }
  const last = deferred<RepositoryInspectionResult>();
  read.mockReturnValueOnce(last.promise);
  fireEvent.click(screen.getByRole("button", { name: "Load more entries" }));
  expect(screen.queryByText(/2,000/)).toBeNull();
  await act(async () => last.reject({ key: "operationInterrupted" }));
  expect(screen.queryByText(/2,000/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
  expect(await screen.findByText(/2,000/)).toBeTruthy();
});
it("loads a preview diff only after selection without fetching or mutating Git", async () => {
  const { read, mutate, fetch, direction } = setup("sync");
  const commit = await screen.findByRole("button", { name: /Unpublished work/ });
  expect(read).toHaveBeenCalledTimes(1);
  fireEvent.click(commit);
  await waitFor(() =>
    expect(read).toHaveBeenCalledWith(
      "/repository",
      { kind: "diff", id: entry.commit.id, options: { page: 0, ignoreWhitespace: false } },
      expect.any(String),
      expect.any(Function),
    ),
  );
  expect(screen.getByRole("button", { name: "Copy commit SHA" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Incoming" }));
  expect(direction).toHaveBeenCalledWith(true);
  expect(mutate).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
it.each(["sync", "reflog"] as const)(
  "retries a failed %s patch and missing image without replacing the reviewed selection",
  async (kind) => {
    const item = {
      ...entry,
      commit: { ...entry.commit, parents: ["b".repeat(40), "c".repeat(40)] },
    };
    const { read, container, mutate, fetch } = setup(kind, item);
    const row = await screen.findByRole("button", { name: /Unpublished work/ });
    fireEvent.click(row);
    await act(async () => {});
    fireEvent.change(screen.getByRole("combobox", { name: "Compare parent" }), {
      target: { value: "2" },
    });
    await act(async () => {});
    read.mockRejectedValueOnce({ key: "operationInterrupted" });
    fireEvent.change(screen.getByRole("combobox", { name: "Context" }), {
      target: { value: "all" },
    });
    const retry = await screen.findByRole("button", { name: "Retry" });
    const list = container.querySelector<HTMLElement>(".review-entry-list")!;
    list.scrollTop = 240;
    const failedRequest = read.mock.calls.at(-1)![1];
    const pending = deferred<RepositoryInspectionResult>();
    read.mockReturnValueOnce(pending.promise);
    fireEvent.click(retry);
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(list.scrollTop).toBe(240);
    expect(read.mock.calls.at(-1)![1]).toEqual(failedRequest);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    const imageDiff = {
      ...diff,
      images: [
        {
          path: "image.svg",
          originalPath: null,
          before: null,
          after: { dataUrl: null, size: 6, error: "lfsImageMissing" as const },
        },
      ],
    };
    await act(async () => pending.resolve({ kind: "diff", data: imageDiff }));
    const dataUrl = `data:image/svg+xml;base64,${btoa("<svg/>")}`;
    read.mockResolvedValueOnce({
      kind: "diff",
      data: {
        ...imageDiff,
        images: [{ ...imageDiff.images[0], after: { dataUrl, size: 6, error: null } }],
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      (await screen.findByRole("img", { name: "image.svg after changes" })).getAttribute("src"),
    ).toBe(dataUrl);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Compare parent" }).value).toBe(
      "2",
    );
    fireEvent.click(screen.getByRole("button", { name: "Text diff" }));
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("all");
    expect(read.mock.calls.filter(([, request]) => request.kind === kind)).toHaveLength(1);
    expect(read.mock.calls.at(-1)![1]).toEqual(failedRequest);
    expect(mutate).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);
it("lets users inspect an existing local branch reflog", async () => {
  const { read, mutate } = setup("reflog");
  await screen.findByRole("button", { name: /Unpublished work/ });
  fireEvent.change(screen.getByRole("combobox", { name: "Reference" }), {
    target: { value: "refs/heads/main" },
  });
  await waitFor(() =>
    expect(read).toHaveBeenLastCalledWith(
      "/repository",
      { kind: "reflog", reference: "refs/heads/main", limit: 100 },
      expect.any(String),
      expect.any(Function),
    ),
  );
  expect(mutate).not.toHaveBeenCalled();
});

it("shows reflog event time and requests the selected merge parent and context", async () => {
  const item = {
    ...entry,
    eventDate: "2030-04-05T06:07:08+09:00",
    selector: "HEAD@{0}",
    commit: { ...entry.commit, parents: ["b".repeat(40), "c".repeat(40)] },
  };
  const { read } = setup("reflog", item);
  fireEvent.click(await screen.findByRole("button", { name: /Unpublished work/ }));
  expect(screen.getByTitle("Reference changed at").getAttribute("datetime")).toBe(item.eventDate);
  fireEvent.change(screen.getByRole("combobox", { name: "Compare parent" }), {
    target: { value: "2" },
  });
  fireEvent.change(screen.getByRole("combobox", { name: "Context" }), { target: { value: "all" } });
  await waitFor(() =>
    expect(read).toHaveBeenLastCalledWith(
      "/repository",
      {
        kind: "diff",
        id: entry.commit.id,
        options: { page: 0, ignoreWhitespace: false, parent: 2, context: "all" },
      },
      expect.any(String),
      expect.any(Function),
    ),
  );
});

it.each(["sync", "reflog"] as const)(
  "keeps clipboard feedback when copying a newly selected %s commit before passive cleanup",
  async (kind) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    let copied = false;
    const { mutate, fetch } = setup(kind, entry, false, false, () => {
      const button = screen.queryByRole("button", { name: "Copy commit SHA" });
      if (!copied && button) {
        copied = true;
        button.click();
      }
    });
    fireEvent.click(await screen.findByRole("button", { name: /Unpublished work/ }));
    await act(async () => {});
    expect(writeText).toHaveBeenCalledExactlyOnceWith(entry.commit.id);
    expect(screen.queryByText("Commit SHA copied") !== null).toBe(true);
    expect(mutate).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(["success", "failure"] as const)(
  "ignores late clipboard %s after selecting another reflog event for the same commit",
  async (result) => {
    const pending = deferred<void>();
    const writeText = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const first = { ...entry, selector: "HEAD@{0}", message: "First event" };
    const second = { ...entry, selector: "HEAD@{1}", message: "Second event" };
    setup("reflog", [first, second]);
    fireEvent.click(await screen.findByRole("button", { name: /First event/ }));
    fireEvent.click(screen.getByRole("button", { name: "Copy commit SHA" }));
    fireEvent.click(screen.getByRole("button", { name: /Second event/ }));
    await act(async () =>
      result === "success"
        ? pending.resolve(undefined)
        : pending.reject(new Error("old event failure")),
    );
    expect(screen.queryByText("Commit SHA copied")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /First event/ }));
    expect(screen.queryByText("Commit SHA copied")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy commit SHA" }));
    await screen.findByText("Commit SHA copied");
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(entry.commit.id);
  },
);

it.each(["success", "failure"] as const)(
  "does not restore a late clipboard %s when reopening the review",
  async (result) => {
    const pending = deferred<void>();
    const writeText = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { props, rerender } = setup("sync");
    fireEvent.click(await screen.findByRole("button", { name: /Unpublished work/ }));
    fireEvent.click(screen.getByRole("button", { name: "Copy commit SHA" }));
    rerender(<RepositoryReview {...props} active={false} />);
    await act(async () =>
      result === "success"
        ? pending.resolve(undefined)
        : pending.reject(new Error("inactive copy failure")),
    );
    expect(screen.queryByText("Commit SHA copied")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(<RepositoryReview {...props} />);
    await act(async () => {});
    expect(screen.queryByText("Commit SHA copied")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy commit SHA" }));
    await screen.findByText("Commit SHA copied");
    expect(writeText).toHaveBeenCalledTimes(2);
  },
);

it("retains clipboard feedback while filtering and refreshing an unchanged selected event", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const item = { ...entry, selector: "HEAD@{0}", message: "Latest event" };
  const { read } = setup("reflog", item);
  fireEvent.click(await screen.findByRole("button", { name: /Latest event/ }));
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Copy commit SHA" }));
  await screen.findByText("Commit SHA copied");
  const reads = read.mock.calls.length;
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter loaded entries" }), {
    target: { value: "no matching event" },
  });
  expect(screen.getByText("Commit SHA copied")).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(reads);
  read.mockResolvedValueOnce({
    kind: "reflog",
    data: { entries: [{ ...item, commit: { ...item.commit } }], reference: "HEAD", hasMore: false },
  });
  fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
  await act(async () => {});
  expect(screen.getByText("Commit SHA copied")).toBeTruthy();
  expect(screen.getByRole("searchbox", { name: "Filter loaded entries" })).toHaveProperty(
    "value",
    "no matching event",
  );
  expect(writeText).toHaveBeenCalledExactlyOnceWith(entry.commit.id);
  expect(read).toHaveBeenCalledTimes(reads + 1);
});

it("clears clipboard failures on retry and ignores replies for superseded copies and selections", async () => {
  const slow = deferred<void>();
  const departed = deferred<void>();
  const writeText = vi
    .fn()
    .mockRejectedValueOnce(new Error("clipboard denied"))
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(departed.promise);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  setup("sync");
  fireEvent.click(await screen.findByRole("button", { name: /Unpublished work/ }));
  const copy = screen.getByRole("button", { name: "Copy commit SHA" });
  fireEvent.click(copy);
  expect((await screen.findByRole("alert")).textContent).toContain("clipboard denied");
  fireEvent.click(copy);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(copy);
  await screen.findByText("Commit SHA copied");
  expect(writeText).toHaveBeenLastCalledWith(entry.commit.id);
  await act(async () => slow.reject(new Error("late failure")));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Commit SHA copied")).toBeTruthy();
  fireEvent.click(copy);
  expect(screen.queryByText("Commit SHA copied")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Incoming" }));
  await act(async () => departed.reject(new Error("old selection failure")));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy commit SHA" })).toBeNull();
});

it("returns to HEAD when the chosen local branch disappears", async () => {
  const { props, read, rerender } = setup("reflog");
  await screen.findByRole("button", { name: /Unpublished work/ });
  fireEvent.change(screen.getByRole("combobox", { name: "Reference" }), {
    target: { value: "refs/heads/main" },
  });
  await act(async () => {});
  read.mockClear();
  rerender(<RepositoryReview {...props} repo={{ ...props.repo, branches: [] }} revision={1} />);
  await act(async () => {});
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Reference" }).value).toBe("HEAD");
  expect(read).toHaveBeenCalledExactlyOnceWith(
    props.repo.path,
    { kind: "reflog", reference: "HEAD", limit: 100 },
    expect.any(String),
    expect.any(Function),
  );
  read.mockClear();
  rerender(<RepositoryReview {...props} revision={2} />);
  await act(async () => {});
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Reference" }).value).toBe("HEAD");
  expect(read).toHaveBeenCalledExactlyOnceWith(
    props.repo.path,
    { kind: "reflog", reference: "HEAD", limit: 100 },
    expect.any(String),
    expect.any(Function),
  );
});

it.each(["eventDate", "message"] as const)(
  "clears a reflog selection when its %s changes at the same selector and commit",
  async (field) => {
    const original = {
      ...entry,
      selector: "HEAD@{0}",
      eventDate: "2030-04-05T06:07:08+09:00",
      message: "reset: old event",
    };
    const { props, read, rerender } = setup("reflog", original);
    fireEvent.click(await screen.findByRole("button", { name: /reset: old event/ }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Copy commit SHA" })).toBeTruthy();
    const changed = {
      ...original,
      [field]: field === "eventDate" ? "2030-04-05T07:08:09+09:00" : "reset: new event",
    };
    read.mockResolvedValue({
      kind: "reflog",
      data: { entries: [changed], hasMore: false, reference: "HEAD" },
    });
    rerender(<RepositoryReview {...props} revision={1} />);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Copy commit SHA" })).toBeNull();
    expect(
      screen
        .getByRole("button", { name: new RegExp(changed.message) })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  },
);

it("explains why an unborn HEAD cannot display its existing reflog", async () => {
  const { props, read, rerender } = setup("reflog");
  read.mockResolvedValue({
    kind: "reflog",
    data: { entries: [], hasMore: false, reference: "HEAD" },
  });
  rerender(
    <RepositoryReview
      {...props}
      repo={{ ...props.repo, status: { ...props.repo.status, head: null } }}
      revision={1}
    />,
  );
  expect(await screen.findByText(/HEAD does not point to a commit yet/)).toBeTruthy();
  expect(screen.queryByText("No entries to show")).toBeNull();
  read.mockResolvedValue({
    kind: "reflog",
    data: { entries: [entry], hasMore: false, reference: "refs/heads/main" },
  });
  fireEvent.change(screen.getByRole("combobox", { name: "Reference" }), {
    target: { value: "refs/heads/main" },
  });
  expect(await screen.findByRole("button", { name: /Unpublished work/ })).toBeTruthy();
  expect(screen.queryByText(/HEAD does not point to a commit yet/)).toBeNull();
});
