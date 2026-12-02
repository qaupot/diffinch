import { useLayoutEffect } from "react";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { git, type Commit } from "../lib/git";
import { deferred, snapshot } from "../test/fixtures";
import { useCommitDraft } from "./CommitComposer";
import { useCommitActions } from "./useCommitActions";
import { useGitActivity } from "./useGitActivity";
import { useWorkspaceDialogs } from "./useWorkspaceDialogs";

const item: Commit = {
  id: "a".repeat(40),
  shortId: "aaaaaaa",
  parents: [],
  subject: "Selected title",
  author: "Avery",
  email: "avery@example.invalid",
  date: "2026-11-16T12:00:00Z",
};

function clipboard(deferredContent: boolean) {
  vi.stubGlobal(
    "ClipboardItem",
    deferredContent
      ? class {
          constructor(private data: Record<string, Promise<Blob>>) {}
          getType(type: string) {
            return this.data[type];
          }
        }
      : undefined,
  );
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  const write = vi.fn<Clipboard["write"]>().mockImplementation(async (items) => {
    await items[0].getType("text/plain");
  });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText, ...(deferredContent ? { write } : {}) },
  });
  return { writeText, write };
}

const cases = [
  { command: "copySha", deferredContent: false, key: "commitShaCopied" },
  { command: "copyTitle", deferredContent: false, key: "commitTitleCopied" },
  { command: "copyMessage", deferredContent: false, key: "commitMessageCopied" },
  { command: "copyMessage", deferredContent: true, key: "commitMessageCopied" },
] as const;

it.each(
  cases.flatMap((copy) =>
    ["busy", "repository", "inactive"].map((change) => ({ ...copy, change })),
  ),
)(
  "keeps a new $command after $change changes (deferred content: $deferredContent)",
  async ({ command, deferredContent, key, change }) => {
    const { writeText, write } = clipboard(deferredContent);
    const message = "원본 제목\r\n\r\n本文  \r\n\n";
    const read = vi.spyOn(git, "commitMessage").mockResolvedValue(message);
    const notice = vi.fn();
    const action = vi.fn().mockResolvedValue(undefined);
    const closeMenu = vi.fn();
    const initialProps = {
      busy: change === "busy",
      active: change !== "inactive",
      path: "/first",
      copy: false,
    };
    const { result, rerender } = renderHook(
      ({ busy, active, path, copy }) => {
        const draft = useCommitDraft(false);
        const dialogs = useWorkspaceDialogs(closeMenu);
        const activity = useGitActivity(busy, notice);
        const { commitCommand } = useCommitActions({
          active,
          repo: snapshot(path),
          activity,
          dialogs,
          draft,
          restoring: false,
          action,
          setNotice: notice,
        });
        useLayoutEffect(() => {
          if (copy) void commitCommand(command, item);
        }, [copy, commitCommand]);
        return { draft, dialogs };
      },
      { initialProps },
    );
    act(() => {
      result.current.draft.setSummary("My draft");
      result.current.draft.setDescription("Unsaved description");
    });
    rerender({
      busy: false,
      active: true,
      path: change === "repository" ? "/second" : "/first",
      copy: true,
    });
    await act(async () => {});
    expect(notice).toHaveBeenLastCalledWith({ message: { key }, error: false });
    if (deferredContent) {
      expect(write).toHaveBeenCalledOnce();
      expect(writeText).not.toHaveBeenCalled();
      const blob = await write.mock.calls[0][0][0].getType("text/plain");
      const copied = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.readAsText(blob);
      });
      expect(copied).toBe(message);
    } else {
      expect(writeText).toHaveBeenCalledExactlyOnceWith(
        command === "copyMessage" ? message : command === "copyTitle" ? item.subject : item.id,
      );
    }
    if (command === "copyMessage")
      expect(read).toHaveBeenCalledExactlyOnceWith(
        change === "repository" ? "/second" : "/first",
        item.id,
      );
    else expect(read).not.toHaveBeenCalled();
    expect(result.current.draft.summary).toBe("My draft");
    expect(result.current.draft.description).toBe("Unsaved description");
    expect(result.current.dialogs.modal).toBeNull();
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(
  [false, true].flatMap((deferredContent) =>
    ["repository", "inactive", "roundtrip"].map((change) => ({ deferredContent, change })),
  ),
)(
  "rejects a delayed message after $change before clipboard consumption (deferred content: $deferredContent)",
  async ({ deferredContent, change }) => {
    const { writeText, write } = clipboard(deferredContent);
    const pending = deferred<string>();
    vi.spyOn(git, "commitMessage").mockReturnValue(pending.promise);
    const notice = vi.fn();
    const action = vi.fn().mockResolvedValue(undefined);
    const { result, rerender } = renderHook(
      ({ path, active }) => {
        const draft = useCommitDraft(false);
        const dialogs = useWorkspaceDialogs(vi.fn());
        const activity = useGitActivity(false, notice);
        return useCommitActions({
          active,
          repo: snapshot(path),
          activity,
          dialogs,
          draft,
          restoring: false,
          action,
          setNotice: notice,
        });
      },
      { initialProps: { path: "/first", active: true } },
    );
    let copy!: Promise<void>;
    act(() => {
      copy = result.current.commitCommand("copyMessage", item);
    });
    const content = deferredContent && write.mock.calls[0][0][0].getType("text/plain");
    const rejected =
      content &&
      content.then(
        () => null,
        (error: unknown) => error,
      );
    rerender({
      path: change === "repository" ? "/second" : "/first",
      active: change === "repository",
    });
    if (change === "roundtrip") rerender({ path: "/first", active: true });
    await act(async () => {
      pending.resolve("Old repository message");
      await copy;
    });
    if (content) expect(await rejected).toMatchObject({ name: "AbortError" });
    expect(writeText).not.toHaveBeenCalled();
    expect(notice.mock.calls).toEqual([[null]]);
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(cases.flatMap((copy) => ["success", "failure"].map((outcome) => ({ ...copy, outcome }))))(
  "ignores late $command clipboard $outcome after returning to the tab (deferred content: $deferredContent)",
  async ({ command, deferredContent, outcome }) => {
    const { writeText, write } = clipboard(deferredContent);
    const pending = deferred<void>();
    if (deferredContent) write.mockReturnValueOnce(pending.promise);
    else writeText.mockReturnValueOnce(pending.promise);
    vi.spyOn(git, "commitMessage").mockResolvedValue("Title\n\nDescription");
    const notice = vi.fn();
    const action = vi.fn().mockResolvedValue(undefined);
    const { result, rerender } = renderHook(
      ({ active }) => {
        const draft = useCommitDraft(false);
        const dialogs = useWorkspaceDialogs(vi.fn());
        const activity = useGitActivity(false, notice);
        return useCommitActions({
          active,
          repo: snapshot(),
          activity,
          dialogs,
          draft,
          restoring: false,
          action,
          setNotice: notice,
        });
      },
      { initialProps: { active: true } },
    );
    let copy!: Promise<void>;
    await act(async () => {
      copy = result.current.commitCommand(command, item);
    });
    expect(deferredContent ? write : writeText).toHaveBeenCalledOnce();
    rerender({ active: false });
    rerender({ active: true });
    await act(async () => {
      if (outcome === "success") pending.resolve();
      else pending.reject(new Error("Obsolete clipboard failure"));
      await copy;
    });
    expect(notice.mock.calls).toEqual([[null]]);
    expect(action).not.toHaveBeenCalled();
  },
);
