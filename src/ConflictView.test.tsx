import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";
import ConflictView, { type ConflictDrafts } from "./ConflictView";
import { git, type Conflict } from "./lib/git";
import { deferred, fileChange } from "./test/fixtures";

async function setup(result: string, markerSize = 7) {
  vi.spyOn(git, "conflict").mockResolvedValue({
    base: "Title\n=======\nbase\n",
    current: "Title\n=======\ncurrent\n",
    incoming: "Title\n=======\nincoming\n",
    result,
    token: "conflict-state",
    markerSize,
  });
  const action = vi.fn().mockResolvedValue(undefined);
  const file = { ...fileChange("readme"), path: "README.md", conflict: true };
  const drafts: ConflictDrafts = new Map();
  const props = {
    path: "/repo",
    file,
    busy: false,
    action,
    onEditor: vi.fn(),
    onTools: vi.fn(),
    drafts,
    onDraftChange: vi.fn(),
  };
  const view = render(<ConflictView {...props} />);
  const save = await screen.findByRole("button", { name: "Save and stage" });
  return { ...view, props, drafts, action, file, save: save as HTMLButtonElement };
}

it.each(["current", "incoming"])(
  "undoes the last %s choice verbatim and clears a draft restored to its original text",
  async (side) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const original = "before\r\n<<<<<<< HEAD\rcurrent\r\n=======\nincoming\r>>>>>>> topic\rafter\n";
    const { drafts, action, props, file, save } = await setup(original);
    const undo = screen.queryByRole<HTMLButtonElement>("button", { name: "Undo last choice" });
    expect(undo !== null).toBe(true);
    expect(undo!.disabled).toBe(true);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    const accept = screen.getByRole("button", {
      name: side === "current" ? "Accept current" : "Accept incoming",
    });
    accept.focus();
    fireEvent.click(accept);
    expect(document.activeElement === input).toBe(true);
    expect(undo!.disabled).toBe(false);
    expect(drafts.get(file.id)?.undoChoice).toBe(original);
    expect(save.disabled).toBe(false);
    undo!.focus();
    fireEvent.click(undo!);
    expect(document.activeElement === input).toBe(true);
    expect(input.value).toBe(original.replace(/\r\n?/g, "\n"));
    expect(drafts.size).toBe(0);
    expect(props.onDraftChange).toHaveBeenCalledTimes(2);
    expect(undo!.disabled).toBe(true);
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Copy result" }));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledWith(original);
    expect(git.conflict).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
  },
);

it("undoes only the most recent accepted conflict section", async () => {
  const section = "<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n";
  const { drafts, file, action, save } = await setup(`${section}between\n${section}`);
  fireEvent.click(screen.getAllByRole("button", { name: "Accept current" })[0]);
  const previous = `current\nbetween\n${section}`;
  expect(drafts.get(file.id)?.result).toBe(previous);
  fireEvent.click(screen.getByRole("button", { name: "Accept incoming" }));
  expect(drafts.get(file.id)?.result).toBe("current\nbetween\nincoming\n");
  expect(save.disabled).toBe(false);
  const undo = screen.getByRole<HTMLButtonElement>("button", { name: "Undo last choice" });
  fireEvent.click(undo);
  expect(drafts.get(file.id)?.result).toBe(previous);
  expect(drafts.get(file.id)?.undoChoice).toBeUndefined();
  expect(screen.getAllByRole("button", { name: "Accept current" })).toHaveLength(1);
  expect(save.disabled).toBe(true);
  expect(undo.disabled).toBe(true);
  expect(git.conflict).toHaveBeenCalledTimes(1);
  expect(action).not.toHaveBeenCalled();
});

it("clears choice undo when the user edits the result so later edits cannot be overwritten", async () => {
  const { drafts, file, action, save } = await setup(
    "<<<<<<< HEAD\rcurrent\r=======\rincoming\r>>>>>>> topic\r",
  );
  fireEvent.click(screen.getByRole("button", { name: "Accept current" }));
  const undo = screen.getByRole<HTMLButtonElement>("button", { name: "Undo last choice" });
  expect(undo.disabled).toBe(false);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "current\nmy follow-up\n" } });
  expect(undo.disabled).toBe(true);
  fireEvent.click(undo);
  expect(drafts.get(file.id)?.result).toBe("current\rmy follow-up\r");
  expect(drafts.get(file.id)?.undoChoice).toBeUndefined();
  fireEvent.click(save);
  expect(action).toHaveBeenCalledWith(expect.objectContaining({ text: "current\rmy follow-up\r" }));
  expect(git.conflict).toHaveBeenCalledTimes(1);
});

