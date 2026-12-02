import { useRef, useState, type ComponentProps } from "react";
import { act, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";
import { deferred, fileChange } from "../test/fixtures";
import { mac, type Action, type FileChange } from "../lib/git";
import { filterChanges } from "../lib/file-list";
import FileSection from "./FileSection";
import { selectFile } from "./selection";
import type { WorkspaceSelection } from "./types";

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
function setup(
  files: FileChange[],
  tree = false,
  query = "",
  kind: "staged" | "unstaged" = "unstaged",
  expanded = true,
) {
  const action = vi.fn().mockResolvedValue(undefined);
  function Harness() {
    const [collapsed, onCollapse] = useState<ReadonlySet<string>>(() => new Set());
    const [selection, onSelect] = useState<WorkspaceSelection | null>(null);
    const inFlight = useRef(false);
    return (
      <FileSection
        id="files"
        kind={kind}
        files={files}
        tree={tree}
        collapsed={collapsed}
        onCollapse={onCollapse}
        expanded={expanded}
        onToggle={() => {}}
        query={query}
        selection={selection}
        onSelect={onSelect}
        busy={false}
        inFlight={inFlight}
        action={action}
      />
    );
  }
  return { ...render(<Harness />), action };
}

const fileActionModes = ["single", "selected", "filtered", "all"] as const;
function actionSetup(kind: "staged" | "unstaged", mode: (typeof fileActionModes)[number]) {
  const inIndex = kind === "staged";
  const action = vi.fn<(action: Action) => Promise<void>>().mockResolvedValue(undefined);
  const props: ComponentProps<typeof FileSection> = {
    id: "files",
    kind,
    files: [
      { ...fileChange("a", "M", "M"), path: "src/a.txt" },
      { ...fileChange("b", "M", "M"), path: "src/b.txt" },
      fileChange("c", "M", "M"),
    ],
    expanded: true,
    onToggle: vi.fn(),
    query: mode === "filtered" ? "src/" : "",
    collapsed: new Set(),
    onCollapse: vi.fn(),
    selection: mode === "selected" ? selectFile("a", inIndex, new Set(["a", "b"])) : null,
    onSelect: vi.fn(),
    busy: false,
    inFlight: { current: false },
    action,
  };
  const verb = inIndex ? "Unstage" : "Stage";
  const label = `${verb} ${mode === "single" ? "a.txt" : mode === "selected" ? "2 selected" : mode === "filtered" ? "filtered (2)" : "all"}`;
  const affected = mode === "all" ? ["a", "b", "c"] : mode === "single" ? ["a"] : ["a", "b"];
  const expected: Action =
    mode === "all"
      ? { kind: inIndex ? "unstageAll" : "stageAll" }
      : mode === "single"
        ? { kind: inIndex ? "unstage" : "stage", id: "a" }
        : { kind: inIndex ? "unstageFiles" : "stageFiles", ids: affected };
  const view = render(<FileSection {...props} />);
  const toggle = view.container.querySelector<HTMLButtonElement>(".group-toggle")!;
  const button = screen.getByRole("button", { name: label });
  return { ...view, props, action, expected, affected, toggle, button };
}

it.each(
  (["unstaged", "staged"] as const).flatMap((kind) =>
    fileActionModes.map((mode) => ({ kind, mode })),
  ),
)(
  "keeps keyboard navigation in the $kind group after applying $mode files",
  async ({ kind, mode }) => {
    const { props, action, expected, affected, toggle, button, rerender } = actionSetup(kind, mode);
    const pending = deferred<void>();
    action.mockReturnValueOnce(pending.promise);
    button.focus();
    fireEvent.click(button);
    expect(action).toHaveBeenCalledExactlyOnceWith(expected);
    expect(document.activeElement === toggle).toBe(true);
    props.inFlight.current = true;
    rerender(<FileSection {...props} busy />);
    expect(document.activeElement === toggle).toBe(true);
    await act(async () => pending.resolve(undefined));
    props.inFlight.current = false;
    const files = props.files.filter((file) => !affected.includes(file.id));
    rerender(<FileSection {...props} files={files} />);
    expect(document.activeElement === toggle).toBe(true);
    fireEvent.keyDown(toggle, { key: "ArrowDown" });
    const first = files.find((file) => file.path.includes(props.query));
    if (first) {
      expect(document.activeElement?.getAttribute("title")).toBe(first.path);
      expect(props.onSelect).toHaveBeenCalledExactlyOnceWith(
        selectFile(first.id, kind === "staged"),
      );
    } else {
      expect(document.activeElement === toggle).toBe(true);
      expect(props.onSelect).not.toHaveBeenCalled();
    }
    expect(action).toHaveBeenCalledTimes(1);
  },
);

it.each(fileActionModes)(
  "does not move focus or dispatch %s files while an operation has entered before busy renders",
  (mode) => {
    const { props, action, button } = actionSetup("unstaged", mode);
    button.focus();
    props.inFlight.current = true;
    fireEvent.click(button);
    expect(action).not.toHaveBeenCalled();
    expect(document.activeElement === button).toBe(true);
  },
);

it.each(["success", "failure"] as const)(
  "does not take focus back after the user moves to another file before staging %s",
  async (outcome) => {
    const { props, action, button, rerender } = actionSetup("unstaged", "single");
    const pending = deferred<void>();
    // Workspace actions report failures themselves and settle without throwing.
    action.mockReturnValueOnce(pending.promise.catch(() => {}));
    button.focus();
    fireEvent.click(button);
    rerender(<FileSection {...props} busy />);
    const other = screen.getByTitle("src/b.txt");
    fireEvent.click(other);
    expect(document.activeElement === other).toBe(true);
    await act(async () =>
      outcome === "success"
        ? pending.resolve(undefined)
        : pending.reject(new Error("staging failed")),
    );
    const files = outcome === "success" ? props.files.slice(1) : props.files;
    rerender(<FileSection {...props} files={files} />);
    expect(document.activeElement === other).toBe(true);
    expect(props.onSelect).toHaveBeenCalledExactlyOnceWith(selectFile("b", false));
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: "stage", id: "a" });
  },
);

