import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef, useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import HistoryGraph from "./HistoryGraph";
import { fileChange, snapshot } from "./test/fixtures";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

function setup(query = "") {
  const repo = snapshot();
  repo.commits = Array.from({ length: 2000 }, (_, index) => ({
    id: index.toString(16).padStart(40, "0"),
    shortId: index.toString(16).padStart(7, "0"),
    subject: `Commit ${index}`,
    description: "",
    parents: index < 1999 ? [(index + 1).toString(16).padStart(40, "0")] : [],
    author: "Test",
    email: "test@example.invalid",
    date: "2026-11-15T12:00:00Z",
  }));
  repo.status.head = repo.commits[0].id;
  repo.status.files = [fileChange("working"), fileChange("staged", "M", ".")];
  const onSelect = vi.fn();
  const onCommitCommand = vi.fn();
  function Harness({
    active = true,
    currentRepo = repo,
  }: {
    active?: boolean;
    currentRepo?: typeof repo;
  }) {
    const [selectedId, setSelectedId] = useState("unstaged");
    return (
      <>
        <input aria-label="Other control" />
        <div hidden={!active}>
          <HistoryGraph
            active={active}
            id="graph"
            repo={currentRepo}
            filtered={false}
            query={query}
            searchInput={createRef<HTMLInputElement>()}
            selectedId={selectedId}
            scrollRequest={0}
            busy={false}
            loadingHistory={false}
            diffId="diff"
            diffVisible={false}
            onToggleDiff={vi.fn()}
            onQuery={vi.fn()}
            onSelect={(selection) => {
              onSelect(selection);
              setSelectedId(selection.id);
            }}
            onJump={vi.fn()}
            onLoadMore={vi.fn()}
            onRefresh={vi.fn()}
            onCommitCommand={onCommitCommand}
            onBranchCommand={vi.fn()}
            onDeleteTag={vi.fn()}
            onDropStash={vi.fn()}
          />
        </div>
      </>
    );
  }
  const { container, rerender } = render(<Harness />);
  const scroll = container.querySelector<HTMLElement>(".graph-scroll")!;
  Object.defineProperty(scroll, "clientHeight", { value: 448 });
  scroll.scrollTop = 0;
  fireEvent.scroll(scroll);
  const renderGraph = (active = true, currentRepo = repo) =>
    rerender(<Harness active={active} currentRepo={currentRepo} />);
  return { scroll, onSelect, repo, onCommitCommand, renderGraph };
}

it.each(["context", "toolbar"])(
  "closes the graph %s menu when the repository becomes inactive and does not restore it on return",
  (source) => {
    const { renderGraph, onCommitCommand } = setup();
    const row = screen.getByRole("button", { name: /^Commit 2,/ });
    if (source === "context") fireEvent.contextMenu(row);
    else {
      fireEvent.click(row);
      fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
    }
    expect(screen.getByRole("menuitem", { name: "Copy commit SHA" })).toBeTruthy();
    renderGraph(false);
    renderGraph();
    expect(screen.queryByRole("menuitem", { name: "Copy commit SHA" })).toBeNull();
    expect(onCommitCommand).not.toHaveBeenCalled();
  },
);

it("releases the graph menu's global Escape listener while its repository is inactive", () => {
  const { renderGraph, onCommitCommand } = setup();
  fireEvent.contextMenu(screen.getByRole("button", { name: /^Commit 2,/ }));
  renderGraph(false);
  const input = screen.getByRole("textbox", { name: "Other control" });
  act(() => input.focus());
  const key = vi.fn();
  window.addEventListener("keydown", key);
  try {
    fireEvent.keyDown(input, { key: "Escape" });
    expect(key).toHaveBeenCalledTimes(1);
    expect(document.activeElement === input).toBe(true);
    expect(onCommitCommand).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", key);
  }
});

it("dismisses a graph menu when keyboard focus moves to an outside control", () => {
  const { onCommitCommand } = setup();
  fireEvent.contextMenu(screen.getByRole("button", { name: /^Commit 2,/ }));
  const input = screen.getByRole("textbox", { name: "Other control" });
  act(() => input.focus());
  expect(screen.queryByRole("menuitem", { name: "Copy commit SHA" })).toBeNull();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(document.activeElement === input).toBe(true);
  expect(onCommitCommand).not.toHaveBeenCalled();
});