it.each(["same", "stale", "read failure"])(
  "restores choice undo with its draft after returning to a file (%s)",
  async (validation) => {
    const original = "<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n";
    const { drafts, props, file, action, unmount } = await setup(original);
    const edited = `my note\n${original}`;
    fireEvent.change(screen.getByRole("textbox"), { target: { value: edited } });
    fireEvent.click(screen.getByRole("button", { name: "Accept current" }));
    const saved = drafts.get(file.id)!;
    expect(saved.undoChoice).toBe(edited);
    unmount();
    if (validation === "stale")
      vi.mocked(git.conflict).mockResolvedValueOnce({
        ...saved.conflict,
        token: "changed-on-disk",
        result: "external edits",
      });
    else if (validation === "read failure")
      vi.mocked(git.conflict).mockRejectedValueOnce({ key: "gitOutput", detail: "Read failed" });
    render(<ConflictView {...props} />);
    if (validation === "stale") await screen.findByText(/The file changed outside/);
    else if (validation === "read failure") await screen.findByText("Read failed");
    else
      await waitFor(() =>
        expect(
          screen.getByRole<HTMLButtonElement>("button", { name: "Save and stage" }).disabled,
        ).toBe(false),
      );
    const undo = screen.getByRole<HTMLButtonElement>("button", { name: "Undo last choice" });
    expect(undo.disabled).toBe(false);
    fireEvent.click(undo);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(edited);
    expect(drafts.get(file.id)?.result).toBe(edited);
    expect(drafts.get(file.id)?.undoChoice).toBeUndefined();
    expect(drafts.get(file.id)?.conflict.token).toBe("conflict-state");
    expect(undo.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save and stage" }).disabled).toBe(
      true,
    );
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "a new manual resolution" } });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save and stage" }).disabled).toBe(
      validation !== "same",
    );
    expect(git.conflict).toHaveBeenCalledTimes(2);
    expect(action).not.toHaveBeenCalled();
  },
);

it("blocks choice undo during a Git operation and retains it for afterwards", async () => {
  const original = "<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n";
  const { drafts, file, props, rerender, action } = await setup(original);
  fireEvent.click(screen.getByRole("button", { name: "Accept current" }));
  rerender(<ConflictView {...props} busy />);
  const undo = screen.getByRole<HTMLButtonElement>("button", { name: "Undo last choice" });
  expect(undo.disabled).toBe(true);
  fireEvent.click(undo);
  expect(drafts.get(file.id)?.result).toBe("current\n");
  rerender(<ConflictView {...props} />);
  expect(undo.disabled).toBe(false);
  fireEvent.click(undo);
  expect(drafts.size).toBe(0);
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(original);
  expect(git.conflict).toHaveBeenCalledTimes(1);
  expect(action).not.toHaveBeenCalled();
});

it("keeps choice undo when reload is cancelled and clears it after a confirmed reload", async () => {
  const original = "<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n";
  const { drafts, action } = await setup(original);
  fireEvent.click(screen.getByRole("button", { name: "Accept current" }));
  fireEvent.click(screen.getByRole("button", { name: "Reload file" }));
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Undo last choice" }).disabled).toBe(
    false,
  );
  expect(git.conflict).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Reload file" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Reload file" }));
  await waitFor(() =>
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(original),
  );
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Undo last choice" }).disabled).toBe(
    true,
  );
  expect(drafts.size).toBe(0);
  expect(git.conflict).toHaveBeenCalledTimes(2);
  expect(action).not.toHaveBeenCalled();
});

