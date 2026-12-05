export type DiffLine = {
  kind: "insert" | "delete" | "context" | "meta";
  text: string;
  index: number;
  old?: number;
  next?: number;
};
type Hunk = { label: string; lines: DiffLine[]; index: number };
export type PatchFile = { label: string; hunks: Hunk[]; meta: string[] };
const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
// Wide/fullwidth BMP blocks, including emoji presented at full width.
// https://www.unicode.org/Public/17.0.0/ucd/EastAsianWidth.txt
const wideBmp =
  /[\u1100-\u115f\u2329-\u232a\u2630-\u2637\u268a-\u268f\u2e80-\u303e\u3040-\ua4cf\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u;

export function diffLineWidth(text: string) {
  // Reserve a conservative number of monospace columns without changing text
  // offsets. Surrogate pairs already occupy two units; tabs need at most four.
  let width = text.length;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 9) width += 3;
    else if (code >= 0x1100 && wideBmp.test(text[index])) width++;
  }
  return width;
}

const pathEscapes: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

function patchPath(value: string, prefix: string) {
  // Git quotes embedded tabs, but appends a literal tab after unquoted paths
  // containing spaces. Octal escapes encode UTF-8 bytes, not Unicode code points.
  let path = value.split("\t", 1)[0];
  if (path.startsWith('"')) {
    if (path.length < 2 || !path.endsWith('"')) return path;
    const source = new TextEncoder().encode(path.slice(1, -1));
    const decoded = new Uint8Array(source.length);
    let length = 0;
    for (let index = 0; index < source.length; index++) {
      const byte = source[index];
      if (byte === 34) return path;
      if (byte !== 92) {
        decoded[length++] = byte;
        continue;
      }
      const escape = pathEscapes[String.fromCharCode(source[++index])];
      if (escape !== undefined) {
        decoded[length++] = escape;
        continue;
      }
      const octal = String.fromCharCode(...source.subarray(index, index + 3));
      if (!/^[0-3][0-7]{2}$/.test(octal)) return path;
      decoded[length++] = Number.parseInt(octal, 8);
      index += 2;
    }
    path = new TextDecoder("utf-8", { ignoreBOM: true }).decode(decoded.subarray(0, length));
  }
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function patchFileLabel(line: string) {
  for (const prefix of ["diff --cc ", "diff --combined "])
    if (line.startsWith(prefix)) return patchPath(line.slice(prefix.length), "");
  const paths = line.slice("diff --git ".length);
  // Unchanged paths have equally long a/ and b/ names. Splitting in the middle
  // preserves spaces and embedded " b/" components; rename/copy headers below
  // identify differing destinations without guessing where an unquoted name ends.
  const middle = (paths.length - 1) / 2;
  if (!Number.isInteger(middle) || paths[middle] !== " ") return line;
  const before = patchPath(paths.slice(0, middle), "a/");
  const after = patchPath(paths.slice(middle + 1), "b/");
  return before && before === after ? after : line;
}

export function parsePatch(text: string) {
  const files: PatchFile[] = [];
  let file: PatchFile | undefined;
  let hunk: Hunk | undefined;
  let prefixWidth = 1;
  let old = 0;
  let next = 0;
  let insertions = 0;
  let deletions = 0;
  let index = 0;

  for (const line of text.replace(/\n$/, "").split("\n")) {
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("diff --cc ") ||
      line.startsWith("diff --combined ")
    ) {
      file = { label: patchFileLabel(line), hunks: [], meta: [] };
      files.push(file);
      hunk = undefined;
      continue;
    }
    if (!file && line) {
      file = { label: "", hunks: [], meta: [] };
      files.push(file);
    }
    const combined = line.match(/^(@{3,}) ((?:-\d+(?:,\d+)? )+)\+(\d+)(?:,\d+)? @/);
    const match = line.match(header);
    if (file && combined) {
      prefixWidth = combined[1].length - 1;
      old = Number(combined[2].match(/\d+/)![0]);
      next = Number(combined[3]);
      hunk = { label: line, lines: [], index: index++ };
      file.hunks.push(hunk);
      continue;
    }
    if (hunk && prefixWidth > 1) {
      const prefix = line.slice(0, prefixWidth);
      if (prefix.length === prefixWidth && /^[ +-]+$/.test(prefix)) {
        const deleted = prefix.includes("-");
        const inserted = !deleted && prefix.includes("+");
        const inFirstParent = deleted ? prefix[0] === "-" : prefix[0] === " ";
        hunk.lines.push({
          kind: deleted ? "delete" : inserted ? "insert" : "context",
          index: hunk.lines.length,
          text: line.slice(prefixWidth),
          ...(inFirstParent ? { old: old++ } : {}),
          ...(!deleted ? { next: next++ } : {}),
        });
        if (deleted) deletions++;
        if (inserted) insertions++;
      } else hunk.lines.push({ kind: "meta", index: hunk.lines.length, text: line });
      continue;
    }
    if (file && match) {
      prefixWidth = 1;
      old = Number(match[1]);
      next = Number(match[2]);
      hunk = { label: line, lines: [], index: index++ };
      file.hunks.push(hunk);
    } else if (hunk && line.startsWith("+")) {
      hunk.lines.push({
        kind: "insert",
        index: hunk.lines.length,
        text: line.slice(1),
        next: next++,
      });
      insertions++;
    } else if (hunk && line.startsWith("-")) {
      hunk.lines.push({
        kind: "delete",
        index: hunk.lines.length,
        text: line.slice(1),
        old: old++,
      });
      deletions++;
    } else if (hunk && line.startsWith(" ")) {
      hunk.lines.push({
        kind: "context",
        index: hunk.lines.length,
        text: line.slice(1),
        old: old++,
        next: next++,
      });
    } else if (hunk) {
      hunk.lines.push({ kind: "meta", index: hunk.lines.length, text: line });
    } else if (file && line.startsWith("+++ ") && line !== "+++ /dev/null") {
      file.label = patchPath(line.slice(4), "b/");
    } else if (file && line.startsWith("--- ") && line !== "--- /dev/null") {
      file.label = patchPath(line.slice(4), "a/");
    } else if (file && /^(?:rename|copy) to /.test(line)) {
      file.label = patchPath(line.slice(line.indexOf(" to ") + 4), "");
      file.meta.push(line);
    } else if (
      file &&
      line &&
      !line.startsWith("index ") &&
      line !== "--- /dev/null" &&
      line !== "+++ /dev/null"
    ) {
      file.meta.push(line);
    }
  }
  return { files, insertions, deletions };
}

