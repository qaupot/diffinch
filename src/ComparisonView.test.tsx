import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";
import ComparisonView from "./ComparisonView";
import { git, type Comparison, type Diff } from "./lib/git";
import { deferred, snapshot } from "./test/fixtures";

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollTo = function (options?: number | ScrollToOptions, y?: number) {
    this.scrollTop = typeof options === "number" ? (y ?? 0) : (options?.top ?? this.scrollTop);
  };
});

async function setupPathCopy(count = 2) {
  const repo = snapshot();
  repo.status.upstream = "origin/main";
  const comparison: Comparison = {
    base: "a".repeat(40),
    target: "b".repeat(40),
    files: Array.from({ length: count }, (_, index) => ({
      id: `f${index}`,
      path: index === count - 1 ? "docs/새 이름.txt" : `src/file-${index}.txt`,
      originalPath: index === count - 1 ? "Legacy/old.txt" : null,
      additions: 1,
      deletions: 1,
    })),
  };
  const compare = vi.spyOn(git, "compare").mockResolvedValue(comparison);
  const read = vi.spyOn(git, "compareFile").mockResolvedValue({
    text: "diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-before\n+reviewed\n",
    truncated: true,
    hunkToken: null,
  });
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const action = vi.spyOn(git, "action");
  const props = { repo, revision: 0, split: false, setSplit: vi.fn() };
  const view = render(<ComparisonView {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  await screen.findByText("reviewed");
  return { ...view, props, comparison, compare, read, writeText, action };
}

it("copies all filtered comparison paths beyond the virtual window without changing the reviewed diff", async () => {
  const { container, comparison, compare, read, writeText, action } = await setupPathCopy(1000);
  fireEvent.change(screen.getByRole("combobox", { name: "Context" }), { target: { value: "10" } });
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
  await act(async () => {});
  const source = screen.getByText("reviewed");
  const diffScroll = container.querySelector<HTMLElement>(".review-scroll")!;
  diffScroll.scrollTop = 125;
  const reads = read.mock.calls.length;
  expect(container.querySelectorAll(".compare-file").length).toBeLessThan(50);
  expect(screen.queryByRole("button", { name: /^docs\/새 이름/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Copy file paths (1,000)" }));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(
    comparison.files.map((file) => file.path).join("\n"),
  );
  await screen.findByText("Paths copied: 1,000");
  const filter = screen.getByRole("searchbox", { name: "Filter comparison files" });
  fireEvent.change(filter, { target: { value: "LEGACY/" } });
  expect(screen.queryByText("Paths copied: 1,000")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Copy file paths (1)" }));
  expect(writeText).toHaveBeenLastCalledWith("docs/새 이름.txt");
  await screen.findByText("Paths copied: 1");
  expect(screen.getByText("reviewed")).toBe(source);
  expect(diffScroll.scrollTop).toBe(125);
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("10");
  expect(read).toHaveBeenCalledTimes(reads);
  fireEvent.change(filter, { target: { value: "missing" } });
  const empty = screen.getByRole<HTMLButtonElement>("button", { name: "Copy file paths (0)" });
  expect(empty.disabled).toBe(true);
  fireEvent.click(empty);
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(compare).toHaveBeenCalledOnce();
  expect(action).not.toHaveBeenCalled();
});

it("keeps one visible comparison Tab stop and recovers scroll-lost focus without changing the patch", async () => {
  const { read, compare, action } = await setupPathCopy(1000);
  fireEvent.change(screen.getByRole("combobox", { name: "Context" }), { target: { value: "10" } });
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
  await act(async () => {});
  const patch = screen.getByText("reviewed");
  const diffScroll = screen.getByRole("region", { name: "Diff contents" });
  diffScroll.scrollTop = 125;
  const reads = read.mock.calls.length;
  const scroll = screen.getByRole("group", {
    name: "Files in comparison",
    description: /Arrow Up\/Down.*Tab to leave/,
  });
  Object.defineProperty(scroll, "clientHeight", { value: 360 });
  fireEvent.scroll(scroll);
  const initialTabStops = [...scroll.querySelectorAll("button")].filter(
    (button) => button.tabIndex === 0,
  ).length;
  const first = screen.getByRole<HTMLButtonElement>("button", { name: /^src\/file-0\.txt/ });
  await act(async () => first.focus());
  expect(first.tabIndex).toBe(0);
  scroll.scrollTop = 36 * 500;
  fireEvent.scroll(scroll);
  const visible = screen.getByRole<HTMLButtonElement>("button", { name: /^src\/file-500\.txt/ });
  expect(first.isConnected).toBe(false);
  expect(document.activeElement === visible).toBe(true);
  expect(initialTabStops).toBe(1);
  expect(visible.tabIndex).toBe(0);
  expect(visible.getAttribute("aria-pressed")).toBe("false");
  expect(scroll.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
  expect(scroll.querySelector("button")?.getAttribute("title")).toBe("src/file-488.txt");
  expect(scroll.scrollTop).toBe(36 * 500);
  expect(screen.getByText("reviewed") === patch).toBe(true);
  expect(diffScroll.scrollTop).toBe(125);
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("10");
  expect(read).toHaveBeenCalledTimes(reads);
  expect(compare).toHaveBeenCalledOnce();
  expect(action).not.toHaveBeenCalled();
  const filter = screen.getByRole("searchbox", { name: "Filter comparison files" });
  act(() => filter.focus());
  expect(scroll.querySelector('button[tabindex="0"]') === visible).toBe(true);
  act(() => visible.focus());
  fireEvent.keyDown(visible, { key: "ArrowDown" });
  await act(async () => {});
  expect(document.activeElement?.getAttribute("title")).toBe("src/file-501.txt");
  expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
  expect(scroll.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
  expect(read).toHaveBeenCalledTimes(reads + 1);
  expect(read.mock.calls.at(-1)?.[2]).toBe("f501");
});

it.each([0, 20])("excludes overscan row %i from the comparison Tab entry point", async (index) => {
  const { read, compare, action } = await setupPathCopy(1000);
  const scroll = screen.getByRole("group", { name: "Files in comparison" });
  Object.defineProperty(scroll, "clientHeight", { value: 360 });
  scroll.scrollTop = 36 * index;
  fireEvent.scroll(scroll);
  const previous = screen.getByRole<HTMLButtonElement>("button", {
    name: new RegExp(`^src/file-${index}\\.txt`),
  });
  act(() => previous.focus());
  const filter = screen.getByRole("searchbox", { name: "Filter comparison files" });
  act(() => filter.focus());
  const reads = read.mock.calls.length;
  scroll.scrollTop = 36 * 10;
  fireEvent.scroll(scroll);
  expect(previous.isConnected).toBe(true);
  expect(previous.tabIndex).toBe(-1);
  expect(scroll.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
  expect(scroll.querySelector('button[tabindex="0"]')?.getAttribute("title")).toBe(
    "src/file-10.txt",
  );
  expect(document.activeElement).toBe(filter);
  expect(scroll.scrollTop).toBe(36 * 10);
  expect(read).toHaveBeenCalledTimes(reads);
  expect(compare).toHaveBeenCalledOnce();
  expect(action).not.toHaveBeenCalled();
});

it.each(["filter", "outside", "blur", "dialog", "hidden", "inactive", "comparison", "query"])(
  "does not recover comparison focus after leaving a row through %s",
  async (change) => {
    const { container, props, rerender, read, compare, comparison } = await setupPathCopy(1000);
    const scroll = container.querySelector<HTMLElement>(".compare-files")!;
    Object.defineProperty(scroll, "clientHeight", { value: 360 });
    fireEvent.scroll(scroll);
    const focused = screen.getByRole<HTMLButtonElement>("button", { name: /^src\/file-3\.txt/ });
    act(() => focused.focus());
    const reads = read.mock.calls.length;
    const filter = screen.getByRole("searchbox", { name: "Filter comparison files" });
    const next = deferred<Comparison>();
    const dialog = document.createElement("dialog");
    let target: HTMLElement = document.body;
    try {
      if (change === "filter" || change === "outside") {
        target =
          change === "filter" ? filter : screen.getByRole("region", { name: "Diff contents" });
        act(() => target.focus());
      } else if (change === "blur") act(() => focused.blur());
      else if (change === "dialog") {
        dialog.open = true;
        document.body.append(dialog);
      } else if (change === "hidden") container.hidden = true;
      else if (change === "inactive") rerender(<ComparisonView {...props} active={false} />);
      else if (change === "comparison") {
        compare.mockReturnValueOnce(next.promise);
        fireEvent.click(screen.getByRole("button", { name: "Compare" }));
      } else fireEvent.change(filter, { target: { value: "file-5" } });
      if (change !== "query") {
        scroll.scrollTop = 36 * 500;
        fireEvent.scroll(scroll);
      }
      expect(focused.isConnected).toBe(false);
      expect(document.activeElement === target).toBe(true);
      expect(scroll.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
      expect(read).toHaveBeenCalledTimes(reads);
      dialog.remove();
      container.hidden = false;
      if (change === "comparison") {
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await act(async () => next.resolve(comparison));
      } else if (change === "query") fireEvent.change(filter, { target: { value: "" } });
      rerender(<ComparisonView {...props} />);
      scroll.scrollTop = 0;
      fireEvent.scroll(scroll);
      expect(document.activeElement === target).toBe(true);
      expect(read).toHaveBeenCalledTimes(reads);
      if (["inactive", "comparison", "query"].includes(change)) {
        expect(scroll.querySelector('button[tabindex="0"]')?.getAttribute("title")).toBe(
          "src/file-0.txt",
        );
      }
    } finally {
      dialog.remove();
    }
  },
);

it("retries comparison path copies and ignores an older clipboard failure", async () => {
  const { writeText, read } = await setupPathCopy();
  const older = deferred<void>();
  writeText.mockRejectedValueOnce(new Error("Clipboard denied")).mockReturnValueOnce(older.promise);
  const button = screen.getByRole("button", { name: "Copy file paths (2)" });
  const reads = read.mock.calls.length;
  fireEvent.click(button);
  await screen.findByText("Clipboard denied");
  fireEvent.click(button);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(button);
  await screen.findByText("Paths copied: 2");
  await act(async () => older.reject(new Error("Outdated failure")));
  expect(screen.getByText("Paths copied: 2")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(read).toHaveBeenCalledTimes(reads);
});

it.each(["filter", "comparison", "inactive"])(
  "ignores stale path-copy feedback after changing the %s",
  async (change) => {
    const { props, rerender, comparison, compare, writeText } = await setupPathCopy();
    const copy = deferred<void>();
    const next = deferred<Comparison>();
    writeText.mockReturnValueOnce(copy.promise);
    fireEvent.click(screen.getByRole("button", { name: "Copy file paths (2)" }));
    if (change === "filter") {
      fireEvent.change(screen.getByRole("searchbox", { name: "Filter comparison files" }), {
        target: { value: "LEGACY/" },
      });
    } else if (change === "comparison") {
      compare.mockReturnValueOnce(next.promise);
      fireEvent.click(screen.getByRole("button", { name: "Compare" }));
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "Copy file paths (2)" }).disabled,
      ).toBe(true);
    } else {
      rerender(<ComparisonView {...props} active={false} />);
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "Copy file paths (2)" }).disabled,
      ).toBe(true);
    }
    await act(async () =>
      change === "filter" ? copy.resolve() : copy.reject(new Error("Obsolete clipboard error")),
    );
    expect(screen.queryByText(/Paths copied:/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    if (change === "comparison") {
      await act(async () => next.resolve({ ...comparison, target: "c".repeat(40) }));
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "Copy file paths (2)" }).disabled,
      ).toBe(false);
    }
  },
);

it("filters comparison paths and rename origins without replacing the reviewed file or expanded patch", async () => {
  const repo = snapshot();
  repo.status.upstream = "origin/main";
  const comparison: Comparison = {
    base: "a".repeat(40),
    target: "b".repeat(40),
    files: [
      { id: "one", path: "src/one.ts", originalPath: null, additions: 1, deletions: 1 },
      { id: "two", path: "src/two.ts", originalPath: "Legacy/old.ts", additions: 1, deletions: 1 },
      { id: "three", path: "docs/three.md", originalPath: null, additions: 1, deletions: 1 },
    ],
  };
  const compare = vi.spyOn(git, "compare").mockResolvedValue(comparison);
  const read = vi
    .spyOn(git, "compareFile")
    .mockImplementation(async (_path, _pair, id, options) => ({
      text: `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+${id} page ${options.page}\n`,
      truncated: true,
      hunkToken: null,
    }));
  const action = vi.spyOn(git, "action");
  const { container } = render(
    <ComparisonView repo={repo} revision={0} split={false} setSplit={vi.fn()} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  fireEvent.click(await screen.findByRole("button", { name: /^src\/two\.ts/ }));
  await screen.findByText("two page 0");
  fireEvent.change(screen.getByRole("combobox", { name: "Context" }), { target: { value: "10" } });
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
  const reviewed = await screen.findByText("two page 1");
  const diffScroll = container.querySelector<HTMLElement>(".review-scroll")!;
  diffScroll.scrollTop = 75;
  const fileScroll = container.querySelector<HTMLElement>(".compare-files")!;
  Object.defineProperty(fileScroll, "clientHeight", { value: 360 });
  fireEvent.scroll(fileScroll);
  const reads = read.mock.calls.length;
  const filter = screen.getByRole<HTMLInputElement>("searchbox", {
    name: "Filter comparison files",
  });
  filter.focus();
  for (const query of ["missing", "DOCS/", "LEGACY/", ""]) {
    fireEvent.change(filter, { target: { value: query } });
    expect(document.activeElement).toBe(filter);
    expect(screen.getByText("two page 1")).toBe(reviewed);
    expect(diffScroll.scrollTop).toBe(75);
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("10");
    expect(read).toHaveBeenCalledTimes(reads);
    const tabStops = [...container.querySelectorAll<HTMLButtonElement>(".compare-file")].filter(
      (button) => button.tabIndex === 0,
    );
    expect(tabStops.length).toBe(query === "missing" ? 0 : 1);
    if (query === "DOCS/") expect(tabStops[0].getAttribute("title")).toBe("docs/three.md");
    if (query === "") expect(tabStops[0].getAttribute("aria-pressed")).toBe("true");
    if (query === "missing") expect(screen.getByText("No matching files")).toBeTruthy();
    if (query === "LEGACY/") {
      expect(screen.getByText("Files: 1 of 3")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: /^src\/two\.ts/ }).getAttribute("aria-pressed"),
      ).toBe("true");
      expect(screen.queryByRole("button", { name: /^src\/one\.ts/ })).toBeNull();
    }
  }
  fireEvent.change(filter, { target: { value: "src/" } });
  const first = screen.getByRole("button", { name: /^src\/one\.ts/ });
  act(() => first.focus());
  // The final visible row is original index 1, not the final unfiltered file.
  fireEvent.keyDown(first, { key: "End" });
  expect(document.activeElement?.getAttribute("title")).toBe("Legacy/old.ts → src/two.ts");
  expect(read).toHaveBeenCalledTimes(reads);
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  await screen.findByText("one page 0");
  expect(read).toHaveBeenLastCalledWith(
    repo.path,
    comparison,
    "one",
    { page: 0, context: "10", ignoreWhitespace: false },
    expect.any(AbortSignal),
  );
  expect(compare).toHaveBeenCalledOnce();
  expect(action).not.toHaveBeenCalled();
});

it("distinguishes an empty comparison from an unmatched filter without claiming failed or pending reads are empty", async () => {
  const repo = snapshot();
  repo.status.upstream = "origin/main";
  const pending = deferred<Comparison>();
  vi.spyOn(git, "compare")
    .mockRejectedValueOnce({ key: "gitOutput", detail: "Comparison failed" })
    .mockReturnValueOnce(pending.promise);
  const read = vi.spyOn(git, "compareFile");
  render(<ComparisonView repo={repo} revision={0} split={false} setSplit={vi.fn()} />);
  const empty = "No changed files between these revisions.";
  expect(screen.queryByText(empty)).toBeNull();
  expect(screen.queryByRole("searchbox", { name: "Filter comparison files" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  await screen.findByText("Comparison failed");
  expect(screen.queryByText(empty)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  expect(screen.queryByText(empty)).toBeNull();
  await act(async () =>
    pending.resolve({ base: "a".repeat(40), target: "b".repeat(40), files: [] }),
  );
  expect(screen.getByText(empty)).toBeTruthy();
  expect(screen.getByText("Files: 0 of 0")).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter comparison files" }), {
    target: { value: "missing" },
  });
  expect(screen.getByText(empty)).toBeTruthy();
  expect(screen.queryByText("No matching files")).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it.each([0, 1])(
  "preserves expanded comparison content when reactivating file %s or navigating its boundary",
  async (index) => {
    const repo = snapshot();
    repo.status.upstream = "origin/main";
    const comparison: Comparison = {
      base: "a".repeat(40),
      target: "b".repeat(40),
      files: ["first", "last"].map((id) => ({
        id,
        path: `${id}.txt`,
        originalPath: null,
        additions: 1,
        deletions: 1,
      })),
    };
    const compare = vi.spyOn(git, "compare").mockResolvedValue(comparison);
    const read = vi
      .spyOn(git, "compareFile")
      .mockImplementation(async (_path, _pair, id, options) => ({
        text: `diff --git a/${id}.txt b/${id}.txt\n--- a/${id}.txt\n+++ b/${id}.txt\n@@ -1 +1 @@\n-before\n+${options.page ? "expanded" : "initial"} ${id}\n`,
        truncated: true,
        hunkToken: null,
      }));
    const action = vi.spyOn(git, "action");
    const { container } = render(
      <ComparisonView repo={repo} revision={0} split={false} setSplit={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    const id = comparison.files[index].id;
    const row = await screen.findByRole("button", { name: new RegExp(`^${id}\\.txt`) });
    fireEvent.click(row);
    fireEvent.change(screen.getByRole("combobox", { name: "Context" }), {
      target: { value: "10" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Ignore whitespace" }));
    await screen.findByText(`initial ${id}`);
    fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
    const expanded = await screen.findByText(`expanded ${id}`);
    const content = container.querySelector<HTMLElement>(".review-scroll")!;
    content.scrollTop = 125;
    const calls = read.mock.calls.length;

    fireEvent.click(row);
    for (const key of index === 0
      ? ["Home", "ArrowUp", "PageUp"]
      : ["End", "ArrowDown", "PageDown"])
      fireEvent.keyDown(row, { key });
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(calls);
    expect(screen.getByText(`expanded ${id}`)).toBe(expanded);
    expect(container.querySelector(".review-scroll")).toBe(content);
    expect(content.scrollTop).toBe(125);
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(row);

    fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
    await act(async () => {});
    expect(read).toHaveBeenLastCalledWith(
      repo.path,
      comparison,
      id,
      { page: 2, context: "10", ignoreWhitespace: true },
      expect.any(AbortSignal),
    );
    fireEvent.keyDown(row, { key: index === 0 ? "ArrowDown" : "ArrowUp" });
    await act(async () => {});
    const other = comparison.files[1 - index];
    expect(read).toHaveBeenLastCalledWith(
      repo.path,
      comparison,
      other.id,
      { page: 0, context: "10", ignoreWhitespace: true },
      expect.any(AbortSignal),
    );
    expect(
      screen
        .getByRole("button", { name: new RegExp(`^${other.id}\\.txt`) })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(compare).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(["tab", "cancelled comparison"] as const)(
  "keeps the reviewed comparison patch and scroll position through failed expansion and %s retries",
  async (transition) => {
    const repo = snapshot();
    repo.status.upstream = "origin/main";
    const comparison: Comparison = {
      base: "a".repeat(40),
      target: "b".repeat(40),
      files: [{ id: "file", path: "file.txt", originalPath: null, additions: 1, deletions: 1 }],
    };
    const compare = vi.spyOn(git, "compare").mockResolvedValue(comparison);
    const reviewed: Diff = {
      text: "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+reviewed\n",
      truncated: true,
      hunkToken: null,
    };
    const more = deferred<Diff>();
    const read = vi
      .spyOn(git, "compareFile")
      .mockResolvedValueOnce(reviewed)
      .mockReturnValueOnce(more.promise);
    const props = { repo, revision: 0, split: false, setSplit: vi.fn() };
    const { container, rerender } = render(<ComparisonView {...props} active />);
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    const line = await screen.findByText("reviewed");
    const scroll = container.querySelector<HTMLElement>(".review-scroll")!;
    scroll.scrollTop = 120;
    fireEvent.click(screen.getByRole("button", { name: "Load more diff" }));
    expect(screen.getByText("reviewed")).toBe(line);
    await act(async () => more.reject({ key: "operationInterrupted" }));
    expect(screen.getByText("reviewed")).toBe(line);
    expect(container.querySelector(".review-scroll")).toBe(scroll);
    expect(scroll.scrollTop).toBe(120);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Load more diff" }).disabled).toBe(
      true,
    );
    const retry = deferred<Diff>();
    read.mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText("reviewed")).toBe(line);
    expect(read).toHaveBeenLastCalledWith(
      repo.path,
      comparison,
      "file",
      { page: 1, ignoreWhitespace: false },
      expect.any(AbortSignal),
    );
    await act(async () => retry.reject({ key: "operationInterrupted" }));
    expect(screen.getByText("reviewed")).toBe(line);
    // Reactivation retries an error even if it retains an immutable text patch.
    const resumed = deferred<Diff>();
    read.mockReturnValueOnce(resumed.promise);
    if (transition === "tab") {
      rerender(<ComparisonView {...props} active={false} />);
      rerender(<ComparisonView {...props} active />);
    } else {
      const replacement = deferred<Comparison>();
      compare.mockReturnValueOnce(replacement.promise);
      fireEvent.click(screen.getByRole("button", { name: "Compare" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await act(async () => replacement.resolve({ ...comparison, files: [] }));
    }
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(4);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(scroll.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Loading diff…" }).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: "Loading diff…" }));
    expect(read).toHaveBeenCalledTimes(4);
    expect(screen.getByText("reviewed")).toBe(line);
    expect(scroll.scrollTop).toBe(120);
    await act(async () => resumed.resolve(reviewed));
    expect(screen.getByText("reviewed")).toBe(line);
    expect(scroll.scrollTop).toBe(120);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Load more diff" }).disabled).toBe(
      false,
    );
    expect(compare).toHaveBeenCalledTimes(transition === "tab" ? 1 : 2);
    read.mockRejectedValueOnce({ key: "operationInterrupted" });
    fireEvent.change(screen.getByRole("combobox", { name: "Context" }), {
      target: { value: "10" },
    });
    expect(screen.queryByText("reviewed")).toBeNull();
    await act(async () => {});
    expect(screen.queryByText("reviewed")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  },
);

it.each(["patch", "image"] as const)(
  "retries a failed comparison %s while retaining its selected file, options, and resolved commits",
  async (failure) => {
    const repo = snapshot();
    repo.status.upstream = "origin/main";
    const comparison: Comparison = {
      base: "a".repeat(40),
      target: "b".repeat(40),
      files: ["first", "second"].map((id) => ({
        id,
        path: `${id}.svg`,
        originalPath: null,
        additions: 1,
        deletions: 1,
      })),
    };
    const compare = vi.spyOn(git, "compare").mockResolvedValue(comparison);
    const patch: Diff = {
      text: "diff --git a/second.svg b/second.svg\n--- a/second.svg\n+++ b/second.svg\n@@ -1 +1 @@\n-old\n+new\n",
      hunkToken: null,
      truncated: false,
    };
    const read = vi.spyOn(git, "compareFile").mockResolvedValue(patch);
    const { container } = render(
      <ComparisonView repo={repo} revision={0} split={false} setSplit={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    const row = await screen.findByRole("button", { name: /^second\.svg/ });
    fireEvent.click(row);
    await act(async () => {});
    if (failure === "patch") read.mockRejectedValueOnce({ key: "operationInterrupted" });
    else
      read.mockResolvedValueOnce({
        ...patch,
        images: [
          {
            path: "second.svg",
            originalPath: null,
            before: null,
            after: { dataUrl: null, size: null, error: "imageUnavailable" },
          },
        ],
      });
    fireEvent.change(screen.getByRole("combobox", { name: "Context" }), {
      target: { value: "10" },
    });
    const retry = await screen.findByRole("button", { name: "Retry" });
    const list = container.querySelector<HTMLElement>(".compare-files")!;
    list.scrollTop = 120;
    const pending = deferred<Diff>();
    read.mockReturnValueOnce(pending.promise);
    fireEvent.click(retry);
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(list.scrollTop).toBe(120);
    expect(compare).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenLastCalledWith(
      repo.path,
      comparison,
      "second",
      { page: 0, ignoreWhitespace: false, context: "10" },
      expect.any(AbortSignal),
    );
    if (failure === "image") {
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Retry" }).disabled).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    } else expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(read).toHaveBeenCalledTimes(4);
    await act(async () => pending.resolve(patch));
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByText("new")).toBeTruthy();
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Context" }).value).toBe("10");
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(compare).toHaveBeenCalledTimes(1);
  },
);

it("cancels comparison calculations while retaining the last successful result and selection", async () => {
  const repo = snapshot();
  repo.status.upstream = "origin/main";
  const original: Comparison = {
    base: "a".repeat(40),
    target: "b".repeat(40),
    files: ["first", "second"].map((id) => ({
      id,
      path: `${id}.txt`,
      originalPath: null,
      additions: 1,
      deletions: 1,
    })),
  };
  const slow = deferred<Comparison>();
  const replaced = deferred<Comparison>();
  const hidden = deferred<Comparison>();
  const compare = vi
    .spyOn(git, "compare")
    .mockResolvedValueOnce(original)
    .mockReturnValueOnce(slow.promise)
    .mockReturnValueOnce(replaced.promise)
    .mockReturnValueOnce(hidden.promise);
  vi.spyOn(git, "compareFile").mockResolvedValue({
    text: "existing patch",
    truncated: false,
    hunkToken: null,
  });
  const props = { repo, revision: 0, split: false, setSplit: vi.fn() };
  const { rerender, unmount } = render(<ComparisonView {...props} active />);
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  fireEvent.click(await screen.findByRole("button", { name: /^second\.txt/ }));
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(compare.mock.calls[1][4]?.aborted).toBe(true);
  expect(screen.getByRole("button", { name: /^second\.txt/ }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  await act(async () => slow.resolve({ ...original, files: [] }));
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^second\.txt/ })).toBeTruthy();
  rerender(<ComparisonView {...props} active={false} />);
  expect(compare.mock.calls[2][4]?.aborted).toBe(true);
  await act(async () => replaced.reject({ key: "operationInterrupted" }));
  expect(screen.queryByRole("alert")).toBeNull();
  rerender(<ComparisonView {...props} active />);
  expect(screen.getByRole("button", { name: /^second\.txt/ }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  unmount();
  expect(compare.mock.calls[3][4]?.aborted).toBe(true);
  await act(async () => hidden.resolve(original));
});

it("cancels obsolete comparison patches on file changes and inactive tabs", async () => {
  const repo = snapshot();
  repo.status.upstream = "origin/main";
  const comparison = {
    base: "a".repeat(40),
    target: "b".repeat(40),
    files: ["first", "second"].map((id) => ({
      id,
      path: `${id}.txt`,
      originalPath: null,
      additions: 1,
      deletions: 1,
    })),
  };
  vi.spyOn(git, "compare").mockResolvedValue(comparison);
  const first = deferred<Diff>();
  const second = deferred<Diff>();
  const read = vi
    .spyOn(git, "compareFile")
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockResolvedValue({ text: "resumed", truncated: false, hunkToken: null });
  const props = { repo, revision: 0, split: false, setSplit: vi.fn() };
  const { rerender, unmount } = render(<ComparisonView {...props} active />);
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  const firstSignal = read.mock.calls[0][4]!;
  fireEvent.click(screen.getByTitle("second.txt"));
  expect(firstSignal.aborted).toBe(true);
  const secondSignal = read.mock.calls[1][4]!;
  await act(async () => first.resolve({ text: "stale result", truncated: false, hunkToken: null }));
  expect(screen.queryByText("stale result")).toBeNull();
  rerender(<ComparisonView {...props} active={false} />);
  expect(secondSignal.aborted).toBe(true);
  await act(async () => second.reject({ key: "operationInterrupted" }));
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  rerender(<ComparisonView {...props} active />);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  expect(read).toHaveBeenLastCalledWith(
    repo.path,
    comparison,
    "second",
    { page: 0, ignoreWhitespace: false },
    expect.any(AbortSignal),
  );
  unmount();
  expect(read.mock.calls[2][4]?.aborted).toBe(true);
});

it.each([false, true])(
  "reuses completed comparison patches and refreshes images only once (images: %s)",
  async (images) => {
    const repo = snapshot();
    repo.status.upstream = "origin/main";
    vi.spyOn(git, "compare").mockResolvedValue({
      base: "a".repeat(40),
      target: "b".repeat(40),
      files: [{ id: "file", path: "file.png", originalPath: null, additions: 1, deletions: 1 }],
    });
    const diff: Diff = {
      text: "patch",
      hunkToken: null,
      truncated: false,
      images: images
        ? [
            {
              path: "file.png",
              originalPath: null,
              before: null,
              after: { dataUrl: null, size: null, error: "imageDecodeFailed" },
            },
          ]
        : [],
    };
    const read = vi.spyOn(git, "compareFile").mockResolvedValue(diff);
    const props = { repo, revision: 5, split: false, setSplit: vi.fn() };
    const { rerender } = render(<ComparisonView {...props} active />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Compare" })));
    expect(read).toHaveBeenCalledTimes(1);
    rerender(<ComparisonView {...props} active={false} />);
    rerender(<ComparisonView {...props} active />);
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(1);
    rerender(<ComparisonView {...props} revision={6} active />);
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(images ? 2 : 1);
    if (images) fireEvent.click(screen.getByRole("button", { name: "Text diff" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Context" }), {
      target: { value: "all" },
    });
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(images ? 3 : 2);
    expect(read).toHaveBeenLastCalledWith(
      repo.path,
      expect.anything(),
      "file",
      { page: 0, ignoreWhitespace: false, context: "all" },
      expect.any(AbortSignal),
    );
  },
);

it("keeps keyboard focus and the selected diff aligned beyond the rendered comparison rows", async () => {
  const repo = snapshot();
  repo.status.upstream = "origin/main";
  const comparison: Comparison = {
    base: "a".repeat(40),
    target: "b".repeat(40),
    files: Array.from({ length: 10000 }, (_, index) => ({
      id: `f${index}`,
      path: `file-${index}.txt`,
      originalPath: null,
      additions: 1,
      deletions: 1,
    })),
  };
  vi.spyOn(git, "compare").mockResolvedValue(comparison);
  const read = vi
    .spyOn(git, "compareFile")
    .mockResolvedValue({ text: "patch", truncated: false, hunkToken: null });
  const { container } = render(
    <ComparisonView repo={repo} revision={0} split={false} setSplit={vi.fn()} />,
  );
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Compare" })));
  const scroll = container.querySelector<HTMLElement>(".compare-files")!;
  Object.defineProperty(scroll, "clientHeight", { value: 360 });
  fireEvent.scroll(scroll);
  const first = screen.getByRole("button", { name: /^file-0\.txt/ });
  act(() => first.focus());
  for (let index = 0; index < 40; index++)
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement?.getAttribute("title")).toBe("file-40.txt");
  expect(scroll.querySelector('button[tabindex="0"]') === document.activeElement).toBe(true);
  expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
  expect(scroll.scrollTop).toBeGreaterThan(0);
  expect(scroll.querySelectorAll("button").length).toBeLessThan(50);
  fireEvent.keyDown(document.activeElement!, { key: "PageDown" });
  expect(document.activeElement?.getAttribute("title")).toBe("file-50.txt");
  fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
  expect(document.activeElement?.getAttribute("title")).toBe("file-40.txt");
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(document.activeElement?.getAttribute("title")).toBe("file-9999.txt");
  expect(scroll.querySelector('button[tabindex="0"]') === document.activeElement).toBe(true);
  await act(async () => {});
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("button", { name: /^file-9998\.txt/ }));
  expect(document.activeElement?.getAttribute("title")).toBe("file-9998.txt");
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement?.getAttribute("title")).toBe("file-0.txt");
  for (const modifiers of [
    { ctrlKey: true },
    { altKey: true },
    { metaKey: true },
    { shiftKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ]) {
    expect(fireEvent.keyDown(document.activeElement!, { key: "End", ...modifiers })).toBe(true);
    expect(document.activeElement?.getAttribute("title")).toBe("file-0.txt");
  }
  const consumed = createEvent.keyDown(document.activeElement!, { key: "End" });
  consumed.preventDefault();
  fireEvent(document.activeElement!, consumed);
  expect(document.activeElement?.getAttribute("title")).toBe("file-0.txt");
  await act(async () => {});
  expect(read).toHaveBeenLastCalledWith(
    repo.path,
    comparison,
    "f0",
    { page: 0, ignoreWhitespace: false },
    expect.any(AbortSignal),
  );
  expect(scroll.querySelectorAll("button").length).toBeLessThan(50);
  const reads = read.mock.calls.length;
  scroll.scrollTop = 200000;
  fireEvent.scroll(scroll);
  const filter = screen.getByRole("searchbox", { name: "Filter comparison files" });
  filter.focus();
  fireEvent.change(filter, { target: { value: "file-99" } });
  expect(document.activeElement).toBe(filter);
  expect(scroll.scrollTop).toBe(0);
  expect(screen.getByText("Files: 111 of 10,000")).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(reads);
  expect(scroll.querySelectorAll("button").length).toBeLessThan(50);
  const filteredFirst = screen.getByRole("button", { name: /^file-99\.txt/ });
  act(() => filteredFirst.focus());
  fireEvent.keyDown(filteredFirst, { key: "End" });
  expect(document.activeElement?.getAttribute("title")).toBe("file-9999.txt");
  await act(async () => {});
  expect(read).toHaveBeenLastCalledWith(
    repo.path,
    comparison,
    "f9999",
    { page: 0, ignoreWhitespace: false },
    expect.any(AbortSignal),
  );
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement?.getAttribute("title")).toBe("file-99.txt");
  expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
  expect(scroll.querySelector('button[tabindex="0"]') === document.activeElement).toBe(true);
  await act(async () => {});
  expect(read).toHaveBeenLastCalledWith(
    repo.path,
    comparison,
    "f99",
    { page: 0, ignoreWhitespace: false },
    expect.any(AbortSignal),
  );
});
