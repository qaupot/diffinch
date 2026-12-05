import { describe, expect, it } from "vitest";
import { changedWords, diffLineWidth, parsePatch, searchRanges, splitLines } from "./patch";
import { syntaxLanguageForFile } from "./syntax";

it("reserves monospace columns for wide characters while preserving ordinary and halfwidth text", () => {
  for (const [text, columns] of [
    ["", 0],
    ["plain ASCII", 11],
    ["\tA\t", 9],
    ["한글", 4],
    ["日本語", 6],
    ["ひらがなカタカナ", 16],
    ["Ａ１！　", 8],
    ["ｶﾀｶﾅ", 4],
    ["⌚☰⚊", 6],
    ["😀𠀀", 4],
    ["e\u0301", 2],
    ["\u1100\uA960", 4],
    ["\u3000\u303F\uFE10\uFE30\uFFE0", 9],
  ] as const)
    expect(diffLineWidth(text), text).toBe(columns);
  expect(diffLineWidth("\t한글日本語Ａ⌚😀".repeat(100_000))).toBe(2_000_000);
});

it("keeps literal search ranges bounded and maps partial case expansions to whole source characters", () => {
  expect(searchRanges("aaaa", "aa")).toEqual([[0, 4]]);
  expect(searchRanges("İİ", "\u0307i")).toEqual([[0, 2]]);
  expect(searchRanges("İxİ", "\u0307")).toEqual([
    [0, 1],
    [2, 3],
  ]);
  expect(searchRanges("İ", "")).toEqual([]);
  expect(searchRanges("", "needle")).toEqual([]);
  expect(searchRanges("İ", "missing")).toEqual([]);
});

it("supports literal case-sensitive search without folding or expanding Unicode", () => {
  expect(searchRanges("Needle needle NEEDLE", "needle", true)).toEqual([[7, 13]]);
  expect(searchRanges("İ i I i\u0307", "i", true)).toEqual([
    [2, 3],
    [6, 7],
  ]);
  expect(searchRanges("İ i I i\u0307", "İ", true)).toEqual([[0, 1]]);
  expect(searchRanges("İ i I i\u0307", "\u0307", true)).toEqual([[7, 8]]);
  expect(searchRanges("İ", "i", true)).toEqual([]);
  expect(searchRanges(" Ab aB AB ", " Ab ", true)).toEqual([[0, 4]]);
  expect(searchRanges("AAAA", "AA", true)).toEqual([[0, 4]]);
});

it("coalesces dense matches in source coordinates without losing separated highlights", () => {
  for (const [text, query] of [
    ["A".repeat(100_000), "a"],
    ["İ".repeat(100_000), "i"],
  ]) {
    const ranges = searchRanges(text, query);
    expect(ranges.length).toBe(1);
    expect(ranges[0]).toEqual([0, text.length]);
  }
  expect(searchRanges("İİ x İİ", "\u0307")).toEqual([
    [0, 2],
    [5, 7],
  ]);
  expect(searchRanges("aaa aaa", "aa")).toEqual([
    [0, 2],
    [4, 6],
  ]);
});

it("marks only the changed middle of long lines, including pure insertions and deletions", () => {
  const prefix = "x".repeat(1500);
  const suffix = "y".repeat(1500);
  const before = `${prefix}before${suffix}`;
  const after = `${prefix}after${suffix}`;
  expect(changedWords(before, after)).toEqual([[1500, 1506]]);
  expect(changedWords(after, before)).toEqual([[1500, 1505]]);
  expect(changedWords(prefix + suffix, before)).toEqual([]);
  expect(changedWords(before, prefix + suffix)).toEqual([[1500, 1506]]);
  expect(changedWords("", prefix)).toEqual([]);
});

