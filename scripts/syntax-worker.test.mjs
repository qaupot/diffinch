import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { build } from "vite";

test(
  "the production syntax worker highlights source without a DOM",
  { timeout: 10_000 },
  async (t) => {
    const bundle = await build({
      configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
      logLevel: "silent",
      build: { write: false },
    });
    const outputs = Array.isArray(bundle) ? bundle : [bundle];
    const asset = outputs
      .flatMap((output) => output.output)
      .find((entry) => /^assets\/syntax\.worker-.*\.js$/.test(entry.fileName));
    assert.ok(asset, "The syntax worker must be emitted as a separate asset");
    const source =
      typeof asset.source === "string" ? asset.source : Buffer.from(asset.source).toString("utf8");
    const worker = new Worker(
      `const { parentPort } = require("node:worker_threads");
     globalThis.self = { postMessage: (data) => parentPort.postMessage(data) };
     ${source}
     parentPort.on("message", (data) => self.onmessage({ data }));`,
      { eval: true },
    );
    t.after(() => worker.terminate());
    const code = 'const message = "<b>&copy; 한글 😀</b>";';
    const response = new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    worker.postMessage({
      title: "app.ts",
      files: [
        {
          label: "app.ts",
          meta: [],
          hunks: [
            {
              index: 0,
              label: "@@ -0,0 +1 @@",
              lines: [{ kind: "insert", index: 0, next: 1, text: code }],
            },
          ],
        },
      ],
    });
    const lines = await response;
    assert.equal(lines.length, 1);
    assert.deepEqual(
      lines[0].after.map(({ start, end, kind }) => ({ text: code.slice(start, end), kind })),
      [
        { text: "const", kind: "keyword" },
        { text: '"<b>&copy; 한글 😀</b>"', kind: "string" },
      ],
    );
  },
);
