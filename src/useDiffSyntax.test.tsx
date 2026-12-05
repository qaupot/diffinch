import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parsePatch } from "./lib/patch";
import type { SyntaxLine } from "./lib/syntax";
import { useDiffSyntax } from "./useDiffSyntax";

const workers: FakeWorker[] = [];
class FakeWorker {
  onmessage?: (event: { data: SyntaxLine[] }) => void;
  onerror?: () => void;
  onmessageerror?: () => void;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor() {
    workers.push(this);
  }
}
const highlighted: SyntaxLine[] = [
  { hunk: 0, index: 0, after: [{ start: 0, end: 5, kind: "keyword" }] },
];
const files = parsePatch("@@ -1 +1 @@\n+const count = 1;\n").files;

beforeEach(() => {
  workers.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function setup() {
  return renderHook(({ files, title, enabled }) => useDiffSyntax(files, title, enabled), {
    initialProps: { files, title: "app.ts", enabled: true },
  });
}

it("runs once for a patch, retains completed syntax through deactivation, and terminates the worker", () => {
  const { result, rerender } = setup();
  expect(workers[0].postMessage).toHaveBeenCalledExactlyOnceWith({ files, title: "app.ts" });
  expect(result.current.size).toBe(0);
  act(() => workers[0].onmessage!({ data: highlighted }));
  const syntax = result.current;
  expect(syntax.get("0:0")).toEqual(highlighted[0]);
  expect(workers[0].terminate).toHaveBeenCalled();
  rerender({ files, title: "app.ts", enabled: false });
  rerender({ files, title: "app.ts", enabled: true });
  expect(result.current).toBe(syntax);
  expect(workers).toHaveLength(1);
});

it("hides previous syntax immediately and ignores superseded replies after a new patch or language", () => {
  const { result, rerender } = setup();
  act(() => workers[0].onmessage!({ data: highlighted }));
  rerender({ files, title: "app.py", enabled: true });
  expect(result.current.size).toBe(0);
  const obsolete = workers[1];
  const next = parsePatch("@@ -1 +1 @@\n+return 2\n").files;
  rerender({ files: next, title: "app.py", enabled: true });
  expect(obsolete.terminate).toHaveBeenCalled();
  act(() => obsolete.onmessage!({ data: highlighted }));
  expect(result.current.size).toBe(0);
  act(() => workers[2].onmessage!({ data: highlighted }));
  expect(result.current.size).toBe(1);
});

it("cancels pending work while hidden and starts a new attempt on return", () => {
  const { result, rerender, unmount } = setup();
  const obsolete = workers[0];
  rerender({ files, title: "app.ts", enabled: false });
  expect(obsolete.terminate).toHaveBeenCalled();
  rerender({ files, title: "app.ts", enabled: true });
  act(() => obsolete.onmessage!({ data: highlighted }));
  expect(result.current.size).toBe(0);
  expect(workers).toHaveLength(2);
  unmount();
  expect(workers[1].terminate).toHaveBeenCalled();
});

it.each(["timeout", "error", "messageerror"])(
  "leaves plain text after a worker %s and ignores late results",
  (failure) => {
    const { result } = setup();
    act(() => {
      if (failure === "timeout") vi.advanceTimersByTime(2000);
      else if (failure === "messageerror") workers[0].onmessageerror!();
      else workers[0].onerror!();
    });
    expect(workers[0].terminate).toHaveBeenCalled();
    act(() => workers[0].onmessage!({ data: highlighted }));
    expect(result.current.size).toBe(0);
  },
);

it("skips unknown languages and hidden previews and tolerates unavailable workers", () => {
  const { result, rerender } = renderHook(
    ({ title, enabled }) => useDiffSyntax(files, title, enabled),
    {
      initialProps: { title: "notes.txt", enabled: true },
    },
  );
  rerender({ title: "app.ts", enabled: false });
  expect(workers).toHaveLength(0);
  vi.stubGlobal("Worker", undefined);
  rerender({ title: "app.ts", enabled: true });
  expect(result.current.size).toBe(0);
});

it("releases a worker if posting the source fails", () => {
  vi.stubGlobal(
    "Worker",
    class extends FakeWorker {
      postMessage = vi.fn(() => {
        throw new Error("Cannot clone source");
      });
    },
  );
  const { result } = setup();
  expect(workers[0].terminate).toHaveBeenCalled();
  expect(result.current.size).toBe(0);
});
