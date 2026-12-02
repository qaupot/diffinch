import { dirname, type FileChange } from "./git";

export type ChangeFilter = "all" | "A" | "M" | "D" | "R" | "C" | "T" | "?" | "U";
export type FileListOptions = {
  tree: boolean;
  filter: ChangeFilter;
  collapsed: Record<"staged" | "unstaged", ReadonlySet<string>>;
};
export type FileListRow =
  | { kind: "file"; file: FileChange; depth: number }
  | { kind: "folder"; path: string; depth: number; files: FileChange[] };
export function filterChanges(
  files: FileChange[],
  query: string,
  filter: ChangeFilter,
  staged: boolean,
) {
  const needle = query.toLowerCase();
  return files.filter(
    (file) =>
      (file.path.toLowerCase().includes(needle) ||
        file.originalPath?.toLowerCase().includes(needle)) &&
      (filter === "all" || (file.conflict ? "U" : staged ? file.index : file.worktree) === filter),
  );
}
export function fileListRows(
  files: FileChange[],
  tree: boolean,
  collapsed: ReadonlySet<string>,
): FileListRow[] {
  if (!tree) return files.map((file) => ({ kind: "file", file, depth: 0 }));
  type Folder = {
    path: string;
    folders: Map<string, Folder>;
    files: FileChange[];
    descendants: FileChange[];
  };
  const root: Folder = { path: "", folders: new Map(), files: [], descendants: [] };
  for (const file of files) {
    let folder = root;
    for (const part of dirname(file.path).split("/").filter(Boolean)) {
      const path = folder.path ? `${folder.path}/${part}` : part;
      if (!folder.folders.has(part))
        folder.folders.set(part, { path, folders: new Map(), files: [], descendants: [] });
      folder = folder.folders.get(part)!;
      folder.descendants.push(file);
    }
    folder.files.push(file);
  }
  const rows: FileListRow[] = [];
  function visit(folder: Folder, depth: number) {
    for (const child of [...folder.folders.values()].sort((a, b) => a.path.localeCompare(b.path))) {
      rows.push({ kind: "folder", path: child.path, depth, files: child.descendants });
      if (!collapsed.has(child.path)) visit(child, depth + 1);
    }
    for (const file of folder.files.sort((a, b) => a.path.localeCompare(b.path)))
      rows.push({ kind: "file", file, depth });
  }
  visit(root, 0);
  return rows;
}