it("keeps surrogate pairs intact at long-line change boundaries", () => {
  const prefix = "x".repeat(1500);
  const suffix = "y".repeat(1500);
  for (const other of ["😁", "\uD83E\uDE00"]) {
    expect(changedWords(`${prefix}😀${suffix}`, `${prefix}${other}${suffix}`)).toEqual([
      [1500, 1502],
    ]);
  }
  expect(changedWords(`${prefix}😀${suffix}`, `${prefix}😁😀${suffix}`)).toEqual([]);
  expect(changedWords(`${prefix}😁😀${suffix}`, `${prefix}😀${suffix}`)).toEqual([[1500, 1502]]);
});

describe("patch parsing", () => {
  it.each([
    ["a/empty name.txt b/empty name.txt", "old mode 100644\nnew mode 100755", "empty name.txt"],
    ["a/new empty.txt b/new empty.txt", "new file mode 100644", "new empty.txt"],
    ["a/old empty.txt b/old empty.txt", "deleted file mode 100644", "old empty.txt"],
    [
      "a/bin b/part blob.dat b/bin b/part blob.dat",
      "Binary files a/bin b/part blob.dat and b/bin b/part blob.dat differ",
      "bin b/part blob.dat",
    ],
    [
      String.raw`"a/\355\225\234\352\270\200\tname.bin" "b/\355\225\234\352\270\200\tname.bin"`,
      "Binary files differ",
      "한글\tname.bin",
    ],
    ["a/trailing space  b/trailing space ", "new file mode 100644", "trailing space "],
  ])("labels bodyless patch %s without discarding its metadata", (paths, metadata, expected) => {
    const patch = parsePatch(`diff --git ${paths}\nindex e7be1ea..f9e371f 100644\n${metadata}\n`);
    expect(patch.files).toEqual([{ label: expected, hunks: [], meta: metadata.split("\n") }]);
    expect(patch).toMatchObject({ insertions: 0, deletions: 0 });
  });

  it("uses literal rename and copy destinations for patches without content changes", () => {
    const metadata = [
      "similarity index 100%\nrename from old name.txt\nrename to new name.txt",
      String.raw`similarity index 100%
copy from "source\tcopy.dat"
copy to "b/new\tcopy.dat"`,
    ];
    const patch = parsePatch(
      `diff --git a/old name.txt b/new name.txt\n${metadata[0]}\ndiff --git "a/source\\tcopy.dat" "b/b/new\\tcopy.dat"\n${metadata[1]}\n`,
    );
    expect(patch.files.map(({ label }) => label)).toEqual(["new name.txt", "b/new\tcopy.dat"]);
    expect(patch.files.map(({ meta }) => meta)).toEqual(metadata.map((value) => value.split("\n")));
    expect(patch.files.flatMap(({ hunks }) => hunks)).toEqual([]);
  });

  it("decodes combined path labels and preserves ambiguous or malformed Git headers", () => {
    for (const format of ["cc", "combined"])
      expect(parsePatch(`diff --${format} "a/space\\tname"\n`).files[0].label).toBe(
        "a/space\tname",
      );
    for (const line of [
      "diff --git a/old b/new",
      String.raw`diff --git "a/invalid\q" "b/invalid\q"`,
      'diff --git "a/unfinished "b/unfinished',
    ])
      expect(parsePatch(`${line}\n`).files[0].label).toBe(line);
  });

  it("uses decoded paths for syntax selection without stripping literal quotes from extensions", () => {
    for (const name of [
      String.raw`"b/quote\"name.cs"`,
      "b/space name.java\t",
      String.raw`"b/\355\225\234\352\270\200.kt"`,
    ]) {
      const { label } = parsePatch(`--- a/file\n+++ ${name}\n`).files[0];
      expect(syntaxLanguageForFile(label)).toBeDefined();
    }
    const { label } = parsePatch(String.raw`+++ "b/name.cs\""` + "\n").files[0];
    expect(label).toBe('name.cs"');
    expect(syntaxLanguageForFile(label)).toBeUndefined();
  });
  it.each([
    [String.raw`"b/folder/\355\225\234\352\270\200.ts"`, "folder/한글.ts"],
    [String.raw`"b/한글\t\"draft\".ts"`, '한글\t"draft".ts'],
    [String.raw`"b/line\nname.ts"`, "line\nname.ts"],
    [String.raw`"b/dir\\name.ts"`, "dir\\name.ts"],
    [String.raw`"b/emoji-\360\237\220\246.ts"`, "emoji-🐦.ts"],
    [String.raw`"b/\a\b\t\n\v\f\r.ts"`, "\x07\b\t\n\v\f\r.ts"],
    ["b/space name.ts\t", "space name.ts"],
    ["b/trailing space.ts \t", "trailing space.ts "],
    ["b/한글.ts", "한글.ts"],
    ["b/b/nested.ts", "b/nested.ts"],
  ])("decodes Git's path header %s without changing hunk contents", (name, expected) => {
    const patch = parsePatch(
      `diff --git a/file b/file\n--- a/file\n+++ ${name}\n@@ -1 +1 @@\n-before\n+after\n`,
    );
    expect(patch.files[0].label).toBe(expected);
    expect(patch.files[0].hunks[0].lines).toEqual([
      { kind: "delete", index: 0, text: "before", old: 1 },
      { kind: "insert", index: 1, text: "after", next: 1 },
    ]);
  });

  it("uses the decoded source name for deleted files and preserves malformed quoted headers", () => {
    const patch = parsePatch(String.raw`diff --git a/file b/file
--- "a/old\tname.ts"
+++ /dev/null
@@ -1 +0,0 @@
-deleted
`);
    expect(patch.files[0].label).toBe("old\tname.ts");
    for (const name of [
      String.raw`"b/unknown\q.ts"`,
      String.raw`"b/invalid\777.ts"`,
      '"b/unfinished.ts',
    ]) {
      expect(parsePatch(`--- a/file\n+++ ${name}\n`).files[0].label).toBe(name);
    }
  });

  it("counts blank context lines and preserves selectable line indexes", () => {
    const patch = parsePatch(
      "diff --git a/notes b/notes\n--- a/notes\n+++ b/notes\n@@ -1,5 +1,5 @@\n one\n \n-old\n+new\n \n end\n",
    );
    expect(patch.insertions).toBe(1);
    expect(patch.deletions).toBe(1);
    expect(
      patch.files[0].hunks[0].lines.filter(
        (line) => line.kind === "insert" || line.kind === "delete",
      ),
    ).toEqual([
      { kind: "delete", index: 2, text: "old", old: 3 },
      { kind: "insert", index: 3, text: "new", next: 3 },
    ]);
    expect(patch.files[0].hunks[0].lines.at(-1)).toMatchObject({ old: 5, next: 5 });
  });

  it("handles added files, missing final newlines, and multiple hunks", () => {
    const patch = parsePatch(
      "diff --git a/new b/new\nnew file mode 100644\n--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+first\n\\ No newline at end of file\ndiff --git a/old b/renamed\n--- a/old\n+++ b/renamed\n@@ -8 +8 @@\n-before\n+after\n@@ -20 +20 @@\n-previous\n+next\n",
    );
    expect(patch.files.map(({ label }) => label)).toEqual(["new", "renamed"]);
    expect(patch.files.flatMap(({ hunks }) => hunks.map(({ index }) => index))).toEqual([0, 1, 2]);
    expect(patch.files[0].hunks[0].lines[1]).toMatchObject({ kind: "meta", index: 1 });
    expect(patch).toMatchObject({ insertions: 3, deletions: 2 });
  });

  it("keeps unmatched additions aligned after a replacement", () => {
    const patch = parsePatch("@@ -1 +1,2 @@\n-old\n+new\n+extra\n");
    const rows = splitLines(patch.files[0].hunks[0].lines);
    expect(rows[0]).toMatchObject({ left: { text: "old" }, right: { text: "new" } });
    expect(rows[1]).toEqual({
      left: undefined,
      right: { kind: "insert", index: 2, text: "extra", next: 2 },
    });
  });

  it.each([
    [
      "both",
      "-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
      [
        [0, 2],
        [1, 3],
      ],
    ],
    [
      "old",
      "-old\n\\ No newline at end of file\n+new\n",
      [
        [0, 2],
        [1, undefined],
      ],
    ],
    [
      "new",
      "-old\n+new\n\\ No newline at end of file\n",
      [
        [0, 1],
        [undefined, 2],
      ],
    ],
    [
      "added",
      "+new\n\\ No newline at end of file\n",
      [
        [undefined, 0],
        [undefined, 1],
      ],
    ],
    [
      "deleted",
      "-old\n\\ No newline at end of file\n",
      [
        [0, undefined],
        [1, undefined],
      ],
    ],
    [
      "context",
      " same\n\\ No newline at end of file\n",
      [
        [0, 0],
        [1, 1],
      ],
    ],
    [
      "unequal",
      "-old one\n-old two\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
      [
        [0, 3],
        [undefined, 4],
        [1, undefined],
        [2, undefined],
      ],
    ],
  ] as const)(
    "keeps %s newline markers on their own sides without breaking replacement pairs",
    (_name, text, indexes) => {
      const lines = parsePatch(`@@ -1,2 +1,2 @@\n${text}`).files[0].hunks[0].lines;
      const original = structuredClone(lines);
      const rows = splitLines(lines);
      expect(rows.map((row) => [row.left?.index, row.right?.index])).toEqual(indexes);
      expect(lines).toEqual(original);
      for (const row of rows) {
        if (row.left) expect(row.left).toBe(lines[row.left.index]);
        if (row.right) expect(row.right).toBe(lines[row.right.index]);
      }
    },
  );

  it("bounds word comparisons and handles Unicode without marking unchanged text", () => {
    expect(changedWords("안녕 world", "안녕 world")).toEqual([]);
    expect(changedWords("안녕 earth", "안녕 world")).toEqual([[3, 8]]);
    expect(changedWords("x".repeat(3000), "y")).toEqual([[0, 3000]]);
  });
});