it.each(["staged", "unstaged"] as const)(
  "copies the %s selection's current relative paths even inside folded folders",
  async (kind) => {
    const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
    vi.spyOn(window, "navigator", "get").mockReturnValue(
      Object.create(navigator, { clipboard: { value: { writeText } } }),
    );
    const files = [
      { ...fileChange("a", "M", "M"), path: "src/한글 a.ts" },
      { ...fileChange("b", "R", "R"), path: "src/nested/new.ts", originalPath: "old.ts" },
      { ...fileChange("c", "M", "M"), path: "other.ts" },
    ];
    const { action } = setup(files, true, "src/", kind);
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Copy selected paths (0)" }).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Folder src" }));
    fireEvent.click(screen.getByRole("button", { name: "Select files in src" }));
    expect(screen.queryByTitle("src/한글 a.ts")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy selected paths (2)" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("src/한글 a.ts\nsrc/nested/new.ts");
    expect((await screen.findByRole("status")).textContent).toBe("Paths copied: 2");
    expect(action).not.toHaveBeenCalled();
  },
);

it("copies virtual selections with the shortcut and leaves ordinary copy, composing, repeated, and consumed keys alone", async () => {
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  vi.spyOn(window, "navigator", "get").mockReturnValue(
    Object.create(navigator, { clipboard: { value: { writeText } } }),
  );
  const files = Array.from({ length: 1000 }, (_, i) => ({
    ...fileChange(`f${i}`),
    path: `folder/file-${i}.txt`,
  }));
  const { container, action } = setup(files);
  const group = screen.getByRole("region", { name: "Unstaged files" });
  const modifier = { [mac ? "metaKey" : "ctrlKey"]: true };
  const keys = { key: "c", shiftKey: true, ...modifier };
  fireEvent.keyDown(group, keys);
  expect(writeText).not.toHaveBeenCalled();
  fireEvent.keyDown(group, { key: "a", ...modifier });
  for (const variation of [
    { shiftKey: false },
    { isComposing: true },
    { keyCode: 229 },
    { repeat: true },
    { altKey: true },
  ]) {
    fireEvent.keyDown(group, { ...keys, ...variation });
  }
  const consumed = createEvent.keyDown(group, keys);
  consumed.preventDefault();
  fireEvent(group, consumed);
  expect(writeText).not.toHaveBeenCalled();
  fireEvent.keyDown(group, keys);
  expect(writeText).toHaveBeenCalledExactlyOnceWith(files.map((file) => file.path).join("\n"));
  expect((await screen.findByRole("status")).textContent).toBe("Paths copied: 1,000");
  expect(container.querySelectorAll(".file-row").length).toBeLessThan(50);
  expect(action).not.toHaveBeenCalled();
});

