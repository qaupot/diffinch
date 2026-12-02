import { describe, expect, it } from "vitest";
import { parsePatch } from "./patch";
import { highlightPatch } from "./syntax-highlight";
import { syntaxLanguageForFile, type SyntaxKind } from "./syntax";

function highlight(path: string, source: string) {
  const files = parsePatch(`--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${source}\n`).files;
  const result = highlightPatch({ files, title: path });
  function tokens(index: number, side: "before" | "after" = "after") {
    const line = files[0].hunks[0].lines[index];
    return (
      result
        .find((entry) => entry.index === index)
        ?.[side]?.map((range) => ({
          text: line.text.slice(range.start, range.end),
          kind: range.kind,
        })) ?? []
    );
  }
  return { files, result, tokens };
}

describe("language selection", () => {
  it.each([
    ["src/App.tsx", "tsx"],
    ["component.jsx", "jsx"],
    ["types.d.mts", "typescript"],
    ["build.cjs", "javascript"],
    ["native.C", "cpp"],
    ["native.c", "c"],
    ["include/header.hpp", "cpp"],
    ["build.gradle.kts", "kotlin"],
    ["script.csx", "csharp"],
    ["Dockerfile.dev", "docker"],
    ["docker/Containerfile", "docker"],
    ["project/Makefile", "makefile"],
    [".github/build.YAML", "yaml"],
    ["Cargo.toml", "toml"],
    ["C:\\src\\안녕.py", "python"],
    ["folder.with.dot/unknown", undefined],
    ["note.txt", undefined],
    ['literal.cs"', undefined],
    ["constructor", undefined],
    ["file.__proto__", undefined],
  ])("detects %s as %s", (path, language) => {
    expect(syntaxLanguageForFile(path)).toBe(language);
  });
});

it.each<[string, string, string, SyntaxKind]>([
  ["app.ts", "const count: number = 42;", "const", "keyword"],
  ["view.tsx", 'const element = <Button label="hello" />;', "<Button ", "type"],
  ["view.jsx", 'const element = <div title="hello" />;', "<div ", "type"],
  ["app.rs", "pub fn main() { let count = 42; }", "fn", "keyword"],
  ["app.kt", "val count = 42", "val", "keyword"],
  ["App.java", "public class App {}", "public", "keyword"],
  ["App.cs", "public class App {}", "public", "keyword"],
  ["app.cpp", "constexpr int count = 42;", "constexpr", "keyword"],
  ["app.c", "int count = 42;", "int", "keyword"],
  ["app.py", "def main():", "def", "keyword"],
  ["app.go", "func main() {}", "func", "keyword"],
  ["app.swift", "let count = 42", "let", "keyword"],
  ["style.css", ".app { color: red; }", "color", "property"],
  ["config.json", '{"name": "app"}', '"name"', "property"],
  ["config.yaml", "count: 42", "42", "number"],
  ["Cargo.toml", 'name = "app"', '"app"', "string"],
  ["run.sh", "# comment", "# comment", "comment"],
  ["query.sql", "SELECT 42", "SELECT", "keyword"],
  ["Dockerfile", "FROM node:24", "FROM", "keyword"],
  ["change.patch", "+added content", "+added content", "inserted"],
  ["change.diff", "-removed content", "-removed content", "deleted"],
])("highlights %s using its grammar", (path, code, text, kind) => {
  expect(highlight(path, `+${code}`).tokens(0)).toContainEqual({ text, kind });
});

it("keeps multiline comments separate on old and new sides, including shared context", () => {
  const { tokens } = highlight(
    "app.ts",
    "-/*\n+const count = 1;\n const shared = 2;\n-*/\n+run();",
  );
  expect(tokens(2, "before")).toEqual([{ text: "const shared = 2;", kind: "comment" }]);
  expect(tokens(2)).toContainEqual({ text: "const", kind: "keyword" });
  expect(tokens(1)).toContainEqual({ text: "1", kind: "number" });
  expect(tokens(4)).toContainEqual({ text: "run", kind: "function" });
});

it("preserves multiline strings, interpolation, Unicode, tabs, CRs, and literal markup", () => {
  const { tokens, files } = highlight(
    "app.ts",
    "+const message = `안녕 😀\n+\t<&name>\r\n+${count}`;",
  );
  expect(tokens(1)).toEqual([{ text: "\t<&name>\r", kind: "string" }]);
  expect(files[0].hunks[0].lines[1].text).toBe("\t<&name>\r");
  const python = highlight("app.py", '+message = """first\n+second\n+third"""');
  expect(python.tokens(1)).toEqual([{ text: "second", kind: "string" }]);
});

it("does not carry lexical state across omitted hunks or file boundaries", () => {
  const patch = [
    "diff --git a/first.ts b/first.ts",
    "@@ -1 +1 @@",
    "+/* open",
    "@@ -20 +20 @@",
    "+const value = 2;",
    "diff --git a/second.py b/second.py",
    "@@ -1 +1 @@",
    "+def run():",
  ].join("\n");
  const files = parsePatch(patch).files;
  const before = JSON.stringify(files);
  const result = highlightPatch({ files, title: "Changes" });
  expect(result.find((line) => line.hunk === 1)?.after).toContainEqual({
    start: 0,
    end: 5,
    kind: "keyword",
  });
  expect(result.find((line) => line.hunk === 2)?.after).toContainEqual({
    start: 0,
    end: 3,
    kind: "keyword",
  });
  expect(JSON.stringify(files)).toBe(before);
});

it("leaves unknown files and patch annotations plain and uses the title for headerless patches", () => {
  expect(highlight("readme.txt", "+const value = 42;").result).toEqual([]);
  const { result } = highlight("app.ts", "+const value = 42;\n\\ No newline at end of file");
  expect(result).toHaveLength(1);
  const files = parsePatch("@@ -1 +1 @@\n+const value = 42;\n").files;
  expect(highlightPatch({ files, title: "app.ts" })).toHaveLength(1);
});

it("bounds long lines, large hunks, and total work while keeping smaller hunks highlightable", () => {
  expect(highlight("app.ts", `+const value = "${"x".repeat(1600)}";`).result).toEqual([]);
  expect(highlight("app.ts", "+const value = 42;\n".repeat(2000)).result).toEqual([]);
  const files = parsePatch(
    "diff --git a/app.ts b/app.ts\n" +
      Array.from(
        { length: 40 },
        (_, index) => `@@ -${index + 1} +${index + 1} @@\n` + "+const value = 42;\n".repeat(500),
      ).join(""),
  ).files;
  const result = highlightPatch({ files, title: "app.ts" });
  expect(result.length).toBeGreaterThan(0);
  expect(new Set(result.map((line) => line.hunk)).size).toBeLessThan(40);
});