export function splitLines(lines: DiffLine[]) {
  const rows: Array<{ left?: DiffLine; right?: DiffLine }> = [];
  const left: DiffLine[] = [];
  const right: DiffLine[] = [];
  const annotations = new Map<DiffLine, DiffLine[]>();
  let previous: DiffLine | undefined;
  function flush() {
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
      rows.push({ left: left[index], right: right[index] });
      const leftNotes = annotations.get(left[index]) ?? [];
      const rightNotes = annotations.get(right[index]) ?? [];
      for (let note = 0; note < Math.max(leftNotes.length, rightNotes.length); note++)
        rows.push({ left: leftNotes[note], right: rightNotes[note] });
    }
    left.length = 0;
    right.length = 0;
    annotations.clear();
    previous = undefined;
  }

  for (const line of lines) {
    if (line.kind === "delete" || line.kind === "insert") {
      (line.kind === "delete" ? left : right).push(line);
      previous = line;
    } else if (line.kind === "meta" && line.text.startsWith("\\ ") && previous) {
      // EOF annotations belong to the preceding side, not a new replacement block.
      const notes = annotations.get(previous) ?? [];
      notes.push(line);
      annotations.set(previous, notes);
    } else {
      flush();
      rows.push({ left: line, right: line });
    }
  }
  flush();
  return rows;
}