it("scopes copied paths and clipboard feedback to the filtered selection, without changing work", async () => {
  const obsolete = deferred<void>();
  const latest = deferred<void>();
  const writeText = vi
    .fn<Clipboard["writeText"]>()
    .mockRejectedValueOnce(new Error("Clipboard denied"))
    .mockReturnValueOnce(obsolete.promise)
    .mockReturnValueOnce(latest.promise)
    .mockResolvedValue(undefined);
  vi.spyOn(window, "navigator", "get").mockReturnValue(
    Object.create(navigator, { clipboard: { value: { writeText } } }),
  );
  const files = [fileChange("a", "M", "M"), fileChange("b", "D", "D"), fileChange("c", "M", "M")];
  const props = {
    id: "files",
    kind: "unstaged" as const,
    files,
    expanded: true,
    onToggle: vi.fn(),
    query: "",
    collapsed: new Set<string>(),
    onCollapse: vi.fn(),
    selection: selectFile("b", false, new Set(["a", "b"])),
    onSelect: vi.fn(),
    busy: true,
    inFlight: { current: true },
    action: vi.fn().mockResolvedValue(undefined),
  };
  const { rerender } = render(<FileSection {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Copy selected paths (2)" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Clipboard denied");
  fireEvent.click(screen.getByRole("button", { name: "Copy selected paths (2)" }));
  expect(screen.queryByRole("alert")).toBeNull();
  rerender(<FileSection {...props} filter="D" />);
  fireEvent.click(screen.getByRole("button", { name: "Copy selected paths (1)" }));
  expect(writeText.mock.calls).toEqual([["a.txt\nb.txt"], ["a.txt\nb.txt"], ["b.txt"]]);
  await act(async () => latest.resolve());
  expect(screen.getByRole("status").textContent).toBe("Paths copied: 1");
  await act(async () => obsolete.reject(new Error("Old copy failure")));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Paths copied: 1");
  rerender(<FileSection {...props} query="c.txt" />);
  expect(screen.queryByRole("status")).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Copy selected paths (0)" }).disabled,
  ).toBe(true);
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(props.action).not.toHaveBeenCalled();
});