it.each(["cc", "combined"])(
  "parses %s hunks without treating source lines as file headers",
  (kind) => {
    const patch = parsePatch(`diff --${kind} nested/file.ts
--- a/nested/file.ts
+++ b/nested/file.ts
@@@ -1,2 -4,2 +7,3 @@@
--old
 +from first parent
+ from second parent
+++ source starting with plus
--- source starting with minus
@@@ -9 -10 +11 @@@
  shared
`);
    expect(patch.files[0].label).toBe("nested/file.ts");
    expect(patch.files[0].hunks).toHaveLength(2);
    expect(
      patch.files[0].hunks[0].lines.map(({ kind, text, old, next }) => ({ kind, text, old, next })),
    ).toEqual([
      { kind: "delete", text: "old", old: 1 },
      { kind: "insert", text: "from first parent", old: 2, next: 7 },
      { kind: "insert", text: "from second parent", next: 8 },
      { kind: "insert", text: "+ source starting with plus", next: 9 },
      { kind: "delete", text: "- source starting with minus", old: 3 },
    ]);
    expect(patch.files[0].hunks[1].lines[0]).toMatchObject({ text: "shared", old: 9, next: 11 });
    expect(patch.insertions).toBe(3);
    expect(patch.deletions).toBe(2);
  },
);

it("uses all parent prefix columns in octopus combined diffs", () => {
  const patch = parsePatch(
    "diff --combined x\n@@@@ -1 -2 -3 +4 @@@@\n  +added\n - removed\n   context\n",
  );
  expect(patch.files[0].hunks[0].lines.map(({ text }) => text)).toEqual([
    "added",
    "removed",
    "context",
  ]);
});
