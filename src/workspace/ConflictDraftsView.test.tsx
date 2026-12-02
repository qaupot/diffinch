import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ConflictDrafts } from "../ConflictView";
import { deferred } from "../test/fixtures";
import ConflictDraftsView from "./ConflictDraftsView";

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});

function searchableDrafts(): ConflictDrafts {
  return new Map(
    [
      ["first", "src/[draft]*.txt", "first\r\nunsaved text\r\n"],
      ["second", "docs/guide.txt", "second unsaved text"],
      ["third", "docs/ GUIDE.txt", "third unsaved text"],
      ["fourth", "src/back\\slash.txt", "fourth unsaved text"],
    ].map(([id, path, result]) => [
      id,
      {
        path,
        result,
        conflict: {
          base: null,
          current: null,
          incoming: null,
          result: "old",
          token: "old",
          markerSize: 7,
        },
      },
    ]),
  );
}

it.each([
  ["completed", "success"],
  ["completed", "failure"],
  ["pending", "success"],
  ["pending", "failure"],
])(
  "clears %s clipboard %s across repository tab visits while retaining the reviewed draft",
  async (timing, outcome) => {
    const pending = deferred<void>();
    const writeText = vi.fn<Clipboard["writeText"]>().mockReturnValueOnce(pending.promise);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const drafts = searchableDrafts();
    const original = [...drafts];
    const onChange = vi.fn();
    const contents = (active: boolean) => (
      <ConflictDraftsView drafts={drafts} onChange={onChange} active={active} />
    );
    const { rerender } = render(contents(true));
    const search = screen.getByRole<HTMLInputElement>("searchbox");
    fireEvent.change(search, { target: { value: "guide" } });
    const selection = screen.getByRole<HTMLSelectElement>("combobox");
    fireEvent.change(selection, { target: { value: "third" } });
    const preview = screen.getByRole<HTMLTextAreaElement>("textbox");
    preview.scrollTop = 120;
    fireEvent.click(screen.getByRole("button", { name: "Copy draft" }));
    async function settle() {
      await act(async () => {
        if (outcome === "success") pending.resolve();
        else pending.reject(new Error("previous clipboard failure"));
      });
    }
    if (timing === "completed") await settle();
    rerender(contents(false));
    const inactiveCopy = screen.getByRole<HTMLButtonElement>("button", { name: "Copy draft" });
    expect(inactiveCopy.disabled).toBe(true);
    fireEvent.click(inactiveCopy);
    expect(writeText).toHaveBeenCalledOnce();
    if (timing === "pending") await settle();
    expect(screen.queryByText("Copied")).toBeNull();
    expect(screen.queryByText("previous clipboard failure")).toBeNull();
    rerender(contents(true));
    expect(screen.queryByText("Copied")).toBeNull();
    expect(screen.queryByText("previous clipboard failure")).toBeNull();
    expect(search.value).toBe("guide");
    expect(selection.value).toBe("third");
    expect(screen.getByRole("textbox") === preview).toBe(true);
    expect(preview.scrollTop).toBe(120);
    expect(preview.value).toBe("third unsaved text");
    writeText.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Copy draft" }));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(drafts.get("third")!.result);
    expect([...drafts]).toEqual(original);
    expect(onChange).not.toHaveBeenCalled();
  },
);

it("filters draft paths literally without changing drafts or searching their contents", () => {
  const drafts = searchableDrafts();
  const original = [...drafts];
  const onChange = vi.fn();
  render(<ConflictDraftsView drafts={drafts} onChange={onChange} />);
  const search = screen.getByRole("searchbox", { name: "Filter draft paths" });
  search.focus();
  for (const [query, path] of [
    ["[DRAFT]*", "src/[draft]*.txt"],
    [" GUIDE", "docs/ GUIDE.txt"],
    ["back\\", "src/back\\slash.txt"],
  ]) {
    fireEvent.change(search, { target: { value: query } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([path]);
    expect(screen.getByText("1 of 4 drafts")).toBeTruthy();
    expect(document.activeElement === search).toBe(true);
  }
  fireEvent.change(search, { target: { value: "unsaved text" } });
  expect(screen.getByText("No draft paths match the filter")).toBeTruthy();
  expect(screen.getByText("0 of 4 drafts")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy draft" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Discard…" })).toBeNull();
  expect([...drafts]).toEqual(original);
  expect(onChange).not.toHaveBeenCalled();
});

