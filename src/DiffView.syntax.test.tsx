import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DiffView from "./DiffView";
import { highlightPatch } from "./lib/syntax-highlight";
import type { SyntaxLine, SyntaxRequest } from "./lib/syntax";

const postMessage = vi.fn();
beforeEach(() => {
  vi.stubGlobal(
    "Worker",
    class {
      onmessage?: (event: { data: SyntaxLine[] }) => void;
      postMessage(request: SyntaxRequest) {
        postMessage(request);
        queueMicrotask(() => this.onmessage?.({ data: highlightPatch(request) }));
      }
      terminate() {}
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollTo = vi.fn();
});
afterEach(() => vi.unstubAllGlobals());

function setup(patch: string, split = false) {
  const props: ComponentProps<typeof DiffView> = {
    title: "app.ts",
    diff: { text: patch, truncated: false, hunkToken: "reviewed" },
    pending: false,
    error: null,
    split,
    busy: false,
    selection: { kind: "file", id: "app.ts", staged: false },
    setSplit: vi.fn(),
    action: vi.fn(),
    page: 0,
    loadMore: vi.fn(),
    ignoreWhitespace: false,
  };
  return { ...render(<DiffView {...props} />), props };
}

it.each([false, true])(
  "combines syntax with word changes and search without changing copy or staging (split: %s)",
  async (split) => {
    const patch =
      'diff --git a/app.ts b/app.ts\n@@ -1 +1 @@\n-const message = "old";\n+const message = "new";\n';
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { container, props, rerender } = setup(patch, split);
    await waitFor(() =>
      expect(container.querySelector(".insert .syntax-keyword")?.textContent).toBe("const"),
    );
    expect(container.querySelector(".delete .diff-word .syntax-string")?.textContent).toBe("old");
    expect(container.querySelector(".insert .diff-word .syntax-string")?.textContent).toBe("new");
    const search = screen.getByRole("searchbox", { name: "Find in diff" });
    fireEvent.change(search, { target: { value: "const message" } });
    expect(container.querySelectorAll(".insert .diff-match")).toHaveLength(1);
    expect(container.querySelector(".insert .diff-match")?.textContent).toBe("const message");
    expect(container.querySelector(".insert .diff-match .syntax-keyword")?.textContent).toBe(
      "const",
    );
    expect(container.querySelector(".insert code")?.textContent).toBe('const message = "new";');
    fireEvent.click(screen.getByRole("checkbox", { name: "Word changes" }));
    expect(container.querySelector(".diff-word")).toBeNull();
    expect(container.querySelector(".insert .syntax-string")?.textContent).toBe('"new"');
    fireEvent.click(
      screen.getByRole("button", {
        name: "Select added line 1",
        description: 'const message = "new";',
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Stage 1 selected" }));
    expect(props.action).toHaveBeenCalledExactlyOnceWith({
      kind: "hunk",
      id: "app.ts",
      staged: false,
      index: 0,
      token: "reviewed",
      page: 0,
      lines: [1],
    });
    fireEvent.click(screen.getByRole("button", { name: "Copy diff" }));
    await screen.findByText("Diff copied");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(patch);
    rerender(<DiffView {...props} split={!split} />);
    expect(container.querySelector(".insert .syntax-keyword")?.textContent).toBe("const");
    expect(postMessage).toHaveBeenCalledOnce();
  },
);

it("renders shared split context with separate old and new syntax", async () => {
  const { container } = setup(
    "diff --git a/app.ts b/app.ts\n@@ -1,3 +1,2 @@\n-/*\n+const value = 1;\n const shared = 2;\n-*/\n",
    true,
  );
  await waitFor(() => expect(container.querySelector(".context .syntax-comment")).not.toBeNull());
  const contexts = container.querySelectorAll(".context code");
  expect(contexts).toHaveLength(2);
  expect(contexts[0].querySelector(".syntax-comment")?.textContent).toBe("const shared = 2;");
  expect(contexts[1].querySelector(".syntax-keyword")?.textContent).toBe("const");
});

it("renders source markup as text without adding source-controlled elements", async () => {
  const source = 'const template = "<img src=x onerror=alert(1)>한글 😀 &amp;";';
  const { container } = setup(`diff --git a/app.ts b/app.ts\n@@ -0,0 +1 @@\n+${source}\n`);
  await waitFor(() => expect(container.querySelector(".syntax-string")).not.toBeNull());
  expect(container.querySelector(".insert code")?.textContent).toBe(source);
  expect(container.querySelector(".insert code img")).toBeNull();
});