it.each([
  { name: "ASCII", character: "a", width: 1 },
  { name: "Korean", character: "한", width: 3 },
  { name: "emoji", character: "😀", width: 4 },
])(
  "validates the UTF-8 byte limit for $name without truncating the draft",
  async ({ character, width }) => {
    const limit = 2 * 1024 * 1024;
    const valid = character.repeat(Math.floor(limit / width)) + "a".repeat(limit % width);
    const oversized = valid + "a";
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { file, drafts, action, save } = await setup("original");
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(input, { target: { value: valid } });
    expect(save.disabled).toBe(false);
    fireEvent.change(input, { target: { value: oversized } });
    expect(save.disabled).toBe(true);
    const error = screen.getByRole("alert");
    expect(error.textContent).toBe(
      "The resolved text exceeds the 2 MiB UTF-8 limit. Shorten it before saving; your draft is kept.",
    );
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(error.id);
    expect(drafts.get(file.id)?.result === oversized).toBe(true);
    fireEvent.click(save);
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Copy result" }));
    await screen.findByText("Copied");
    expect(writeText.mock.calls[0][0] === oversized).toBe(true);
    fireEvent.change(input, { target: { value: valid } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(action).toHaveBeenCalledOnce();
    expect(action.mock.calls[0][0].text === valid).toBe(true);
    expect(action.mock.calls[0][0].token).toBe("conflict-state");
    expect(git.conflict).toHaveBeenCalledOnce();
  },
);

it("explains NUL characters without discarding or preventing copying of the draft", async () => {
  const invalid = "my\0unsaved resolution";
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { file, drafts, action, save } = await setup("original");
  const input = screen.getByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(input, { target: { value: invalid } });
  expect(save.disabled).toBe(true);
  const error = screen.getByRole("alert");
  expect(error.textContent).toBe(
    "Remove NUL characters from the resolved text before saving. Your draft is kept.",
  );
  expect(input.getAttribute("aria-describedby")).toBe(error.id);
  expect(drafts.get(file.id)?.result).toBe(invalid);
  fireEvent.click(save);
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Copy result" }));
  await screen.findByText("Copied");
  expect(writeText).toHaveBeenCalledExactlyOnceWith(invalid);
  fireEvent.change(input, { target: { value: "my unsaved resolution" } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  expect(action).toHaveBeenCalledExactlyOnceWith({
    kind: "resolveConflict",
    id: file.id,
    token: "conflict-state",
    text: "my unsaved resolution",
  });
  expect(git.conflict).toHaveBeenCalledOnce();
});

it.each(["same", "stale", "read failure", "busy"])(
  "keeps validation and %s guards after repairing a restored invalid draft",
  async (state) => {
    const { props, drafts, file, action, unmount } = await setup("original");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "draft\0text" } });
    const saved = drafts.get(file.id)!;
    unmount();
    const validation = deferred<Conflict>();
    vi.mocked(git.conflict).mockReturnValueOnce(validation.promise);
    const { rerender } = render(<ConflictView {...props} />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save and stage" });
    expect(input.value).toBe("draft\0text");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(input, { target: { value: "repaired resolution" } });
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(save.disabled).toBe(true);
    rerender(<ConflictView {...props} busy={state === "busy"} />);
    await act(async () => {
      if (state === "read failure") validation.reject({ key: "gitOutput", detail: "Read failed" });
      else
        validation.resolve({
          ...saved.conflict,
          token: state === "stale" ? "changed-on-disk" : saved.conflict.token,
        });
    });
    expect(input.value).toBe("repaired resolution");
    expect(drafts.get(file.id)?.result).toBe("repaired resolution");
    expect(drafts.get(file.id)?.conflict.token).toBe("conflict-state");
    expect(save.disabled).toBe(state !== "same");
    if (state === "stale") expect(screen.getByText(/The file changed outside/)).toBeTruthy();
    if (state === "read failure") expect(screen.getByRole("alert").textContent).toBe("Read failed");
    if (state === "busy") {
      rerender(<ConflictView {...props} />);
      expect(save.disabled).toBe(false);
    }
    expect(action).not.toHaveBeenCalled();
    expect(git.conflict).toHaveBeenCalledTimes(2);
  },
);

it("copies the current conflict result verbatim without resolving markers or invoking Git", async () => {
  const result = "prefix\r\n<<<<<<< HEAD\r\ncurrent\r\n=======\r\nincoming\r\n>>>>>>> topic\r\n";
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { save, action } = await setup(result);
  const input = screen.getByRole<HTMLTextAreaElement>("textbox");
  input.setSelectionRange(4, 8);
  input.scrollTop = 90;
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Copy result" }));
  expect(writeText).toHaveBeenCalledWith(result);
  await screen.findByText("Copied");
  expect(input.selectionStart).toBe(4);
  expect(input.selectionEnd).toBe(8);
  expect(input.scrollTop).toBe(90);
  expect(input.value).toBe(result.replaceAll("\r\n", "\n"));
  expect(save.disabled).toBe(true);
  expect(git.conflict).toHaveBeenCalledTimes(1);
  expect(action).not.toHaveBeenCalled();
});

it("retries conflict copying and ignores superseded clipboard feedback without blocking saving", async () => {
  const superseded = deferred<void>();
  const pending = deferred<void>();
  const writeText = vi
    .fn<Clipboard["writeText"]>()
    .mockRejectedValueOnce(new Error("clipboard denied"))
    .mockReturnValueOnce(superseded.promise)
    .mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(pending.promise);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { save, action } = await setup("one\r\ntwo\r\n");
  const copy = screen.getByRole("button", { name: "Copy result" });
  fireEvent.click(copy);
  expect((await screen.findByRole("alert")).textContent).toContain("clipboard denied");
  expect(save.disabled).toBe(false);
  fireEvent.click(copy);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(copy);
  await screen.findByText("Copied");
  await act(async () => superseded.reject(new Error("older failure")));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Copied")).toBeTruthy();
  fireEvent.click(copy);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "one\ntwo edited\n" } });
  await act(async () => pending.resolve());
  expect(screen.queryByText("Copied")).toBeNull();
  fireEvent.click(copy);
  expect(writeText).toHaveBeenLastCalledWith("one\r\ntwo edited\r\n");
  await screen.findByText("Copied");
  expect(save.disabled).toBe(false);
  expect(action).not.toHaveBeenCalled();
  expect(git.conflict).toHaveBeenCalledTimes(1);
});

