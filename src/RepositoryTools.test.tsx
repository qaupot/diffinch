import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import RepositoryTools from "./RepositoryTools";
import { git, type RepositoryInspectionResult } from "./lib/git";
import type { RepositoryToolKind, RepositoryToolState } from "./lib/repository-tools";
import { deferred, snapshot } from "./test/fixtures";

function state(kind: RepositoryToolKind, path = "vendor/original"): RepositoryToolState {
  if (kind === "submodules")
    return {
      kind,
      items: [
        {
          name: path,
          path,
          url: "https://example.invalid/library",
          branch: "main",
          expected: "a".repeat(40),
          head: "a".repeat(40),
          dirty: false,
          conflict: false,
        },
      ],
    };
  if (kind === "subtrees")
    return {
      kind,
      available: true,
      items: [{ prefix: path, remote: "origin", branch: "main", squash: true }],
    };
  return {
    kind,
    available: true,
    version: "git-lfs/test",
    patterns: "*.psd",
    files: [{ name: path, oid: "a".repeat(64), size: 10, downloaded: true, checkout: false }],
  };
}

function setup(kind: RepositoryToolKind = "submodules", ready = true) {
  const first = deferred<RepositoryInspectionResult>();
  const queue = [first];
  const inspect = vi
    .spyOn(git, "inspectRepository")
    .mockImplementation((_path, request, _id, progress) => {
      if (ready) progress(0);
      return (
        queue.shift()?.promise ??
        Promise.resolve({
          kind: "tools",
          data: state(request.kind === "tools" ? request.tool : kind),
        })
      );
    });
  const legacy = vi.spyOn(git, "repositoryTools").mockImplementation(() => new Promise(() => {}));
  const cancel = vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
  const props: ComponentProps<typeof RepositoryTools> = {
    kind,
    repo: snapshot(),
    active: true,
    busy: false,
    revision: 0,
    onAction: vi.fn().mockResolvedValue(undefined),
    onOpen: vi.fn(),
    onConfirmPush: vi.fn(),
  };
  return {
    ...render(<RepositoryTools {...props} />),
    props,
    first,
    queue,
    inspect,
    legacy,
    cancel,
  };
}

it.each(["submodules", "subtrees", "lfs"] as const)(
  "cancels a pending %s inspection and retries through the cancellable reader",
  async (kind) => {
    const { first, queue, inspect, cancel, legacy, props } = setup(kind);
    const button = screen.queryByRole<HTMLButtonElement>("button", { name: "Cancel" });
    expect(button !== null).toBe(true);
    expect(button!.disabled).toBe(false);
    expect(inspect.mock.calls[0].slice(0, 2)).toEqual([
      props.repo.path,
      { kind: "tools", tool: kind },
    ]);
    fireEvent.click(button!);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(inspect.mock.calls[0][2]);
    expect(button!.disabled).toBe(true);
    await act(async () => first.reject({ key: "operationInterrupted" }));
    expect(screen.getByRole("alert").textContent).toContain("Operation stopped");
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    const retry = deferred<RepositoryInspectionResult>();
    queue.push(retry);
    fireEvent.click(screen.getByRole("button", { name: /Refresh/ }));
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => retry.resolve({ kind: "tools", data: state(kind) }));
    expect(screen.getByText("vendor/original")).toBeTruthy();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(legacy).not.toHaveBeenCalled();
    expect(props.onAction).not.toHaveBeenCalled();
  },
);

it("retains form drafts through refresh errors and blocks submissions until retry succeeds", async () => {
  const { first, queue, inspect, props } = setup();
  await act(async () => first.resolve({ kind: "tools", data: state("submodules") }));
  const url = screen.getByRole<HTMLInputElement>("textbox", { name: "Repository URL" });
  const path = screen.getByRole<HTMLInputElement>("textbox", {
    name: "Path inside this repository",
  });
  const branch = screen.getByRole<HTMLInputElement>("textbox", { name: "Branch (optional)" });
  fireEvent.change(url, { target: { value: "https://example.invalid/new" } });
  fireEvent.change(path, { target: { value: "vendor/new" } });
  fireEvent.change(branch, { target: { value: "draft" } });
  const button = screen.getByRole("button", { name: "Add submodule" });
  const form = button.closest("form")!;
  const refresh = deferred<RepositoryInspectionResult>();
  queue.push(refresh);
  fireEvent.click(screen.getByRole("button", { name: /Refresh/ }));
  expect(screen.getByText("vendor/original")).toBeTruthy();
  expect(button.matches(":disabled")).toBe(true);
  fireEvent.submit(form);
  expect(props.onAction).not.toHaveBeenCalled();
  await act(async () => refresh.reject({ key: "gitOutput", detail: "Read failed" }));
  expect(screen.getByRole("alert").textContent).toBe("Read failed");
  expect(button.matches(":disabled")).toBe(true);
  fireEvent.submit(form);
  expect(props.onAction).not.toHaveBeenCalled();
  const retry = deferred<RepositoryInspectionResult>();
  queue.push(retry);
  fireEvent.click(screen.getByRole("button", { name: /Refresh/ }));
  await act(async () =>
    retry.resolve({ kind: "tools", data: state("submodules", "vendor/updated") }),
  );
  expect(screen.getByText("vendor/updated")).toBeTruthy();
  expect(url.value).toBe("https://example.invalid/new");
  expect(path.value).toBe("vendor/new");
  expect(branch.value).toBe("draft");
  expect(button.matches(":disabled")).toBe(false);
  fireEvent.submit(form);
  expect(props.onAction).toHaveBeenCalledExactlyOnceWith({
    kind: "repositoryTool",
    action: { kind: "addSubmodule", url: url.value, path: path.value, branch: branch.value },
  });
  expect(inspect).toHaveBeenCalledTimes(3);
});