it.each(["repository", "missing commit"])(
  "drops a graph menu after a changed %s instead of reviving its old target",
  (change) => {
    const { repo, renderGraph, onCommitCommand } = setup();
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Commit 2,/ }));
    renderGraph(
      true,
      change === "repository" ? { ...repo, path: "/other" } : { ...repo, commits: [] },
    );
    renderGraph();
    expect(screen.queryByRole("menuitem", { name: "Copy commit SHA" })).toBeNull();
    expect(onCommitCommand).not.toHaveBeenCalled();
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Commit 3,/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit SHA" }));
    expect(onCommitCommand).toHaveBeenCalledExactlyOnceWith("copySha", repo.commits[3]);
  },
);

it("keeps the open menu and its focused command during an unchanged history refresh", () => {
  const { repo, renderGraph, onCommitCommand } = setup();
  fireEvent.contextMenu(screen.getByRole("button", { name: /^Commit 2,/ }));
  const copy = screen.getByRole("menuitem", { name: "Copy commit SHA" });
  act(() => copy.focus());
  renderGraph(true, { ...repo, commits: repo.commits.map((commit) => ({ ...commit })) });
  expect(document.activeElement === copy).toBe(true);
  fireEvent.click(copy);
  expect(onCommitCommand).toHaveBeenCalledExactlyOnceWith("copySha", repo.commits[2]);
});

it.each([
  ["context", false],
  ["context", true],
  ["toolbar", false],
  ["toolbar", true],
] as const)(
  "recovers focus when a refresh removes the %s menu's commit (empty: %s)",
  (source, empty) => {
    const { scroll, repo, renderGraph, onSelect, onCommitCommand } = setup();
    const row = screen.getByRole("button", { name: /^Commit 2,/ });
    if (source === "context") fireEvent.contextMenu(row);
    else {
      fireEvent.click(row);
      fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
    }
    const command = screen.getByRole("menuitem", { name: "Copy commit SHA" });
    act(() => command.focus());
    onSelect.mockClear();
    renderGraph(true, {
      ...repo,
      commits: empty ? [] : repo.commits.filter((commit) => commit.id !== repo.commits[2].id),
      status: { ...repo.status, files: empty ? [] : repo.status.files },
    });
    const target = empty
      ? screen.getByRole("textbox", { name: "Find a commit" })
      : screen.getByRole("button", { name: /^Current changes,/ });
    expect(command.isConnected).toBe(false);
    expect(document.activeElement === target).toBe(true);
    expect(scroll.scrollTop).toBe(0);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onCommitCommand).not.toHaveBeenCalled();
    renderGraph();
    expect(screen.queryByRole("menuitem", { name: "Copy commit SHA" })).toBeNull();
    expect(document.activeElement === target).toBe(true);
  },
);

it.each(["outside", "blur", "dialog", "hidden", "inert", "aria-hidden", "inactive", "repository"])(
  "does not recover a removed menu's focus after %s",
  (change) => {
    const { scroll, repo, renderGraph, onSelect, onCommitCommand } = setup();
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Commit 2,/ }));
    const command = screen.getByRole<HTMLButtonElement>("menuitem", { name: "Copy commit SHA" });
    act(() => command.focus());
    onSelect.mockClear();
    const dialog = document.createElement("dialog");
    let target: HTMLElement = document.body;
    try {
      if (change === "outside") {
        target = screen.getByRole("textbox", { name: "Other control" });
        act(() => target.focus());
      } else if (change === "blur") act(() => command.blur());
      else if (change === "dialog") {
        dialog.open = true;
        document.body.append(dialog);
      } else if (["hidden", "inert", "aria-hidden"].includes(change)) {
        scroll.closest("section")!.setAttribute(change, change === "aria-hidden" ? "true" : "");
      }
      renderGraph(change !== "inactive", {
        ...repo,
        path: change === "repository" ? "/other" : repo.path,
        commits: [],
      });
      expect(command.isConnected).toBe(false);
      expect(document.activeElement === target).toBe(true);
      dialog.remove();
      for (const name of ["hidden", "inert", "aria-hidden"])
        scroll.closest("section")!.removeAttribute(name);
      renderGraph();
      expect(document.activeElement === target).toBe(true);
      expect(onSelect).not.toHaveBeenCalled();
      expect(onCommitCommand).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
    }
  },
);