it.each(["stale", "read failure", "busy"])(
  "copies a preserved conflict draft while saving is blocked by %s",
  async (reason) => {
    const conflict = {
      base: null,
      current: null,
      incoming: null,
      result: "original",
      token: "old",
      markerSize: 7,
    };
    const saved = { path: "first.txt", conflict, result: "edited\r\nmixed\nlast" };
    const drafts: ConflictDrafts = new Map([["first", saved]]);
    const read = vi.spyOn(git, "conflict");
    if (reason === "read failure")
      read.mockRejectedValue({ key: "gitOutput", detail: "validation failed" });
    else read.mockResolvedValue({ ...conflict, token: reason === "stale" ? "new" : "old" });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const action = vi.fn();
    const notify = vi.fn();
    render(
      <ConflictView
        path="/repo"
        file={{ ...fileChange("first"), conflict: true }}
        busy={reason === "busy"}
        action={action}
        onEditor={vi.fn()}
        onTools={vi.fn()}
        drafts={drafts}
        onDraftChange={notify}
      />,
    );
    await act(async () => {});
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save and stage" }).disabled).toBe(
      true,
    );
    if (reason !== "busy") expect(screen.getByRole("alert")).toBeTruthy();
    const copy = screen.getByRole<HTMLButtonElement>("button", { name: "Copy result" });
    expect(copy.disabled).toBe(false);
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledWith(saved.result);
    await screen.findByText("Copied");
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("edited\nmixed\nlast");
    expect(drafts.get("first")).toBe(saved);
    expect(notify).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  },
);

it("ignores a pending clipboard reply after reloading the conflict", async () => {
  const pending = deferred<void>();
  const writeText = vi
    .fn<Clipboard["writeText"]>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  await setup("before reload\n");
  fireEvent.click(screen.getByRole("button", { name: "Copy result" }));
  vi.mocked(git.conflict).mockResolvedValue({
    base: null,
    current: null,
    incoming: null,
    result: "after reload\r\n",
    token: "new",
    markerSize: 7,
  });
  fireEvent.click(screen.getByRole("button", { name: "Reload file" }));
  await waitFor(() =>
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("after reload\n"),
  );
  await act(async () => pending.reject(new Error("obsolete clipboard failure")));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("Copied")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Copy result" }));
  await screen.findByText("Copied");
  expect(writeText).toHaveBeenLastCalledWith("after reload\r\n");
});

it("saves a resolved Markdown conflict without deleting its heading underline", async () => {
  const { action, file, save } = await setup(
    "Title\n=======\n<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n",
  );
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Accept current" }));
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  expect(action).toHaveBeenCalledWith({
    kind: "resolveConflict",
    id: file.id,
    token: "conflict-state",
    text: "Title\n=======\ncurrent\n",
  });
});

