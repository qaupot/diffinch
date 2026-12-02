import { refractor } from "refractor";
import docker from "refractor/docker";
import toml from "refractor/toml";
import tsx from "refractor/tsx";
import type { DiffLine } from "./patch";
import {
  syntaxLanguageForFile,
  type SyntaxKind,
  type SyntaxLine,
  type SyntaxRange,
  type SyntaxRequest,
} from "./syntax";

refractor.register(docker);
refractor.register(toml);
refractor.register(tsx);

// Bound tokenization and result size even for generated or minified patches.
const maxLineLength = 1600;
const maxHunkLength = 32_000;
const maxPatchLength = 250_000;
const maxRanges = 40_000;
const kinds: Record<string, SyntaxKind> = {
  comment: "comment",
  prolog: "comment",
  doctype: "comment",
  cdata: "comment",
  string: "string",
  char: "string",
  "attr-value": "string",
  regex: "string",
  keyword: "keyword",
  boolean: "keyword",
  atrule: "keyword",
  important: "keyword",
  number: "number",
  constant: "number",
  symbol: "number",
  function: "function",
  "function-variable": "function",
  "class-name": "type",
  builtin: "type",
  namespace: "type",
  tag: "type",
  selector: "type",
  property: "property",
  "attr-name": "property",
  key: "property",
  inserted: "inserted",
  deleted: "deleted",
  coord: "comment",
};

function tokenRanges(code: string, language: string): SyntaxRange[] {
  const tree = refractor.highlight(code, language);
  const ranges: SyntaxRange[] = [];
  let offset = 0;
  function visit(nodes: typeof tree.children, inherited?: SyntaxKind) {
    for (const node of nodes) {
      if (node.type === "text") {
        const end = offset + node.value.length;
        if (code.slice(offset, end) !== node.value) throw new Error("Syntax text mismatch");
        if (inherited && end > offset) {
          const previous = ranges.at(-1);
          if (previous?.end === offset && previous.kind === inherited) previous.end = end;
          else ranges.push({ start: offset, end, kind: inherited });
        }
        offset = end;
      } else if (node.type === "element") {
        const classes = node.properties.className;
        const kind = Array.isArray(classes)
          ? classes.map(String).find((name) => Object.hasOwn(kinds, name))
          : undefined;
        visit(node.children as typeof tree.children, kind ? kinds[kind] : inherited);
      }
    }
  }
  visit(tree.children);
  if (offset !== code.length) throw new Error("Syntax text mismatch");
  return ranges;
}

function highlightLines(lines: DiffLine[], language: string): SyntaxRange[][] {
  const code = lines.map((line) => line.text).join("\n");
  const ranges = tokenRanges(code, language);
  let offset = 0;
  let cursor = 0;
  return lines.map((line) => {
    const end = offset + line.text.length;
    const result: SyntaxRange[] = [];
    while (cursor < ranges.length && ranges[cursor].end <= offset) cursor++;
    for (let index = cursor; index < ranges.length && ranges[index].start < end; index++) {
      const range = ranges[index];
      result.push({
        start: Math.max(offset, range.start) - offset,
        end: Math.min(end, range.end) - offset,
        kind: range.kind,
      });
    }
    offset = end + 1;
    return result;
  });
}

export function highlightPatch({ files, title }: SyntaxRequest): SyntaxLine[] {
  const result: SyntaxLine[] = [];
  let remaining = maxPatchLength;
  let rangeCount = 0;
  for (const file of files) {
    const language = syntaxLanguageForFile(file.label || title);
    if (!language || !refractor.registered(language)) continue;
    for (const hunk of file.hunks) {
      const lines = hunk.lines.filter((line) => line.kind !== "meta");
      const length = lines.reduce((total, line) => total + line.text.length + 1, 0);
      if (length > maxHunkLength || lines.some((line) => line.text.length > maxLineLength))
        continue;
      if (length * 2 > remaining) continue;
      remaining -= length * 2;
      try {
        // Each side has its own lexical context. Removed comments and strings
        // must not change the syntax of added lines (or split context rows).
        const before = lines.filter((line) => line.kind !== "insert");
        const after = lines.filter((line) => line.kind !== "delete");
        const beforeRanges = highlightLines(before, language);
        const afterRanges = highlightLines(after, language);
        const count = [...beforeRanges, ...afterRanges].reduce(
          (sum, ranges) => sum + ranges.length,
          0,
        );
        if (rangeCount + count > maxRanges) return result;
        rangeCount += count;
        const highlighted = new Map<number, SyntaxLine>();
        for (const [side, source, ranges] of [
          ["before", before, beforeRanges],
          ["after", after, afterRanges],
        ] as const) {
          source.forEach((line, index) => {
            if (!ranges[index].length) return;
            let entry = highlighted.get(line.index);
            if (!entry) {
              entry = { hunk: hunk.index, index: line.index };
              highlighted.set(line.index, entry);
            }
            entry[side] = ranges[index];
          });
        }
        result.push(...highlighted.values());
      } catch {
        // Syntax is optional; unsupported fragments still render as source text.
      }
    }
  }
  return result;
}
