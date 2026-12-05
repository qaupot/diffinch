import { useId, useLayoutEffect, useRef } from "react";
import { useTranslation } from "../i18n";
import { X } from "../icons";
import OperationProgress from "../workspace/OperationProgress";

export default function GitModal({
  title,
  onClose,
  children,
  className,
  descriptionId,
  closeDisabled = false,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
  descriptionId?: string;
  closeDisabled?: boolean;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className={className}
      onCancel={(event) => {
        event.preventDefault();
        if (!closeDisabled) onClose();
      }}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <div className="modal-title">
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="icon-button"
          title={t("close")}
          aria-label={t("close")}
          disabled={closeDisabled}
          onClick={onClose}
        >
          <X size={17} />
        </button>
      </div>
      {children}
      <OperationProgress />
    </dialog>
  );
}