it.each(
  [
    {
      boundary: "before the chosen side",
      prefix: "before\r",
      chosen: "\nchosen\n",
      suffix: "after\r\n",
      expected: "before\r\n\nchosen\nafter\r\n",
    },
    {
      boundary: "after the chosen side",
      prefix: "before\n",
      chosen: "chosen\r",
      suffix: "\nafter\r\n",
      expected: "before\nchosen\r\n\nafter\r\n",
    },
    {
      boundary: "on both sides",
      prefix: "before\r",
      chosen: "\nchosen\r",
      suffix: "\nafter\n",
      expected: "before\r\n\nchosen\r\n\nafter\n",
    },
    {
      boundary: "around an empty chosen side",
      prefix: "before\r",
      chosen: "",
      suffix: "\nafter\n",
      expected: "before\r\n\nafter\n",
    },
  ].flatMap((test) => ["current", "incoming"].map((side) => ({ ...test, side }))),
)(
  "preserves separate CR/LF breaks $boundary when accepting $side and undoing",
  async ({ prefix, chosen, suffix, expected, side }) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const current = side === "current" ? chosen : "other current\n";
    const incoming = side === "incoming" ? chosen : "other incoming\n";
    const original = `${prefix}<<<<<<< HEAD\n${current}||||||| base\nbase\n=======\n${incoming}>>>>>>> topic\n${suffix}`;
    const { drafts, file, action, save } = await setup(original);
    const label = side === "current" ? "Accept current" : "Accept incoming";
    fireEvent.click(screen.getByRole("button", { name: label }));
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(input.value).toBe(expected.replace(/\r\n?/g, "\n"));
    expect(drafts.get(file.id)?.result).toBe(expected);
    expect(drafts.get(file.id)?.undoChoice).toBe(original);
    expect(document.activeElement === input).toBe(true);
    expect(save.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Copy result" }));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(expected);

    fireEvent.click(screen.getByRole("button", { name: "Undo last choice" }));
    expect(input.value).toBe(original.replace(/\r\n?/g, "\n"));
    expect(drafts.size).toBe(0);
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Copy result" }));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenLastCalledWith(original);
    fireEvent.click(screen.getByRole("button", { name: label }));
    fireEvent.click(save);
    expect(action).toHaveBeenCalledExactlyOnceWith({
      kind: "resolveConflict",
      id: file.id,
      token: "conflict-state",
      text: expected,
    });
    expect(git.conflict).toHaveBeenCalledOnce();
  },
);

it.each([
  [
    "mixed endings",
    "one\r\ntwo\nthree\r\n",
    "one\ntwo edited\nthree\n",
    "one\r\ntwo edited\nthree\r\n",
  ],
  ["CRLF", "one\r\ntwo\r\n", "one\ntwo\nthree\n", "one\r\ntwo\r\nthree\r\n"],
  ["CR", "one\rtwo\r", "one\ntwo edited\n", "one\rtwo edited\r"],
  ["joining lines", "one\r\ntwo\nthree\r\n", "onetwo\nthree\n", "onetwo\nthree\r\n"],
  ["splitting a line", "one\r\ntwo\nthree\r\n", "one\ntw\no\nthree\n", "one\r\ntw\no\nthree\r\n"],
  [
    "pasting lines",
    "one\r\ntwo\nthree\r\n",
    "one\nreplacement\nother\nthree\n",
    "one\r\nreplacement\nother\nthree\r\n",
  ],
  ["unchanged text", "one\r\ntwo\nthree\r\n", "one\ntwo\nthree\n", "one\r\ntwo\nthree\r\n"],
])(
  "preserves untouched conflict line endings when editing %s",
  async (_case, original, edited, expected) => {
    const { action, save } = await setup(original);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(input.value).toBe(original.replace(/\r\n?/g, "\n"));
    fireEvent.change(input, { target: { value: edited } });
    expect(input.value).toBe(edited);
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(action).toHaveBeenCalledWith(expect.objectContaining({ text: expected }));
  },
);

it.each([3, 5, 32])("recognizes and resolves configured %i-character markers", async (size) => {
  const current = "<".repeat(size),
    separator = "=".repeat(size),
    incoming = ">".repeat(size);
  const prefix = size > 7 ? "<<<<<<< documented example\n" : "";
  const { action, save } = await setup(
    `${prefix}${current} HEAD\ncurrent\n${separator}\nincoming\n${incoming} topic\n`,
    size,
  );
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Accept current" }));
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  expect(action).toHaveBeenCalledWith(expect.objectContaining({ text: `${prefix}current\n` }));
});

it.each(["\r\n", "\r"])(
  "retains the original line ending after clearing the editor (%j)",
  async (ending) => {
    const { action, save } = await setup(`one${ending}two${ending}`);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.change(input, { target: { value: "new text" } });
    fireEvent.change(input, { target: { value: "new text\nsecond line\n" } });
    fireEvent.click(save);
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({ text: `new text${ending}second line${ending}` }),
    );
  },
);

it.each(
  [
    ["CR", "\r"],
    ["CRLF", "\r\n"],
    ["LF", "\n"],
  ].flatMap(([format, ending]) =>
    ["current", "incoming"].map((side) => ({ format, ending, side })),
  ),
)(
  "accepts the $side side of a $format-delimited conflict without adding blank lines",
  async ({ ending, side }) => {
    const { action, save } = await setup(
      [
        "prefix",
        "<<<<<<< HEAD",
        "current",
        "||||||| base",
        "base",
        "=======",
        "incoming",
        ">>>>>>> topic",
        "suffix",
        "",
      ].join(ending),
    );
    expect(save.disabled).toBe(true);
    fireEvent.click(
      screen.getByRole("button", {
        name: side === "current" ? "Accept current" : "Accept incoming",
      }),
    );
    expect(save.disabled).toBe(false);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
      `prefix\n${side}\nsuffix\n`,
    );
    fireEvent.click(save);
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({ text: `prefix${ending}${side}${ending}suffix${ending}` }),
    );
    expect(git.conflict).toHaveBeenCalledTimes(1);
  },
);

