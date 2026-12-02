import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";
import type { RebasePlan } from "../lib/git";
import { deferred } from "../test/fixtures";
import InteractiveRebase from "./InteractiveRebase";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});

const plan: RebasePlan = {
  branch: "main",
  head: "c".repeat(40),
  base: "d".repeat(40),
  fromRoot: false,
  commits: ["a", "b", "c"].map((letter) => ({
    id: letter.repeat(40),
    shortId: letter.repeat(7),
    subject: `Commit ${letter}`,
  })),
};

function setup(loadMessage: (id: string) => Promise<string>) {
  const props = {
    plan,
    baseLabel: "main~3",
    busy: false,
    error: null,
    loadMessage,
    onClose: vi.fn(),
    onSubmit: vi.fn(),
  };
  const view = render(<InteractiveRebase {...props} />);
  return { ...view, props };
}

it("retries only a failed message without losing rebase order, operations, or other drafts", async () => {
  const retry = deferred<string>();
  const load = vi
    .fn()
    .mockResolvedValueOnce("Original A\n\nBody A\n")
    .mockRejectedValueOnce({ key: "gitOutput", detail: "Read failed" })
    .mockReturnValueOnce(retry.promise);
  const { props } = setup(load);
  fireEvent.change(screen.getByLabelText("Action for aaaaaaa"), { target: { value: "reword" } });
  const a = screen.getByLabelText<HTMLTextAreaElement>("Commit message for aaaaaaa");
  await waitFor(() => expect(a.disabled).toBe(false));
  fireEvent.change(a, { target: { value: "My edited A\n\nKeep this body\n" } });
  fireEvent.change(screen.getByLabelText("Action for ccccccc"), { target: { value: "drop" } });
  fireEvent.click(screen.getByRole("button", { name: "Move bbbbbbb up" }));
  fireEvent.change(screen.getByLabelText("Action for bbbbbbb"), { target: { value: "reword" } });
  await screen.findByText("Read failed");
  const b = screen.getByLabelText<HTMLTextAreaElement>("Commit message for bbbbbbb");
  const submit = screen.getByRole<HTMLButtonElement>("button", { name: "Start rebase" });
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Retry loading message" }));
  expect(screen.queryByText("Read failed")).toBeNull();
  expect(b.disabled).toBe(true);
  expect(submit.disabled).toBe(true);
  fireEvent.submit(submit.closest("form")!);
  expect(props.onSubmit).not.toHaveBeenCalled();
  expect(load.mock.calls.map(([id]) => id)).toEqual([
    plan.commits[0].id,
    plan.commits[1].id,
    plan.commits[1].id,
  ]);
  await act(async () => retry.resolve("Original B\n\nBody B\n"));
  expect(b.value).toBe("Original B\n\nBody B\n");
  expect(a.value).toBe("My edited A\n\nKeep this body\n");
  fireEvent.click(submit);
  expect(props.onSubmit).toHaveBeenCalledWith([
    { id: plan.commits[1].id, operation: "reword", message: "Original B\n\nBody B\n" },
    { id: plan.commits[0].id, operation: "reword", message: "My edited A\n\nKeep this body\n" },
    { id: plan.commits[2].id, operation: "drop" },
  ]);
});

it("allows another retry after failure and disables it while a Git operation is running", async () => {
  const load = vi.fn().mockRejectedValue({ key: "gitOutput", detail: "Read failed" });
  const { props, rerender } = setup(load);
  fireEvent.change(screen.getByLabelText("Action for aaaaaaa"), { target: { value: "reword" } });
  const retry = await screen.findByRole<HTMLButtonElement>("button", {
    name: "Retry loading message",
  });
  rerender(<InteractiveRebase {...props} busy />);
  expect(retry.disabled).toBe(true);
  fireEvent.click(retry);
  expect(load).toHaveBeenCalledTimes(1);
  rerender(<InteractiveRebase {...props} />);
  fireEvent.click(retry);
  await screen.findByRole("button", { name: "Retry loading message" });
  expect(load).toHaveBeenCalledTimes(2);
  load.mockResolvedValueOnce("Recovered message");
  fireEvent.click(screen.getByRole("button", { name: "Retry loading message" }));
  await waitFor(() =>
    expect(screen.getByLabelText<HTMLTextAreaElement>("Commit message for aaaaaaa").value).toBe(
      "Recovered message",
    ),
  );
  expect(screen.queryByRole("button", { name: "Retry loading message" })).toBeNull();
});

it("keeps manually entered fallback text when changing operations after a read failure", async () => {
  const pending = deferred<string>();
  const load = vi.fn().mockReturnValue(pending.promise);
  setup(load);
  const operation = screen.getByLabelText("Action for aaaaaaa");
  fireEvent.change(operation, { target: { value: "reword" } });
  fireEvent.change(operation, { target: { value: "pick" } });
  fireEvent.change(operation, { target: { value: "reword" } });
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => pending.reject({ key: "gitOutput", detail: "Read failed" }));
  fireEvent.change(screen.getByLabelText("Commit message for aaaaaaa"), {
    target: { value: "My replacement message" },
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry loading message" })).toBeNull();
  fireEvent.change(operation, { target: { value: "pick" } });
  fireEvent.change(operation, { target: { value: "reword" } });
  expect(screen.getByLabelText<HTMLTextAreaElement>("Commit message for aaaaaaa").value).toBe(
    "My replacement message",
  );
  expect(load).toHaveBeenCalledTimes(1);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Start rebase" }).disabled).toBe(
    false,
  );
});
