import { useEffect, useRef } from "react";
import { useTranslation, type LocalizedMessage } from "../i18n";
import GitModal from "./GitModal";

export default function SigningPassphrase({
  signingKey,
  busy = false,
  error = null,
  onAnswer,
}: {
  signingKey: string;
  busy?: boolean;
  error?: LocalizedMessage | null;
  onAnswer: (passphrase: string | null) => void;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!busy) input.current?.focus();
  }, [busy]);
  function answer(passphrase: string | null) {
    if (input.current) input.current.value = "";
    onAnswer(passphrase);
  }
  return (
    <GitModal title={t("signCommit")} onClose={() => answer(null)}>
      <form
        className="modal-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          answer(input.current?.value ?? "");
        }}
      >
        <p className="modal-description">{t("signingPassphraseDescription")}</p>
        {signingKey && (
          <p className="modal-description">
            {t("signingKey")}: {signingKey}
          </p>
        )}
        <label>
          {t("signingPassphrase")}
          <input
            ref={input}
            type="password"
            autoComplete="off"
            spellCheck={false}
            maxLength={4096}
            disabled={busy}
            aria-invalid={!!error}
            autoFocus
          />
        </label>
        {error && (
          <p className="modal-error" role="alert">
            {t(error.key, error.values)}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="plain-button" onClick={() => answer(null)}>
            {t("cancel")}
          </button>
          <button type="submit" className="primary-button" disabled={busy}>
            {t(busy ? "working" : "signCommit")}
          </button>
        </div>
      </form>
    </GitModal>
  );
}