it.each(["\u2028", "\u2029"])(
  "does not treat Unicode separator %j as a conflict marker boundary",
  async (separator) => {
    const text = ["before", "<<<<<<<", "current", "=======", "incoming", ">>>>>>>", "after"].join(
      separator,
    );
    const { action, save, drafts } = await setup(text);
    expect(screen.queryByRole("button", { name: "Accept current" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept incoming" })).toBeNull();
    expect(save.disabled).toBe(false);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(text);
    expect(drafts.size).toBe(0);
    fireEvent.click(save);
    expect(action).toHaveBeenCalledWith(expect.objectContaining({ text }));
  },
);

it.each(
  ["\u2028", "\u2029"].flatMap((separator) =>
    ["current", "incoming"].map((side) => ({ separator, side })),
  ),
)(
  "preserves Unicode separator $separator and inline markers when accepting the $side side",
  async ({ separator, side }) => {
    const current = `left${separator}=======${separator}literal\n`;
    const incoming = `right${separator}>>>>>>>${separator}literal\n`;
    const { action, save } = await setup(
      `before\n<<<<<<< branch${separator}label\n${current}=======\n${incoming}>>>>>>> branch${separator}label\nafter\n`,
    );
    expect(save.disabled).toBe(true);
    const accept = screen.queryByRole("button", {
      name: side === "current" ? "Accept current" : "Accept incoming",
    });
    expect(accept !== null).toBe(true);
    fireEvent.click(accept!);
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({
        text: `before\n${side === "current" ? current : incoming}after\n`,
      }),
    );
    expect(git.conflict).toHaveBeenCalledTimes(1);
  },
);

it.each(["\u2028", "\u2029"])(
  "does not treat Unicode separator %j as the end of an unlabeled marker",
  async (separator) => {
    const text = ["<<<<<<<", "|||||||", ">>>>>>>"]
      .map((marker) => `${marker}${separator}literal`)
      .join("\n");
    const { action, save } = await setup(text);
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(action).toHaveBeenCalledWith(expect.objectContaining({ text }));
  },
);

it.each(["current", "incoming"] as const)(
  "accepts an empty current section or its %s alternative at the end of the file",
  async (side) => {
    const { action, save } = await setup("prefix\r\n<<<<<<<\r\n=======\r\nincoming\r\n>>>>>>>");
    fireEvent.click(
      screen.getByRole("button", {
        name: side === "current" ? "Accept current" : "Accept incoming",
      }),
    );
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({
        text: side === "current" ? "prefix\r\n" : "prefix\r\nincoming\r\n",
      }),
    );
  },
);

it.each(["current", "incoming"] as const)(
  "preserves mixed line endings when accepting the %s side",
  async (side) => {
    const current = "current one\r\ncurrent two\n";
    const incoming = "incoming one\rincoming two\r\n";
    const { action, save } = await setup(
      `before\r\n<<<<<<< HEAD\r${current}||||||| base\r\nbase\n=======\n${incoming}>>>>>>> topic\rafter\n`,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: side === "current" ? "Accept current" : "Accept incoming",
      }),
    );
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({
        text: `before\r\n${side === "current" ? current : incoming}after\n`,
      }),
    );
    expect(git.conflict).toHaveBeenCalledTimes(1);
  },
);

