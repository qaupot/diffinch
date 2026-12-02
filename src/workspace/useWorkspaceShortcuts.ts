import { useEffect, useEffectEvent, type RefObject } from "react";
import { mac } from "../lib/git";
import { isComposing } from "../lib/keyboard";
import type { View } from "./types";

export function useWorkspaceShortcuts({
  active,
  isEmpty,
  modalOpen,
  view,
  changesVisible = view === "changes",
  searchInput,
  onDismiss,
  onOpen,
  onRefresh,
  onFind,
  onFilterFiles,
  onCommit,
  onSettings,
}: {
  active: boolean;
  isEmpty: boolean;
  modalOpen: boolean;
  view: View;
  changesVisible?: boolean;
  searchInput: RefObject<HTMLInputElement | null>;
  onDismiss: () => void;
  onOpen: () => void;
  onRefresh: () => void;
  onFind: () => void;
  onFilterFiles: () => void;
  onCommit: () => void;
  onSettings: () => void;
}) {
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isComposing(event)) return;
    // App-level dialogs (including About) must also block repository actions.
    if (document.querySelector("dialog[open]")) return;
    if (event.key === "Escape" && !modalOpen) onDismiss();
    if (!(mac ? event.metaKey : event.ctrlKey) || event.altKey || modalOpen) return;
    const key = event.key.toLowerCase();
    if (isEmpty && key !== "o") return;
    if (key === "o") {
      event.preventDefault();
      onOpen();
    } else if (key === "r") {
      event.preventDefault();
      onRefresh();
    } else if (key === "f" && event.shiftKey) {
      event.preventDefault();
      onFind();
    } else if (key === "f") {
      event.preventDefault();
      if (
        view === "history" ||
        view === "find" ||
        view === "activity" ||
        view === "conflictDrafts" ||
        view === "compare" ||
        view === "syncPreview" ||
        view === "reflog" ||
        view === "fileHistory"
      ) {
        searchInput.current?.focus();
        searchInput.current?.select();
      } else if (view === "changes") {
        onFilterFiles();
        window.setTimeout(() => searchInput.current?.focus(), 0);
      } else onFind();
    } else if (key === "enter" && !event.shiftKey && changesVisible) {
      event.preventDefault();
      onCommit();
    } else if (key === ",") {
      event.preventDefault();
      onSettings();
    }
  });

  useEffect(() => {
    if (!active) return;
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
}