it("keeps the read pending when cancellation fails, then accepts its eventual result", async () => {
  const { first, cancel, inspect } = setup();
  cancel.mockRejectedValueOnce({ key: "gitOutput", detail: "Cancel failed" });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await act(async () => {});
  expect(screen.getByRole("alert").textContent).toBe("Cancel failed");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /Refresh/ }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(false);
  await act(async () => first.resolve({ kind: "tools", data: state("submodules") }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("vendor/original")).toBeTruthy();
  expect(inspect).toHaveBeenCalledOnce();
});

it.each(["subtrees", "lfs"] as const)(
  "keeps %s form input while cancelling refresh and gates submission until a successful retry",
  async (kind) => {
    const { first, queue, props } = setup(kind);
    await act(async () => first.resolve({ kind: "tools", data: state(kind) }));
    if (kind === "subtrees") {
      fireEvent.click(screen.getByRole("button", { name: /vendor\/original/ }));
      fireEvent.change(screen.getByRole("combobox", { name: "Subtree operation" }), {
        target: { value: "push" },
      });
    }
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: kind === "subtrees" ? "Path inside this repository" : "File pattern",
    });
    fireEvent.change(input, {
      target: { value: kind === "subtrees" ? "vendor/draft" : "*.draft" },
    });
    const button = screen.getByRole("button", {
      name: kind === "subtrees" ? "Push subtree" : "Track pattern",
    });
    const form = button.closest("form")!;
    const refresh = deferred<RepositoryInspectionResult>();
    queue.push(refresh);
    fireEvent.click(screen.getByRole("button", { name: /Refresh/ }));
    fireEvent.submit(form);
    expect(props.onAction).not.toHaveBeenCalled();
    expect(props.onConfirmPush).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => refresh.reject({ key: "operationInterrupted" }));
    expect(screen.getByRole("alert").textContent).toContain("Operation stopped");
    expect(button.matches(":disabled")).toBe(true);
    fireEvent.submit(form);
    expect(props.onAction).not.toHaveBeenCalled();
    expect(props.onConfirmPush).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Refresh/ }));
    await act(async () => {});
    expect(input.value).toBe(kind === "subtrees" ? "vendor/draft" : "*.draft");
    expect(button.matches(":disabled")).toBe(false);
    fireEvent.submit(form);
    if (kind === "subtrees") {
      expect(props.onConfirmPush).toHaveBeenCalledExactlyOnceWith(
        {
          kind: "subtree",
          operation: "push",
          prefix: "vendor/draft",
          remote: "origin",
          branch: "main",
          squash: true,
        },
        "vendor/draft",
        "origin",
        "main",
      );
      expect(props.onAction).not.toHaveBeenCalled();
    } else {
      expect(props.onAction).toHaveBeenCalledExactlyOnceWith({
        kind: "repositoryTool",
        action: { kind: "lfsTrack", pattern: "*.draft", untrack: false },
      });
      expect(props.onConfirmPush).not.toHaveBeenCalled();
    }
  },
);

it.each(["inactive", "busy", "kind", "path", "revision", "unmount"] as const)(
  "cancels obsolete tool reads on %s and ignores their late results",
  async (change) => {
    const { first, queue, inspect, props, rerender, unmount, cancel } = setup();
    const latest = deferred<RepositoryInspectionResult>();
    queue.push(latest);
    const next = {
      ...props,
      kind: change === "kind" ? ("lfs" as const) : props.kind,
      repo: change === "path" ? snapshot("/other") : props.repo,
      revision: change === "revision" ? 1 : 0,
    };
    if (change === "unmount") unmount();
    else {
      rerender(
        <RepositoryTools {...next} active={change !== "inactive"} busy={change === "busy"} />,
      );
      if (change === "inactive" || change === "busy") {
        expect(inspect).toHaveBeenCalledOnce();
        rerender(<RepositoryTools {...next} />);
      }
    }
    expect(cancel).toHaveBeenCalledWith(inspect.mock.calls[0][2]);
    if (change !== "unmount") {
      await act(async () =>
        latest.resolve({ kind: "tools", data: state(next.kind, "vendor/latest") }),
      );
      expect(screen.getByText("vendor/latest")).toBeTruthy();
    }
    await act(async () =>
      first.resolve({ kind: "tools", data: state("submodules", "vendor/obsolete") }),
    );
    expect(screen.queryByText("vendor/obsolete")).toBeNull();
    expect(props.onAction).not.toHaveBeenCalled();
    expect(props.onOpen).not.toHaveBeenCalled();
  },
);

it("cancels a read whose ready notification arrives after unmount", async () => {
  const { first, inspect, cancel, unmount } = setup("lfs", false);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(true);
  unmount();
  expect(cancel).not.toHaveBeenCalled();
  act(() => inspect.mock.calls[0][3](0));
  expect(cancel).toHaveBeenCalledExactlyOnceWith(inspect.mock.calls[0][2]);
  await act(async () => first.reject({ key: "operationInterrupted" }));
});
