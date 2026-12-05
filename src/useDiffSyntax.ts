import { useEffect, useState } from "react";
import type { PatchFile } from "./lib/patch";
import { syntaxLanguageForFile, type SyntaxLine, type SyntaxRequest } from "./lib/syntax";

const empty: ReadonlyMap<string, SyntaxLine> = new Map();

export function useDiffSyntax(files: PatchFile[], title: string, enabled: boolean) {
  const [result, setResult] = useState<{
    files: PatchFile[];
    title: string;
    lines: ReadonlyMap<string, SyntaxLine>;
  }>();
  const complete = result?.files === files && result.title === title;
  useEffect(() => {
    if (!enabled || complete || !files.some((file) => syntaxLanguageForFile(file.label || title)))
      return;
    let worker: Worker | undefined;
    let stopped = false;
    let timeout = 0;
    function stop() {
      stopped = true;
      window.clearTimeout(timeout);
      worker?.terminate();
    }
    try {
      worker = new Worker(new URL("./lib/syntax.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event: MessageEvent<SyntaxLine[]>) => {
        if (stopped) return;
        setResult({
          files,
          title,
          lines: new Map(event.data.map((line) => [`${line.hunk}:${line.index}`, line])),
        });
        stop();
      };
      worker.onerror = stop;
      worker.onmessageerror = stop;
      timeout = window.setTimeout(stop, 2000);
      worker.postMessage({ files, title } satisfies SyntaxRequest);
    } catch {
      // A failed or unavailable worker leaves the plain Diff fully usable.
      stop();
      return;
    }
    return stop;
  }, [files, title, enabled, complete]);
  return complete ? result.lines : empty;
}