it.each([
  {
    name: "cut the first repeated CRLF line",
    original: "same\r\nsame\n",
    input: "same\n",
    caret: 0,
    inputType: "deleteByCut",
    expected: "same\n",
  },
  {
    name: "backspace the second repeated line",
    original: "same\r\nsame\n",
    input: "same\n",
    caret: 5,
    inputType: "deleteContentBackward",
    expected: "same\r\n",
  },
  {
    name: "delete the first repeated CR line",
    original: "same\rsame\n",
    input: "same\n",
    caret: 0,
    inputType: "deleteContentForward",
    expected: "same\n",
  },
  {
    name: "cut the first blank line",
    original: "\r\n\nsuffix\r",
    input: "\nsuffix\n",
    caret: 0,
    inputType: "deleteByCut",
    expected: "\nsuffix\r",
  },
  {
    name: "paste a repeated line at the start",
    original: "same\r\nsame\n",
    input: "same\nsame\nsame\n",
    caret: 5,
    inputType: "insertFromPaste",
    expected: "same\r\nsame\r\nsame\n",
  },
  {
    name: "insert a repeated blank line at the start",
    original: "\r\n\nsuffix\r",
    input: "\n\n\nsuffix\n",
    caret: 1,
    inputType: "insertLineBreak",
    expected: "\r\n\r\n\nsuffix\r",
  },
  {
    name: "delete a repeated line containing a surrogate pair",
    original: "😀\r\n😀\n",
    input: "😀\n",
    caret: 0,
    inputType: "deleteContentForward",
    expected: "😀\n",
  },
  {
    name: "insert a blank line after a lone CR",
    original: "one\rtwo\nthree\r\n",
    input: "one\n\ntwo\nthree\n",
    caret: 5,
    inputType: "insertLineBreak",
    expected: "one\r\n\ntwo\nthree\r\n",
  },
  {
    name: "delete text between a CR and an LF",
    original: "one\rmiddle\nlast\r",
    input: "one\n\nlast\n",
    caret: 4,
    inputType: "deleteByCut",
    expected: "one\r\n\nlast\r",
  },
  {
    name: "replace text with a CR ending before an LF",
    original: "one\nremove\rmore\nlast\r",
    input: "one\nnew\n\nlast\n",
    caret: 8,
    inputType: "insertFromPaste",
    expected: "one\nnew\r\n\nlast\r",
  },
])("preserves conflict text and line breaks when the user chooses to $name", async (edit) => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { action, save, drafts, file, props } = await setup(edit.original);
  const input = screen.getByRole<HTMLTextAreaElement>("textbox");
  input.focus();
  fireEvent.input(input, {
    target: { value: edit.input, selectionStart: edit.caret, selectionEnd: edit.caret },
    inputType: edit.inputType,
  });
  expect(input.value).toBe(edit.input);
  expect(drafts.get(file.id)?.result).toBe(edit.expected);
  expect(props.onDraftChange).toHaveBeenCalledOnce();
  expect(input.selectionStart).toBe(edit.caret);
  expect(save.disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Copy result" }));
  await screen.findByText("Copied");
  expect(writeText).toHaveBeenCalledExactlyOnceWith(edit.expected);
  fireEvent.click(save);
  expect(action).toHaveBeenCalledExactlyOnceWith({
    kind: "resolveConflict",
    id: file.id,
    token: "conflict-state",
    text: edit.expected,
  });
  expect(git.conflict).toHaveBeenCalledOnce();
});

it("preserves mixed endings across repeated edits and restored drafts", async () => {
  const drafts: ConflictDrafts = new Map();
  const original = "one\r\ntwo\nthree\r\n";
  const conflict = {
    base: null,
    current: original,
    incoming: null,
    result: original,
    token: "same",
    markerSize: 7,
  };
  vi.spyOn(git, "conflict").mockResolvedValue(conflict);
  const props = {
    path: "/repo",
    file: { ...fileChange("mixed"), conflict: true },
    busy: false,
    action: vi.fn(),
    onEditor: vi.fn(),
    onTools: vi.fn(),
    drafts,
  };
  const first = render(<ConflictView {...props} />);
  fireEvent.change(await screen.findByRole("textbox"), {
    target: { value: "one\ntw\no\nthree\n" },
  });
  expect(drafts.get("mixed")?.result).toBe("one\r\ntw\no\nthree\r\n");
  first.unmount();
  render(<ConflictView {...props} />);
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save and stage" }).disabled).toBe(
      false,
    ),
  );
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "one\ntw\no edited\nthree\n" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save and stage" }));
  expect(props.action).toHaveBeenCalledWith({
    kind: "resolveConflict",
    id: "mixed",
    token: "same",
    text: "one\r\ntw\no edited\nthree\r\n",
  });
});

it("keeps Markdown underlines inside a diff3 side when accepting it", async () => {
  const { action, save } = await setup(
    "<<<<<<< HEAD\r\nTitle\r\n============\r\ncurrent\r\n||||||| base\r\nold\r\n=======\r\nincoming\r\n>>>>>>> topic\r\n",
  );
  fireEvent.click(screen.getByRole("button", { name: "Accept current" }));
  fireEvent.click(save);
  expect(action).toHaveBeenCalledWith(
    expect.objectContaining({ text: "Title\r\n============\r\ncurrent\r\n" }),
  );
});

