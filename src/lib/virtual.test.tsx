import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useVirtualRows } from "./virtual";
it("keeps its resize observation while scrolling and observes newly populated lists", () => {
  const observe = vi.fn();
  const disconnect = vi.fn();
  const constructor = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor() {
        constructor();
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  function List({ count }: { count: number }) {
    const rows = useVirtualRows(count, 20);
    return (
      <div ref={rows.ref} data-testid="viewport" onScroll={rows.measure}>
        {count > 0 && <div data-virtual-row>Row</div>}
      </div>
    );
  }
  const { rerender, unmount } = render(<List count={0} />);
  rerender(<List count={100} />);
  expect(observe).toHaveBeenCalledWith(screen.getByText("Row"));
  const before = constructor.mock.calls.length;
  const viewport = screen.getByTestId("viewport");
  act(() => {
    viewport.scrollTop = 200;
    viewport.dispatchEvent(new Event("scroll"));
  });
  expect(constructor).toHaveBeenCalledTimes(before);
  unmount();
  vi.unstubAllGlobals();
});
