import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import GitModal from "../dialogs/GitModal";
import { git } from "../lib/git";
import { deferred } from "../test/fixtures";
import OperationProgress, { OperationContext } from "./OperationProgress";
import { useGitActivity } from "./useGitActivity";
import ActivityView from "./ActivityView";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(() => vi.useRealTimers());

it("keeps elapsed progress and copied activity duration stable when the system clock changes", async () => {
  vi.useFakeTimers();
  const started = 1_700_000_000_000;
  const wall = vi.spyOn(Date, "now").mockReturnValue(started);
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const pending = deferred<void>();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  function Harness() {
    const activity = useGitActivity(false, vi.fn());
    return (
      <>
        <button
          onClick={() =>
            void activity.runTransfer("fetch", async (_id, progress) => {
              progress(0);
              await pending.promise;
            })
          }
        >
          Start
        </button>
        <OperationProgress activity={activity} />
        <ActivityView activity={activity} />
      </>
    );
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  wall.mockReturnValue(started - 3_600_000);
  clock = 31_000;
  act(() => vi.advanceTimersByTime(31_000));
  expect(screen.getByText("31s")).toBeTruthy();
  expect(screen.getByText(/Still running/)).toBeTruthy();
  wall.mockReturnValue(started + 43_200_000);
  clock = 32_000;
  act(() => vi.advanceTimersByTime(1000));
  expect(screen.getByText("32s")).toBeTruthy();
  await act(async () => pending.resolve());
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.getByText("32s")).toBeTruthy();
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Copy details for Fetch" })),
  );
  expect(writeText).toHaveBeenCalledExactlyOnceWith(
    "Fetch\nSucceeded\n2023-11-14T22:13:20.000Z\n32s",
  );
});

it("keeps cancellation accessible in a modal and explains a prolonged operation", async () => {
  vi.useFakeTimers();
  const pending = deferred<void>();
  const cancel = vi.spyOn(git, "cancelTransfer").mockResolvedValue(undefined);
  function Harness() {
    const activity = useGitActivity(false, () => {});
    return (
      <OperationContext value={activity}>
        <OperationProgress />
        <GitModal title="Test operation" onClose={() => {}}>
          <button
            onClick={() =>
              void activity.runTransfer(
                "operation",
                async (_id, progress) => {
                  progress(0);
                  await pending.promise;
                },
                "creatingCommit",
              )
            }
          >
            Start
          </button>
        </GitModal>
      </OperationContext>
    );
  }
  render(<Harness />);
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Start" }));
  expect(dialog.getByText("Creating commit…")).toBeTruthy();
  act(() => vi.advanceTimersByTime(31_000));
  expect(dialog.getByText(/Still running/)).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(true);
  await act(async () => pending.resolve());
  expect(dialog.queryByRole("progressbar")).toBeNull();
});