it.each([
  ["visible", "Escape"],
  ["visible", "Copy"],
  ["overscan", "Escape"],
  ["overscan", "Copy"],
  ["unmounted", "Escape"],
  ["unmounted", "Copy"],
] as const)("returns focus after %s row's menu closes through %s", (location, close) => {
  const { scroll, onSelect, repo, onCommitCommand } = setup();
  const row = screen.getByRole<HTMLButtonElement>("button", { name: /^Commit 2,/ });
  fireEvent.contextMenu(row);
  onSelect.mockClear();
  const top = location === "visible" ? 0 : 42 * (location === "overscan" ? 10 : 500);
  scroll.scrollTop = top;
  fireEvent.scroll(scroll);
  const target =
    location === "visible"
      ? row
      : screen.getByRole<HTMLButtonElement>("button", {
          name: location === "overscan" ? /^Commit 8,/ : /^Commit 498,/,
        });
  const focus = vi.spyOn(target, "focus");
  expect(row.isConnected).toBe(location !== "unmounted");
  if (close === "Escape") fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  else fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit SHA" }));
  expect(screen.queryByRole("menuitem", { name: "Copy commit SHA" })).toBeNull();
  expect(document.activeElement === target).toBe(true);
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(scroll.scrollTop).toBe(top);
  expect(onSelect).not.toHaveBeenCalled();
  if (close === "Escape") expect(onCommitCommand).not.toHaveBeenCalled();
  else expect(onCommitCommand).toHaveBeenCalledExactlyOnceWith("copySha", repo.commits[2]);
  expect(target.tabIndex).toBe(0);
});

it.each(["Escape", "Copy"])(
  "returns to the graph toolbar after closing its menu with %s",
  (close) => {
    const { scroll, onSelect, repo, onCommitCommand } = setup();
    fireEvent.click(screen.getByRole("button", { name: /^Commit 2,/ }));
    const trigger = screen.getByRole("button", { name: "Commit actions" });
    fireEvent.click(trigger);
    onSelect.mockClear();
    scroll.scrollTop = 42 * 500;
    fireEvent.scroll(scroll);
    if (close === "Escape") fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    else fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit SHA" }));
    expect(document.activeElement === trigger).toBe(true);
    expect(scroll.scrollTop).toBe(42 * 500);
    expect(onSelect).not.toHaveBeenCalled();
    if (close === "Escape") expect(onCommitCommand).not.toHaveBeenCalled();
    else expect(onCommitCommand).toHaveBeenCalledExactlyOnceWith("copySha", repo.commits[2]);
  },
);

it("does not open a menu for an inactive graph even if its mounted row receives an event", () => {
  const { renderGraph, onCommitCommand } = setup();
  const row = screen.getByRole("button", { name: /^Commit 2,/ });
  renderGraph(false);
  fireEvent.contextMenu(row);
  renderGraph();
  expect(screen.queryByRole("menuitem", { name: "Copy commit SHA" })).toBeNull();
  expect(onCommitCommand).not.toHaveBeenCalled();
});

it("keeps graph selection and focus together across virtual pages and working-state rows", () => {
  const { scroll, onSelect, repo } = setup();
  const first = screen.getByRole("button", { name: /^Current changes,/ });
  act(() => first.focus());
  fireEvent.keyDown(first, { key: "PageDown" });
  expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Commit 8,/);
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "commit", id: repo.commits[8].id });
  fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
  expect(document.activeElement).toBe(first);
  for (let index = 0; index < 40; index++)
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Commit 38,/);
  expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
  expect(scroll.scrollTop).toBeGreaterThan(0);
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Commit 1999,/);
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "commit", id: repo.commits[1999].id });
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  const previous = screen.getByRole("button", { name: /^Commit 1998,/ });
  fireEvent.click(previous);
  expect(document.activeElement).toBe(previous);
  fireEvent.keyDown(previous, { key: "Home" });
  expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Current changes,/);
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "changes", id: "unstaged" });
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "changes", id: "staged" });
  expect(scroll.querySelectorAll(".graph-row").length).toBeLessThan(50);
});

