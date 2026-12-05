import { useEffect, useRef, useState } from "react";
import { errorMessage, type LocalizedMessage } from "../i18n";
import { git, type SigningPrompt } from "../lib/git";

type Session = { id: string; signingKey: string; promptId: number | null; waiting: boolean };
type Prompt = { signingKey: string; busy: boolean; error: LocalizedMessage | null };

export function useSigningPassphrase(path: string) {
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const active = useRef<Session | null>(null);

  useEffect(
    () => () => {
      const session = active.current;
      active.current = null;
      setPrompt(null);
      if (session) void git.cancelTransfer(session.id).catch(() => {});
    },
    [path],
  );

  async function answer(passphrase: string | null) {
    const session = active.current;
    if (!session || session.promptId === null || (passphrase !== null && !session.waiting)) return;
    const wasWaiting = session.waiting;
    session.waiting = false;
    const promptId = session.promptId;
    setPrompt({ signingKey: session.signingKey, busy: true, error: null });
    try {
      if (passphrase === null) await git.cancelTransfer(session.id);
      else await git.answerSigningPrompt({ id: session.id, promptId, passphrase });
    } catch (error) {
      if (active.current !== session || session.promptId !== promptId) return;
      session.waiting = passphrase === null ? wasWaiting : true;
      setPrompt({
        signingKey: session.signingKey,
        busy: !session.waiting,
        error: errorMessage(error),
      });
    }
  }

  async function run<T>(
    id: string,
    signingKey: string,
    start: (onPrompt: (prompt: SigningPrompt) => void) => Promise<T>,
  ) {
    const session: Session = { id, signingKey, promptId: null, waiting: false };
    active.current = session;
    try {
      return await start((request) => {
        if (
          active.current !== session ||
          (session.promptId !== null && request.promptId <= session.promptId)
        )
          return;
        session.promptId = request.promptId;
        session.waiting = true;
        setPrompt({
          signingKey,
          busy: false,
          error: request.retry ? { key: "incorrectSigningPassphrase" } : null,
        });
      });
    } finally {
      if (active.current === session) {
        active.current = null;
        setPrompt(null);
      }
    }
  }

  return { prompt, run, answer };
}
