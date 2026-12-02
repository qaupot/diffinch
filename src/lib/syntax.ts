import type { PatchFile } from "./patch";

export type SyntaxKind =
  | "comment"
  | "string"
  | "keyword"
  | "number"
  | "function"
  | "type"
  | "property"
  | "inserted"
  | "deleted";
export type SyntaxRange = { start: number; end: number; kind: SyntaxKind };
export type SyntaxLine = {
  hunk: number;
  index: number;
  before?: SyntaxRange[];
  after?: SyntaxRange[];
};
export type SyntaxRequest = { files: PatchFile[]; title: string };

const extensions: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  json: "json",
  jsonc: "json",
  webmanifest: "json",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  html: "markup",
  htm: "markup",
  xml: "markup",
  svg: "markup",
  md: "markdown",
  markdown: "markdown",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  ini: "ini",
  rs: "rust",
  go: "go",
  py: "python",
  pyw: "python",
  pyi: "python",
  kt: "kotlin",
  kts: "kotlin",
  java: "java",
  cs: "csharp",
  csx: "csharp",
  c: "c",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  "c++": "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  "h++": "cpp",
  ipp: "cpp",
  tpp: "cpp",
  inl: "cpp",
  m: "objectivec",
  mm: "objectivec",
  swift: "swift",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  sql: "sql",
  rb: "ruby",
  rake: "ruby",
  php: "php",
  lua: "lua",
  pl: "perl",
  pm: "perl",
  r: "r",
  vb: "vbnet",
  mk: "makefile",
  ino: "arduino",
  diff: "diff",
  patch: "diff",
  dockerfile: "docker",
};
const filenames: Record<string, string> = {
  dockerfile: "docker",
  containerfile: "docker",
  makefile: "makefile",
  gnumakefile: "makefile",
  gemfile: "ruby",
  rakefile: "ruby",
  ".bashrc": "bash",
  ".bash_profile": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  ".gitconfig": "ini",
  ".editorconfig": "ini",
};

export function syntaxLanguageForFile(path: string): string | undefined {
  const filename = path.split(/[\\/]/).at(-1) ?? "";
  const lower = filename.toLowerCase();
  if (Object.hasOwn(filenames, lower)) return filenames[lower];
  if (/^(?:dockerfile|containerfile)\./.test(lower)) return "docker";
  const extension = filename.match(/\.([^./\\]+)$/)?.[1];
  if (extension === "C") return "cpp";
  const key = extension?.toLowerCase();
  return key && Object.hasOwn(extensions, key) ? extensions[key] : undefined;
}
