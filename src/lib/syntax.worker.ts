import { highlightPatch } from "./syntax-highlight";
import type { SyntaxRequest } from "./syntax";

self.onmessage = (event: MessageEvent<SyntaxRequest>) => {
  self.postMessage(highlightPatch(event.data));
};