it("recovers scroll-lost graph focus at one visible Tab stop without selecting another commit", () => {
  const { scroll, onSelect, repo } = setup();
  const first = screen.getByRole<HTMLButtonElement>("button", { name: /^Commit 2,/ });
  fireEvent.click(first);
  onSelect.mockClear();
  const initialStops = [...scroll.querySelectorAll<HTMLButtonElement>(".graph-row")].filter(
    (row) => row.tabIndex === 0,
  ).length;
  scroll.scrollTop = 42 * 500;
  fireEvent.scroll(scroll);
  const visible = screen.getByRole<HTMLButtonElement>("button", { name: /^Commit 498,/ });
  expect(first.isConnected).toBe(false);
  expect(document.activeElement === visible).toBe(true);
  expect(initialStops).toBe(1);
  expect(visible.tabIndex).toBe(0);
  expect(visible.getAttribute("aria-pressed")).toBe("false");
  expect(scroll.querySelectorAll('.graph-row[tabindex="0"]')).toHaveLength(1);
  expect(scroll.querySelector(".graph-row")?.getAttribute("data-history-index")).toBe("488");
  expect(scroll.scrollTop).toBe(42 * 500);
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.keyDown(visible, { key: "ArrowDown" });
  expect(onSelect).toHaveBeenCalledExactlyOnceWith({ kind: "commit", id: repo.commits[499].id });
  expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Commit 499,/);
  expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
  expect(scroll.querySelectorAll('.graph-row[tabindex="0"]')).toHaveLength(1);
});

it("keeps the graph Tab stop inside the viewport when the selected row is only overscan", () => {
  const { scroll, onSelect } = setup();
  fireEvent.click(screen.getByRole("button", { name: /^Commit 2,/ }));
  onSelect.mockClear();
  scroll.scrollTop = 42 * 500;
  fireEvent.scroll(scroll);
  scroll.scrollTop = 42 * 10;
  fireEvent.scroll(scroll);
  const selected = screen.getByRole<HTMLButtonElement>("button", { name: /^Commit 2,/ });
  const visible = screen.getByRole<HTMLButtonElement>("button", { name: /^Commit 8,/ });
  expect(selected.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement === visible).toBe(true);
  expect(selected.tabIndex).toBe(-1);
  expect(visible.tabIndex).toBe(0);
  expect(scroll.scrollTop).toBe(42 * 10);
  expect(onSelect).not.toHaveBeenCalled();
});

it.each(["outside", "blur", "dialog", "hidden", "inert", "aria-hidden", "inactive", "repository"])(
  "does not restore graph focus after leaving through %s",
  (change) => {
    const { scroll, onSelect, repo, renderGraph } = setup();
    const focused = screen.getByRole<HTMLButtonElement>("button", { name: /^Commit 2,/ });
    act(() => focused.focus());
    const dialog = document.createElement("dialog");
    let target: HTMLElement = document.body;
    try {
      if (change === "outside") {
        target = screen.getByRole("textbox", { name: "Other control" });
        act(() => target.focus());
      } else if (change === "blur") act(() => focused.blur());
      else if (change === "dialog") {
        dialog.open = true;
        document.body.append(dialog);
      } else if (["hidden", "inert", "aria-hidden"].includes(change)) {
        scroll.setAttribute(change, change === "aria-hidden" ? "true" : "");
      } else if (change === "inactive") renderGraph(false);
      else renderGraph(true, { ...repo, path: "/other" });
      scroll.scrollTop = 42 * 500;
      fireEvent.scroll(scroll);
      expect(focused.isConnected).toBe(false);
      expect(document.activeElement === target).toBe(true);
      expect(onSelect).not.toHaveBeenCalled();
      dialog.remove();
      for (const name of ["hidden", "inert", "aria-hidden"]) scroll.removeAttribute(name);
      renderGraph();
      scroll.scrollTop = 0;
      fireEvent.scroll(scroll);
      expect(document.activeElement === target).toBe(true);
      expect(onSelect).not.toHaveBeenCalled();
      expect(scroll.querySelectorAll('.graph-row[tabindex="0"]')).toHaveLength(1);
    } finally {
      dialog.remove();
    }
  },
);