it("keeps the outer conflict when a side contains a wider opening marker", async () => {
  const { action, save } = await setup(
    "<<<<<<< HEAD\ncurrent\n=======\n<<<<<<<< example from a patch\nincoming\n>>>>>>> topic\n",
  );
  fireEvent.click(screen.getByRole("button", { name: "Accept current" }));
  fireEvent.click(save);
  expect(action).toHaveBeenCalledWith(expect.objectContaining({ text: "current\n" }));
});

it("recognizes a complete conflict after a standalone wider marker", async () => {
  await setup(
    "<<<<<<<< documented example\n<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n",
  );
  expect(screen.getByRole("button", { name: "Accept incoming" })).toBeTruthy();
});

it.each([
  "<<<<<<< HEAD\nTitle\n=======\ncurrent\n=======\nincoming\n>>>>>>> topic\n",
  "<<<<<<< HEAD\n<<<<<<<< example\na\n========\nb\n>>>>>>>> end\n=======\nincoming\n>>>>>>> topic\n",
  "<<<<<<< HEAD\ncurrent\n||||||| heading\ntext\n||||||| base\nbase\n=======\nincoming\n>>>>>>> topic\n",
])("leaves an ambiguous conflict for manual resolution", async (text) => {
  const { save } = await setup(text);
  expect(screen.queryByRole("button", { name: "Accept incoming" })).toBeNull();
  expect(save.disabled).toBe(true);
});

it.each([
  "<<<<<<< HEAD\ncurrent\n=======\nincoming\n",
  "current\n=======\nincoming\n>>>>>>> topic\n",
  "||||||| base\nbase\n=======\nincoming\n",
  `${"<".repeat(32)} HEAD\r\ncurrent\r\n`,
])("blocks saving while conflict markers remain: %s", async (text) => {
  const { action, save } = await setup("Title\n=======\nresolved\n");
  expect(save.disabled).toBe(false);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
  await waitFor(() => expect(save.disabled).toBe(true));
  fireEvent.click(save);
  expect(action).not.toHaveBeenCalled();
});

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});

it("retains edits when changing files and requires confirmation before reloading", async () => {
  const drafts: ConflictDrafts = new Map();
  const disk = {
    base: "base",
    current: "current",
    incoming: "incoming",
    result: "disk",
    token: "same",
    markerSize: 7,
  };
  const read = vi.spyOn(git, "conflict").mockResolvedValue(disk);
  const notify = vi.fn();
  const props = {
    path: "/repo",
    file: { ...fileChange("first"), conflict: true },
    busy: false,
    action: vi.fn(),
    onEditor: vi.fn(),
    onTools: vi.fn(),
    drafts,
    onDraftChange: notify,
  };
  const view = render(<ConflictView key="first" {...props} />);
  fireEvent.change(await screen.findByRole("textbox"), { target: { value: "my resolution" } });
  expect(drafts.get("first")?.result).toBe("my resolution");
  view.rerender(<ConflictView key="second" {...props} file={{ ...props.file, id: "second" }} />);
  await screen.findByRole("textbox");
  view.rerender(<ConflictView key="first" {...props} />);
  await waitFor(() =>
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("my resolution"),
  );
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save and stage" }).disabled).toBe(
      false,
    ),
  );
  const reads = read.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Reload file" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(read).toHaveBeenCalledTimes(reads);
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("my resolution");
  fireEvent.click(screen.getByRole("button", { name: "Reload file" }));
  const dialog = screen.getByRole("dialog");
  fireEvent.click(
    Array.from(dialog.querySelectorAll("button")).find(
      (button) => button.textContent === "Reload file",
    )!,
  );
  await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("disk"));
  expect(drafts.size).toBe(0);
  expect(notify).toHaveBeenCalled();
});

it("preserves a stale draft and blocks saving against changed disk content", async () => {
  const old = {
    base: null,
    current: "current",
    incoming: "incoming",
    result: "old",
    token: "old-token",
    markerSize: 7,
  };
  const drafts: ConflictDrafts = new Map([
    ["first", { path: "first", conflict: old, result: "my resolution" }],
  ]);
  vi.spyOn(git, "conflict").mockResolvedValue({
    ...old,
    token: "new-token",
    result: "external change",
  });
  render(
    <ConflictView
      path="/repo"
      file={{ ...fileChange("first"), conflict: true }}
      busy={false}
      action={vi.fn()}
      onEditor={vi.fn()}
      onTools={vi.fn()}
      drafts={drafts}
    />,
  );
  await screen.findByText(/The file changed outside/);
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("my resolution");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save and stage" }).disabled).toBe(
    true,
  );
  expect(drafts.get("first")?.conflict.token).toBe("old-token");
});