export function searchRanges(text: string, query: string, matchCase = false): [number, number][] {
  const needle = matchCase ? query : query.toLowerCase();
  const matches: [number, number][] = [];
  if (!needle) return matches;
  const haystack = matchCase ? text : text.toLowerCase();
  // Lowercasing can expand a character (İ → i + combining dot). Map sorted
  // match boundaries back to original UTF-16 offsets without a whole-line offset table.
  const expanded = haystack.length !== text.length;
  let source = 0;
  let folded = 0;
  function originalOffset(offset: number, end: boolean) {
    while (source < text.length) {
      const character = String.fromCodePoint(text.codePointAt(source)!);
      const length = character.toLowerCase().length;
      if (folded + length > offset) {
        if (length === character.length) return source + offset - folded;
        return source + (end && offset > folded ? character.length : 0);
      }
      source += character.length;
      folded += length;
    }
    return source;
  }
  for (
    let index = haystack.indexOf(needle);
    index >= 0;
    index = haystack.indexOf(needle, index + needle.length)
  ) {
    const start = expanded ? originalOffset(index, false) : index;
    const end = expanded ? originalOffset(index + needle.length, true) : index + needle.length;
    const previous = matches.at(-1);
    // Search navigates by matching line. Contiguous highlights need only one
    // range and DOM mark, including matches touching after Unicode mapping.
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else matches.push([start, end]);
  }
  return matches;
}

// Use a bounded word diff. For very long lines, mark the changed middle.
export function changedWords(text: string, other: string): [number, number][] {
  if (text === other) return [];
  const tokens = (line: string) => [...line.matchAll(/[\p{L}\p{N}_]+|\s+|[^\s]/gu)];
  if (text.length + other.length > 2000) {
    const splitsPair = (index: number) =>
      text.charCodeAt(index - 1) >= 0xd800 &&
      text.charCodeAt(index - 1) <= 0xdbff &&
      text.charCodeAt(index) >= 0xdc00 &&
      text.charCodeAt(index) <= 0xdfff;
    let start = 0;
    let end = text.length;
    let otherEnd = other.length;
    while (start < end && start < otherEnd && text[start] === other[start]) start++;
    if (splitsPair(start)) start--;
    while (end > start && otherEnd > start && text[end - 1] === other[otherEnd - 1]) {
      end--;
      otherEnd--;
    }
    if (splitsPair(end)) end++;
    return start < end ? [[start, end]] : [];
  }
  const left = tokens(text);
  const right = tokens(other);
  if (left.length * right.length > 4096) {
    let start = 0;
    let end = left.length;
    let otherEnd = right.length;
    while (start < end && start < otherEnd && left[start][0] === right[start][0]) start++;
    while (start < end && start < otherEnd && left[end - 1][0] === right[otherEnd - 1][0]) {
      end--;
      otherEnd--;
    }
    return start < end ? [[left[start].index, left[end]?.index ?? text.length]] : [];
  }
  const scores = Array.from({ length: left.length + 1 }, () => new Uint16Array(right.length + 1));
  for (let a = left.length - 1; a >= 0; a--) {
    for (let b = right.length - 1; b >= 0; b--) {
      scores[a][b] =
        left[a][0] === right[b][0]
          ? 1 + scores[a + 1][b + 1]
          : Math.max(scores[a + 1][b], scores[a][b + 1]);
    }
  }
  const changed: [number, number][] = [];
  let a = 0;
  let b = 0;
  while (a < left.length) {
    if (b < right.length && left[a][0] === right[b][0]) {
      a++;
      b++;
    } else if (b < right.length && scores[a][b + 1] > scores[a + 1][b]) b++;
    else {
      const start = left[a++].index;
      const end = left[a]?.index ?? text.length;
      const previous = changed.at(-1);
      if (previous?.[1] === start) previous[1] = end;
      else changed.push([start, end]);
    }
  }
  return changed;
}