it("selects all filtered descendants of a collapsed folder for staging", () => {
  const a = { ...fileChange("a"), path: "src/a.ts" };
  const b = { ...fileChange("b"), path: "src/nested/b.ts" };
  const other = { ...fileChange("c"), path: "other.txt" };
  const { action } = setup([a, b, other], true);
  fireEvent.click(screen.getByRole("button", { name: "Folder src" }));
  expect(screen.queryByTitle("src/a.ts")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Select files in src" }));
  fireEvent.click(screen.getByRole("button", { name: "Stage 2 selected" }));
  expect(action).toHaveBeenCalledWith({ kind: "stageFiles", ids: ["a", "b"] });
});
it.each(["select", "stage"])(
  "keeps keyboard access when scrolling removes the focused file %s button",
  (control) => {
    const files = Array.from({ length: 10000 }, (_, index) => ({
      ...fileChange(`f${index}`),
      path: `file-${index}.txt`,
    }));
    const { container, action } = setup(files);
    const scroll = container.querySelector<HTMLElement>(".file-group-content")!;
    Object.defineProperty(scroll, "clientHeight", { value: 540 });
    fireEvent.click(screen.getByTitle("file-0.txt"));
    const focused = container.querySelector<HTMLButtonElement>(`.file-${control}`)!;
    focused.focus();
    scroll.scrollTop = 8000 * 54;
    fireEvent.scroll(scroll);
    expect(focused.isConnected).toBe(false);
    expect(document.activeElement?.getAttribute("title")).toBe("file-8000.txt");
    expect(document.activeElement?.getAttribute("aria-pressed")).toBe("false");
    expect(scroll.scrollTop).toBe(8000 * 54);
    expect(screen.getByRole("button", { name: "Copy selected paths (1)" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, {
      key: "ArrowDown",
      [mac ? "metaKey" : "ctrlKey"]: true,
    });
    expect(document.activeElement?.getAttribute("title")).toBe("file-8001.txt");
    expect(document.activeElement?.getAttribute("aria-pressed")).toBe("false");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("title")).toBe("file-8002.txt");
    expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
    expect(action).not.toHaveBeenCalled();
    expect(container.querySelectorAll(".file-row").length).toBeLessThan(50);
  },
);

it.each(["folder-toggle", "text-button"])(
  "recovers a removed folder %s button at the first visible file without selecting it",
  (control) => {
    const files = Array.from({ length: 1000 }, (_, index) => ({
      ...fileChange(`f${index}`),
      path: `folder-${String(index).padStart(4, "0")}/file.txt`,
    }));
    const { container, action } = setup(files, true);
    const scroll = container.querySelector<HTMLElement>(".file-group-content")!;
    Object.defineProperty(scroll, "clientHeight", { value: 540 });
    const focused = container.querySelector<HTMLButtonElement>(`.file-folder .${control}`)!;
    focused.focus();
    scroll.scrollTop = 800 * 54;
    fireEvent.scroll(scroll);
    expect(focused.isConnected).toBe(false);
    expect(document.activeElement?.getAttribute("title")).toBe("folder-0400/file.txt");
    expect(document.activeElement?.getAttribute("aria-pressed")).toBe("false");
    expect(scroll.scrollTop).toBe(800 * 54);
    expect(screen.getByRole("button", { name: "Copy selected paths (0)" })).toBeTruthy();
    expect(action).not.toHaveBeenCalled();
  },
);

function virtualFocusSetup() {
  const props: ComponentProps<typeof FileSection> = {
    id: "files",
    kind: "unstaged",
    files: Array.from({ length: 1000 }, (_, index) => ({
      ...fileChange(`f${index}`, "M", index < 500 ? "M" : "D"),
      path: `file-${index}.txt`,
    })),
    expanded: true,
    onToggle: vi.fn(),
    query: "",
    collapsed: new Set(),
    onCollapse: vi.fn(),
    selection: selectFile("f0", false),
    onSelect: vi.fn(),
    busy: false,
    inFlight: { current: false },
    action: vi.fn().mockResolvedValue(undefined),
  };
  const contents = (options: Partial<ComponentProps<typeof FileSection>> = {}) => (
    <>
      <input aria-label="Other control" />
      <dialog />
      <div data-testid="file-root">
        <FileSection {...props} {...options} />
      </div>
    </>
  );
  const view = render(contents());
  const scroll = view.container.querySelector<HTMLElement>(".file-group-content")!;
  Object.defineProperty(scroll, "clientHeight", { value: 540 });
  const first = screen.getByTitle("file-0.txt");
  first.focus();
  return { ...view, props, contents, scroll, first };
}

it("keeps keyboard focus in the file viewport when scrolling dismisses a row menu", () => {
  const { props, contents, rerender, scroll, first } = virtualFocusSetup();
  const discard = vi.fn();
  rerender(contents({ onDiscard: discard }));
  fireEvent.keyDown(first, { key: "ContextMenu" });
  const item = screen.getByRole("menuitem");
  expect(document.activeElement === item).toBe(true);
  scroll.scrollTop = 800 * 54;
  fireEvent.scroll(scroll);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(first.isConnected).toBe(false);
  expect(document.activeElement?.getAttribute("title")).toBe("file-800.txt");
  expect(document.activeElement?.getAttribute("aria-pressed")).toBe("false");
  expect(scroll.scrollTop).toBe(800 * 54);
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(props.action).not.toHaveBeenCalled();
  expect(discard).not.toHaveBeenCalled();
});

it.each(["another control", "intentional blur", "dialog", "hidden", "inert", "aria-hidden"])(
  "does not recover a removed file row's focus after %s takes precedence",
  (guard) => {
    const { props, scroll, first, container } = virtualFocusSetup();
    const input = screen.getByRole("textbox", { name: "Other control" });
    const root = screen.getByTestId("file-root");
    const dialog = container.querySelector("dialog")!;
    if (guard === "another control") input.focus();
    else if (guard === "intentional blur") first.blur();
    else if (guard === "dialog") dialog.setAttribute("open", "");
    else root.setAttribute(guard, guard === "aria-hidden" ? "true" : "");
    scroll.scrollTop = 800 * 54;
    fireEvent.scroll(scroll);
    expect(first.isConnected).toBe(false);
    const expected = guard === "another control" ? input : document.body;
    expect(document.activeElement === expected).toBe(true);
    dialog.removeAttribute("open");
    for (const attribute of ["hidden", "inert", "aria-hidden"]) root.removeAttribute(attribute);
    scroll.scrollTop += 54;
    fireEvent.scroll(scroll);
    expect(document.activeElement === expected).toBe(true);
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(props.action).not.toHaveBeenCalled();
  },
);

it.each(["query", "filter", "collapse"])(
  "does not restore the previous file focus after changing the %s",
  (change) => {
    const { props, contents, rerender, first } = virtualFocusSetup();
    const options =
      change === "query"
        ? { query: "file-9" }
        : change === "filter"
          ? { filter: "D" as const }
          : { expanded: false };
    rerender(contents(options));
    expect(first.isConnected).toBe(false);
    expect(document.activeElement === document.body).toBe(true);
    rerender(contents());
    expect(document.activeElement === document.body).toBe(true);
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(props.action).not.toHaveBeenCalled();
  },
);

it("returns focus to the group when a refresh removes all files", () => {
  const { props, contents, rerender, container, first } = virtualFocusSetup();
  rerender(contents({ files: [] }));
  const toggle = container.querySelector<HTMLButtonElement>(".group-toggle")!;
  expect(first.isConnected).toBe(false);
  expect(document.activeElement === toggle).toBe(true);
  rerender(contents());
  expect(document.activeElement === toggle).toBe(true);
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(props.action).not.toHaveBeenCalled();
});

it("uses the group when only folders are visible instead of focusing overscan files", () => {
  const files = Array.from({ length: 1000 }, (_, index) => ({
    ...fileChange(`f${index}`),
    path: `folder-${String(index).padStart(4, "0")}/file.txt`,
  }));
  const { container, action } = setup(files, true);
  const scroll = container.querySelector<HTMLElement>(".file-group-content")!;
  Object.defineProperty(scroll, "clientHeight", { value: 54 });
  container.querySelector<HTMLButtonElement>(".folder-toggle")!.focus();
  scroll.scrollTop = 800 * 54;
  fireEvent.scroll(scroll);
  expect(screen.getByTitle("folder-0400/file.txt")).toBeTruthy();
  expect(document.activeElement === container.querySelector(".group-toggle")).toBe(true);
  expect(scroll.scrollTop).toBe(800 * 54);
  expect(screen.getByRole("button", { name: "Copy selected paths (0)" })).toBeTruthy();
  expect(action).not.toHaveBeenCalled();
});

it("renders a bounded window and keyboard-selects files beyond its initial rows", () => {
  const files = Array.from({ length: 10000 }, (_, index) => ({
    ...fileChange(`f${index}`),
    path: `file-${index}.txt`,
  }));
  const { container } = setup(files);
  expect(container.querySelectorAll(".file-row").length).toBeLessThan(30);
  const group = screen.getByRole("region", { name: "Unstaged files" });
  const scroll = container.querySelector<HTMLElement>(".file-group-content")!;
  Object.defineProperty(scroll, "clientHeight", { value: 540 });
  fireEvent.scroll(scroll);
  const first = screen.getByTitle("file-0.txt");
  first.focus();
  for (let index = 0; index < 50; index++)
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown", shiftKey: true });
  expect(document.activeElement?.getAttribute("title")).toBe("file-50.txt");
  expect(container.querySelectorAll(".file-row").length).toBeLessThan(50);
  fireEvent.keyDown(group, { key: "a", [mac ? "metaKey" : "ctrlKey"]: true });
  expect(within(group).getByRole("button", { name: "Stage 10,000 selected" })).toBeTruthy();
});

it.each(["query", "filter"] as const)(
  "starts a changed %s at the first result without clearing selection or resetting ordinary refreshes",
  (change) => {
    const files = Array.from({ length: 10000 }, (_, index) => ({
      ...fileChange(`f${index}`, ".", index < 5000 ? "M" : "D"),
      path: `${index < 5000 ? "src" : "other"}/file-${index}.txt`,
    }));
    const props = {
      id: "files",
      kind: "unstaged" as const,
      files,
      expanded: true,
      onToggle: vi.fn(),
      query: "",
      filter: "all" as const,
      collapsed: new Set<string>(),
      onCollapse: vi.fn(),
      selection: selectFile("f0", false),
      onSelect: vi.fn(),
      busy: false,
      inFlight: { current: false },
      action: vi.fn().mockResolvedValue(undefined),
    };
    const contents = (options: Partial<ComponentProps<typeof FileSection>> = {}) => (
      <>
        <input aria-label="Filter files" />
        <FileSection {...props} {...options} />
      </>
    );
    const { container, rerender } = render(contents());
    const input = screen.getByRole("textbox", { name: "Filter files" });
    const scroll = container.querySelector<HTMLElement>(".file-group-content")!;
    Object.defineProperty(scroll, "clientHeight", { value: 540 });
    scroll.scrollTop = 200000;
    fireEvent.scroll(scroll);
    expect(screen.queryByTitle("src/file-0.txt")).toBeNull();
    input.focus();
    const updated = change === "query" ? { query: "src/" } : { filter: "M" as const };
    rerender(contents(updated));
    expect(scroll.scrollTop).toBe(0);
    expect(document.activeElement).toBe(input);
    expect(screen.getByTitle("src/file-0.txt").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelectorAll(".file-row").length).toBeLessThan(50);
    scroll.scrollTop = 5400;
    fireEvent.scroll(scroll);
    rerender(contents({ ...updated, files: [...files] }));
    expect(scroll.scrollTop).toBe(5400);
    expect(screen.queryByTitle("src/file-0.txt")).toBeNull();
    rerender(contents({ query: "absent" }));
    expect(container.querySelectorAll(".file-row")).toHaveLength(0);
    rerender(contents());
    expect(scroll.scrollTop).toBe(0);
    expect(document.activeElement).toBe(input);
    expect(screen.getByTitle("src/file-0.txt").getAttribute("aria-pressed")).toBe("true");
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(props.action).not.toHaveBeenCalled();
  },
);

it.each(["unstaged", "staged"] as const)(
  "restores the %s list viewport after collapsing without changing selection or focus",
  (kind) => {
    const files = Array.from({ length: 240 }, (_, index) => ({
      ...fileChange(`f${index}`, "M", "M"),
      path: `file-${index}.txt`,
    }));
    const props = {
      id: "files",
      kind,
      files,
      expanded: true,
      onToggle: vi.fn(),
      query: "",
      collapsed: new Set<string>(),
      onCollapse: vi.fn(),
      selection: selectFile("f120", kind === "staged"),
      onSelect: vi.fn(),
      busy: false,
      inFlight: { current: false },
      action: vi.fn().mockResolvedValue(undefined),
    };
    const { container, rerender } = render(<FileSection {...props} />);
    const scroll = container.querySelector<HTMLElement>(".file-group-content")!;
    Object.defineProperty(scroll, "clientHeight", { value: 540 });
    scroll.scrollTop = 6480;
    fireEvent.scroll(scroll);
    const toggle = container.querySelector<HTMLButtonElement>(".group-toggle")!;
    toggle.focus();
    rerender(<FileSection {...props} expanded={false} />);
    expect(container.querySelector(".file-group-content")).toBeNull();
    rerender(<FileSection {...props} />);
    const restored = container.querySelector<HTMLElement>(".file-group-content")!;
    expect(restored.scrollTop).toBe(6480);
    expect(screen.getByTitle("file-120.txt").getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(toggle);
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(props.action).not.toHaveBeenCalled();
    expect(container.querySelectorAll(".file-row").length).toBeLessThan(50);
    // Closing before a queued scroll event must still capture the final offset.
    restored.scrollTop = 6540;
    fireEvent.click(toggle);
    rerender(<FileSection {...props} expanded={false} />);
    rerender(<FileSection {...props} />);
    expect(container.querySelector<HTMLElement>(".file-group-content")!.scrollTop).toBe(6540);
  },
);

it.each(["query", "filter"] as const)(
  "resets the saved viewport when %s changes while a file group is collapsed",
  (change) => {
    const files = Array.from({ length: 240 }, (_, index) => ({
      ...fileChange(`f${index}`, ".", index < 180 ? "M" : "D"),
      path: `${index < 180 ? "src" : "other"}/file-${index}.txt`,
    }));
    const props = {
      id: "files",
      kind: "unstaged" as const,
      files,
      expanded: true,
      onToggle: vi.fn(),
      query: "",
      collapsed: new Set<string>(),
      onCollapse: vi.fn(),
      selection: selectFile("f120", false),
      onSelect: vi.fn(),
      busy: false,
      inFlight: { current: false },
      action: vi.fn().mockResolvedValue(undefined),
    };
    const { container, rerender } = render(<FileSection {...props} />);
    const scroll = container.querySelector<HTMLElement>(".file-group-content")!;
    scroll.scrollTop = 6480;
    fireEvent.scroll(scroll);
    rerender(<FileSection {...props} expanded={false} />);
    const updated = change === "query" ? { query: "src/" } : { filter: "M" as const };
    rerender(<FileSection {...props} {...updated} expanded={false} />);
    rerender(<FileSection {...props} {...updated} />);
    expect(container.querySelector<HTMLElement>(".file-group-content")!.scrollTop).toBe(0);
    expect(screen.getByTitle("src/file-0.txt")).toBeTruthy();
    expect(props.onSelect).not.toHaveBeenCalled();
  },
);

it("filters each side of the index independently and searches rename origins", () => {
  const renamed = { ...fileChange("rename", "R", "M"), path: "new.txt", originalPath: "old.txt" };
  const conflict = { ...fileChange("conflict", "A", "D"), conflict: true };
  expect(filterChanges([renamed], "old", "R", true)).toEqual([renamed]);
  expect(filterChanges([renamed], "", "R", false)).toEqual([]);
  expect(filterChanges([renamed], "", "M", false)).toEqual([renamed]);
  expect(filterChanges([conflict], "", "U", false)).toEqual([conflict]);
  expect(filterChanges([conflict], "", "D", false)).toEqual([]);
});

it.each(["unstaged", "staged"] as const)(
  "applies only filtered %s files, including collapsed descendants",
  (kind) => {
    const files = [
      { ...fileChange("a", "M", "M"), path: "src/a.ts" },
      { ...fileChange("b", "M", "M"), path: "src/nested/b.ts" },
      { ...fileChange("c", "M", "M"), path: "other.txt" },
    ];
    const { action } = setup(files, true, "src/", kind);
    fireEvent.click(screen.getByRole("button", { name: "Folder src" }));
    fireEvent.click(
      screen.getByRole("button", {
        name: `${kind === "staged" ? "Unstage" : "Stage"} filtered (2)`,
      }),
    );
    expect(action).toHaveBeenCalledExactlyOnceWith({
      kind: kind === "staged" ? "unstageFiles" : "stageFiles",
      ids: ["a", "b"],
    });
  },
);
it("disables an empty filter and keeps filtered actions available with the group folded", () => {
  const { unmount } = setup([fileChange("a")], false, "absent");
  expect(
    (screen.getByRole("button", { name: "Stage filtered (0)" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  unmount();
  const { action } = setup(
    [{ ...fileChange("a"), path: "match.txt" }],
    false,
    "match",
    "unstaged",
    false,
  );
  fireEvent.click(screen.getByRole("button", { name: "Stage filtered (1)" }));
  expect(action).toHaveBeenCalledExactlyOnceWith({ kind: "stageFiles", ids: ["a"] });
});

it("treats spaces as a real path filter for filtered staging", () => {
  const { action } = setup(
    [{ ...fileChange("a"), path: "with space.txt" }, fileChange("b")],
    false,
    " ",
  );
  fireEvent.click(screen.getByRole("button", { name: "Stage filtered (1)" }));
  expect(action).toHaveBeenCalledExactlyOnceWith({ kind: "stageFiles", ids: ["a"] });
});

it("extends keyboard ranges by page and keeps focus-only navigation from stealing later clicks", () => {
  const files = Array.from({ length: 240 }, (_, index) => ({
    ...fileChange(`f${index}`),
    path: `file-${index}.txt`,
  }));
  const { container } = setup(files);
  const scroll = container.querySelector<HTMLElement>(".file-group-content")!;
  Object.defineProperty(scroll, "clientHeight", { value: 540 });
  fireEvent.scroll(scroll);
  fireEvent.click(screen.getByTitle("file-0.txt"));
  fireEvent.keyDown(document.activeElement!, { key: "PageDown", shiftKey: true });
  expect(document.activeElement?.getAttribute("title")).toBe("file-10.txt");
  expect(screen.getByRole("button", { name: "Stage 11 selected" })).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: "End", [mac ? "metaKey" : "ctrlKey"]: true });
  expect(document.activeElement?.getAttribute("title")).toBe("file-239.txt");
  expect(document.activeElement?.getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByRole("button", { name: "Stage 11 selected" })).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, {
    key: "ArrowUp",
    [mac ? "metaKey" : "ctrlKey"]: true,
  });
  fireEvent.click(screen.getByTitle("file-237.txt"));
  expect(document.activeElement?.getAttribute("title")).toBe("file-237.txt");
  fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
  expect(document.activeElement?.getAttribute("title")).toBe("file-227.txt");
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement?.getAttribute("title")).toBe("file-0.txt");
  fireEvent.keyDown(document.activeElement!, { key: "End", shiftKey: true, keyCode: 229 });
  expect(document.activeElement?.getAttribute("title")).toBe("file-0.txt");
  fireEvent.keyDown(document.activeElement!, { key: "End", shiftKey: true });
  expect(screen.getByRole("button", { name: "Stage 240 selected" })).toBeTruthy();
  expect(container.querySelectorAll(".file-row").length).toBeLessThan(50);
});

it("excludes folded descendants from a range selected with Shift+End", () => {
  const files = [
    { ...fileChange("a"), path: "src/a.txt" },
    { ...fileChange("b"), path: "src/nested/b.txt" },
    { ...fileChange("z"), path: "src/z.txt" },
  ];
  const { action } = setup(files, true);
  fireEvent.click(screen.getByRole("button", { name: "Folder src/nested" }));
  fireEvent.click(screen.getByTitle("src/a.txt"));
  fireEvent.keyDown(document.activeElement!, { key: "End", shiftKey: true });
  expect(document.activeElement?.getAttribute("title")).toBe("src/z.txt");
  fireEvent.click(screen.getByRole("button", { name: "Stage 2 selected" }));
  expect(action).toHaveBeenCalledExactlyOnceWith({ kind: "stageFiles", ids: ["a", "z"] });
});

it("counts folder rows in page jumps while selecting only files", () => {
  const files = [
    { ...fileChange("a"), path: "src/first/a.txt" },
    { ...fileChange("b"), path: "src/nested/b.txt" },
    { ...fileChange("c"), path: "src/nested/c.txt" },
    { ...fileChange("z"), path: "src/z.txt" },
  ];
  const { container } = setup(files, true);
  const scroll = container.querySelector<HTMLElement>(".file-group-content")!;
  Object.defineProperty(scroll, "clientHeight", { value: 162, configurable: true });
  fireEvent.scroll(scroll);
  fireEvent.click(screen.getByTitle("src/first/a.txt"));
  fireEvent.keyDown(document.activeElement!, { key: "PageDown", shiftKey: true });
  expect(document.activeElement?.getAttribute("title")).toBe("src/nested/c.txt");
  expect(screen.getByRole("button", { name: "Stage 3 selected" })).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
  expect(document.activeElement?.getAttribute("title")).toBe("src/first/a.txt");
  Object.defineProperty(scroll, "clientHeight", { value: 54, configurable: true });
  fireEvent.scroll(scroll);
  fireEvent.keyDown(document.activeElement!, { key: "PageDown" });
  expect(document.activeElement?.getAttribute("title")).toBe("src/nested/b.txt");
  fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
  expect(document.activeElement?.getAttribute("title")).toBe("src/first/a.txt");
  fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
  expect(document.activeElement?.getAttribute("title")).toBe("src/first/a.txt");
});