it.each([false, true])("recovers a removed graph row after a refresh (empty: %s)", (empty) => {
  const { scroll, onSelect, repo, renderGraph } = setup();
  const row = screen.getByRole<HTMLButtonElement>("button", { name: /^Commit 2,/ });
  act(() => row.focus());
  renderGraph(true, {
    ...repo,
    commits: empty ? [] : repo.commits.filter((commit) => commit.id !== repo.commits[2].id),
    status: { ...repo.status, files: empty ? [] : repo.status.files },
  });
  const target = empty
    ? screen.getByRole("textbox", { name: "Find a commit" })
    : screen.getByRole("button", { name: /^Current changes,/ });
  expect(row.isConnected).toBe(false);
  expect(document.activeElement === target).toBe(true);
  expect(scroll.scrollTop).toBe(0);
  expect(onSelect).not.toHaveBeenCalled();
  expect(scroll.querySelectorAll('.graph-row[tabindex="0"]')).toHaveLength(empty ? 0 : 1);
});

it("leaves modified and composing graph keys alone, and navigates from the focused row", () => {
  const { onSelect, repo } = setup();
  const row = screen.getByRole("button", { name: /^Commit 2,/ });
  act(() => row.focus());
  for (const modifiers of [
    { ctrlKey: true },
    { altKey: true },
    { metaKey: true },
    { shiftKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ]) {
    expect(fireEvent.keyDown(row, { key: "ArrowDown", ...modifiers })).toBe(true);
  }
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.keyDown(row, { key: "ArrowDown" });
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "commit", id: repo.commits[3].id });
  expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Commit 3,/);
  fireEvent.keyDown(document.activeElement!, { key: "F10", shiftKey: true });
  expect(screen.getByRole("menuitem", { name: "Copy commit SHA" })).toBeTruthy();
});

it("keeps graph search position for modified or consumed Enter and retains ordinary navigation", () => {
  const { onSelect, repo, scroll } = setup("Commit");
  const search = screen.getByRole<HTMLInputElement>("textbox", { name: "Find a commit" });
  act(() => search.focus());
  scroll.scrollTop = 84;
  fireEvent.scroll(scroll);
  for (const options of [
    { ctrlKey: true },
    { metaKey: true },
    { altKey: true },
    { consumed: true },
  ]) {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      ...options,
    });
    const consumed = "consumed" in options;
    if (consumed) event.preventDefault();
    fireEvent(search, event);
    expect(onSelect).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(consumed);
    expect(scroll.scrollTop).toBe(84);
    expect(search.value).toBe("Commit");
    expect(document.activeElement === search).toBe(true);
  }
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "commit", id: repo.commits[0].id });
  fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "commit", id: repo.commits[1999].id });
});

it("does not navigate or open graph menus for an already-consumed key", () => {
  const { onSelect, repo } = setup();
  const row = screen.getByRole("button", { name: /^Commit 2,/ });
  act(() => row.focus());
  for (const key of [
    "ArrowDown",
    "ArrowUp",
    "Home",
    "End",
    "PageDown",
    "PageUp",
    "ContextMenu",
    "F10",
  ]) {
    const event = new KeyboardEvent("keydown", {
      key,
      shiftKey: key === "F10",
      bubbles: true,
      cancelable: true,
    });
    event.preventDefault();
    fireEvent(row, event);
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.activeElement === row).toBe(true);
    expect(screen.queryByRole("menuitem", { name: "Copy commit SHA" })).toBeNull();
  }
  fireEvent.keyDown(row, { key: "ArrowDown" });
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "commit", id: repo.commits[3].id });
});

it("sizes graph page jumps using the rendered rows and sticky header when text is enlarged", () => {
  const { scroll, onSelect, repo } = setup();
  const bounds = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const rect = bounds.call(this);
    if (this.matches("[data-virtual-row]")) return { ...rect, height: 84 };
    if (this.matches("[data-virtual-sticky]")) return { ...rect, height: 56 };
    return rect;
  });
  fireEvent.scroll(scroll);
  const first = screen.getByRole("button", { name: /^Current changes,/ });
  act(() => first.focus());
  fireEvent.keyDown(first, { key: "PageDown" });
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "commit", id: repo.commits[2].id });
  expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Commit 2,/);
  fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
  expect(document.activeElement).toBe(first);
});

it("exposes commit actions as a named keyboard menu and skips disabled commands", () => {
  setup();
  fireEvent.click(screen.getByRole("button", { name: /^Commit 2,/ }));
  const trigger = screen.getByRole("button", { name: "Commit actions" });
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "Commit actions" });
  const enabled = [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  expect(document.activeElement).toBe(enabled[0]);
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(document.activeElement).toBe(enabled.at(-1));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement).toBe(enabled[0]);
});