it("restores the chosen draft after clearing a filter and copies its original line endings", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const drafts = searchableDrafts();
  render(<ConflictDraftsView drafts={drafts} onChange={vi.fn()} />);
  const search = screen.getByRole("searchbox", { name: "Filter draft paths" });
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "third" } });
  fireEvent.change(search, { target: { value: "guide" } });
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("third");
  expect(screen.getByText("2 of 4 drafts")).toBeTruthy();
  fireEvent.change(search, { target: { value: "[draft]" } });
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("first");
  fireEvent.click(screen.getByRole("button", { name: "Copy draft" }));
  await screen.findByText("Copied");
  expect(writeText).toHaveBeenCalledWith(drafts.get("first")!.result);
  fireEvent.change(search, { target: { value: "no match" } });
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.change(search, { target: { value: "" } });
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("third");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("third unsaved text");
  expect(screen.getAllByRole("option")).toHaveLength(4);
});

it("discards only the confirmed filtered draft and preserves the remaining hidden drafts", () => {
  const drafts = searchableDrafts();
  const onChange = vi.fn();
  render(<ConflictDraftsView drafts={drafts} onChange={onChange} />);
  const search = screen.getByRole("searchbox", { name: "Filter draft paths" });
  fireEvent.change(search, { target: { value: "guide" } });
  fireEvent.click(screen.getByRole("button", { name: "Discard…" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("docs/guide.txt")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Keep editing" }));
  expect(drafts.size).toBe(4);
  fireEvent.click(screen.getByRole("button", { name: "Discard…" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard…" }));
  expect([...drafts.keys()]).toEqual(["first", "third", "fourth"]);
  expect(onChange).toHaveBeenCalledOnce();
  expect(screen.getByText("1 of 3 drafts")).toBeTruthy();
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("third");
  expect((search as HTMLInputElement).value).toBe("guide");
});

it("refreshes a filtered view when the same draft map gains and loses entries", () => {
  const drafts = searchableDrafts();
  const onChange = vi.fn();
  const { rerender } = render(<ConflictDraftsView drafts={drafts} onChange={onChange} />);
  const search = screen.getByRole("searchbox", { name: "Filter draft paths" });
  fireEvent.change(search, { target: { value: "new" } });
  expect(screen.getByText("No draft paths match the filter")).toBeTruthy();
  drafts.set("new", { ...drafts.get("first")!, path: "new.txt", result: "new unsaved text" });
  rerender(<ConflictDraftsView drafts={drafts} onChange={onChange} />);
  expect(screen.getByText("1 of 5 drafts")).toBeTruthy();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("new unsaved text");
  drafts.delete("new");
  rerender(<ConflictDraftsView drafts={drafts} onChange={onChange} />);
  expect(screen.getByText("No draft paths match the filter")).toBeTruthy();
  drafts.clear();
  rerender(<ConflictDraftsView drafts={drafts} onChange={onChange} />);
  expect(screen.getByText("No entries to show")).toBeTruthy();
  expect(screen.queryByText("No draft paths match the filter")).toBeNull();
  expect(screen.getByText("0 of 0 drafts")).toBeTruthy();
  expect(onChange).not.toHaveBeenCalled();
});

it.each(
  ["guide", "[draft]"].flatMap((query) =>
    [false, true].map((externalRef) => ({ query, externalRef })),
  ),
)(
  "returns focus after discarding a draft matching $query (workspace ref: $externalRef)",
  ({ query, externalRef }) => {
    const drafts = searchableDrafts();
    const searchInput = externalRef ? createRef<HTMLInputElement>() : undefined;
    render(<ConflictDraftsView drafts={drafts} onChange={vi.fn()} searchInput={searchInput} />);
    const search = screen.getByRole("searchbox", { name: "Filter draft paths" });
    if (searchInput) expect(searchInput.current === search).toBe(true);
    fireEvent.change(search, { target: { value: query } });
    const discard = screen.getByRole("button", { name: "Discard…" });
    discard.focus();
    fireEvent.click(discard);
    const confirm = within(screen.getByRole("dialog")).getByRole("button", { name: "Discard…" });
    confirm.focus();
    fireEvent.click(confirm);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement === search).toBe(true);
    fireEvent.change(search, { target: { value: "back\\" } });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("fourth unsaved text");
    expect(drafts.size).toBe(3);
  },
);

it.each(["success", "failure"])(
  "ignores a late clipboard %s after filtering away from and returning to a draft",
  async (outcome) => {
    const pending = deferred<void>();
    const writeText = vi.fn().mockReturnValue(pending.promise);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<ConflictDraftsView drafts={searchableDrafts()} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy draft" }));
    const search = screen.getByRole("searchbox", { name: "Filter draft paths" });
    fireEvent.change(search, { target: { value: "no match" } });
    fireEvent.change(search, { target: { value: "" } });
    await act(async () => {
      if (outcome === "success") pending.resolve();
      else pending.reject(new Error("stale clipboard error"));
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("first");
  },
);

it("exposes an orphaned draft without repository files and only discards after confirmation", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const drafts: ConflictDrafts = new Map([
    [
      "gone",
      {
        path: "deleted/file.txt",
        result: "my unsaved work",
        conflict: {
          base: null,
          current: null,
          incoming: null,
          result: "old",
          token: "old",
          markerSize: 7,
        },
      },
    ],
  ]);
  const onChange = vi.fn();
  render(<ConflictDraftsView drafts={drafts} onChange={onChange} />);
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("my unsaved work");
  fireEvent.click(screen.getByRole("button", { name: "Copy draft" }));
  await screen.findByText("Copied");
  expect(writeText).toHaveBeenCalledWith("my unsaved work");
  fireEvent.click(screen.getByRole("button", { name: "Discard…" }));
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(drafts.size).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Discard…" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard…" }));
  expect(drafts.size).toBe(0);
  expect(onChange).toHaveBeenCalledOnce();
  expect(screen.getByText("No entries to show")).toBeTruthy();
});

it.each(["selection", "contents", "discard"])(
  "ignores late clipboard replies after draft %s changes",
  async (change) => {
    const pending = deferred<void>();
    const superseded = deferred<void>();
    const writeText = vi
      .fn<Clipboard["writeText"]>()
      .mockRejectedValueOnce(new Error("clipboard denied"))
      .mockReturnValueOnce(superseded.promise)
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(pending.promise);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const drafts: ConflictDrafts = new Map(
      ["first", "second"].map((id) => [
        id,
        {
          path: `${id}.txt`,
          result: `${id} unsaved text`,
          conflict: {
            base: null,
            current: null,
            incoming: null,
            result: "old",
            token: "old",
            markerSize: 7,
          },
        },
      ]),
    );
    const onChange = vi.fn();
    const { rerender } = render(<ConflictDraftsView drafts={drafts} onChange={onChange} />);
    const copy = screen.getByRole("button", { name: "Copy draft" });
    fireEvent.click(copy);
    const failure = await screen.findByRole("alert");
    expect(failure.textContent).toContain("clipboard denied");
    expect(failure.classList.contains("tool-error")).toBe(true);
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(copy);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(copy);
    await screen.findByText("Copied");
    await act(async () => superseded.reject(new Error("superseded clipboard failure")));
    expect(screen.getByRole("status").textContent).toBe("Copied");
    expect(screen.getByRole("status").classList.contains("tool-error")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(copy);
    if (change === "selection") {
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "second" } });
    } else if (change === "contents") {
      drafts.set("first", { ...drafts.get("first")!, result: "updated unsaved text" });
      rerender(<ConflictDraftsView drafts={drafts} onChange={onChange} />);
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Discard…" }));
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard…" }));
      expect(drafts.has("first")).toBe(false);
    }
    if (change === "contents") await act(async () => pending.reject(new Error("stale failure")));
    else await act(async () => pending.resolve());
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      change === "contents" ? "updated unsaved text" : "second unsaved text",
    );
  },
);
