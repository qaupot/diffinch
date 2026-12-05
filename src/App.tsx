import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import Notice from "./Notice";
import type { PaneAxis } from "./PaneDivider";
import GitModal from "./dialogs/GitModal";
import About from "./dialogs/About";
import { LocaleContext, localeKey, readLocale, useTranslation } from "./i18n";
import type { Locale } from "./i18n/messages";
import { native } from "./lib/git";
import { isComposing } from "./lib/keyboard";
import { preferences } from "./lib/preferences";
import RepositoryTabs from "./workspace/RepositoryTabs";
import RepositoryWorkspace from "./workspace/RepositoryWorkspace";
import { readTheme } from "./workspace/preferences";
import type { RepositoryTab } from "./workspace/types";
import { useRepositorySession } from "./workspace/useRepositorySession";
import { useExitGuard } from "./workspace/useExitGuard";

const themeKey = "diffinch.theme";
const sidebarWidthKey = "diffinch.sidebarWidth";
const changesWidthKey = "diffinch.changesWidth";
const fileSplitKey = "diffinch.fileSplit";
const historyWidthKey = "diffinch.historyWidth";
const historyHeightKey = "diffinch.historyHeight";

function usePaneSize(key: string, maximum = Infinity) {
  const [size, setSize] = useState(() => {
    const stored = Number(preferences.getItem(key));
    return Number.isFinite(stored) && stored > 0 && stored < maximum ? stored : null;
  });
  const saveSize = useCallback(
    (value: number | null) => {
      setSize(value);
      if (value === null) preferences.removeItem(key);
      else preferences.setItem(key, String(value));
    },
    [key],
  );
  return [size, saveSize] as const;
}

export default function App() {
  const [locale, setLocale] = useState(readLocale);
  useLayoutEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const changeLocale = useCallback((next: Locale) => {
    preferences.setItem(localeKey, next);
    setLocale(next);
  }, []);

  return (
    <LocaleContext.Provider value={locale}>
      <AppShell locale={locale} setLocale={changeLocale} />
    </LocaleContext.Provider>
  );
}

function AppShell({ locale, setLocale }: { locale: Locale; setLocale: (locale: Locale) => void }) {
  const { t } = useTranslation();
  const closeDescriptionId = useId();
  const storageError = useSyncExternalStore(preferences.subscribe, preferences.getError);
  const [aboutOpen, setAboutOpen] = useState(false);
  useEffect(() => {
    if (!native) return;
    let disposed = false;
    const listener = listen("show-about", () => {
      if (!disposed) setAboutOpen(true);
    });
    void listener.catch((error: unknown) =>
      console.warn("Could not listen for the About menu.", error),
    );
    return () => {
      disposed = true;
      void listener.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);
  const [split, setSplit] = useState(() => preferences.getItem("diffinch.layout") === "split");
  const [changesWidth, saveChangesWidth] = usePaneSize(changesWidthKey);
  const [fileSplit, saveFileSplit] = usePaneSize(fileSplitKey, 1);
  const [sidebarWidth, saveSidebarWidth] = usePaneSize(sidebarWidthKey);
  const [historyWidth, saveHistoryWidth] = usePaneSize(historyWidthKey);
  const [historyHeight, saveHistoryHeight] = usePaneSize(historyHeightKey);
  const [theme, setTheme] = useState(() => readTheme(preferences.getItem(themeKey)));
  const {
    tabs,
    activePath,
    setSession,
    restoreError,
    dismissRestoreError,
    recents,
    acceptRepo,
    closeTab,
    reorderTab,
    forgetWorktree,
  } = useRepositorySession();
  const activateRepository = useCallback(
    (path: string) => {
      if (path)
        setSession((current) =>
          current.activePath === path ? current : { ...current, activePath: path },
        );
    },
    [setSession],
  );
  const exitGuard = useExitGuard(closeTab, activateRepository);
  const closeGuardedTab = exitGuard.closeTab;
  const closeWorktree = useCallback(
    (path: string) => closeGuardedTab(path, forgetWorktree),
    [closeGuardedTab, forgetWorktree],
  );
  const openAbout = useCallback(() => setAboutOpen(true), []);
  const [repositoryControls, setRepositoryControls] = useState<HTMLDivElement | null>(null);
  const [syncControls, setSyncControls] = useState<HTMLDivElement | null>(null);
  const [changeCounts, setChangeCounts] = useState<ReadonlyMap<RepositoryTab, number>>(
    () => new Map(),
  );
  const reportChangeCount = useCallback((tab: RepositoryTab, count: number | null) => {
    setChangeCounts((current) => {
      if (count === null ? !current.has(tab) : current.get(tab) === count) return current;
      const next = new Map(current);
      if (count === null) next.delete(tab);
      else next.set(tab, count);
      return next;
    });
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    preferences.setItem(themeKey, theme);
    if (native) {
      void Promise.resolve()
        .then(() => getCurrentWindow().setTheme(theme === "dark" ? "dark" : "light"))
        .catch((error: unknown) => console.warn("Could not update the window appearance.", error));
    }
  }, [theme]);

  const setLayout = useCallback((value: boolean) => {
    setSplit(value);
    preferences.setItem("diffinch.layout", value ? "split" : "unified");
  }, []);

  const saveHistorySize = useCallback(
    (size: number | null, axis: PaneAxis) => {
      if (axis === "height") saveHistoryHeight(size);
      else saveHistoryWidth(size);
    },
    [saveHistoryHeight, saveHistoryWidth],
  );

  const repositoryTabs = (
    <RepositoryTabs
      tabs={tabs}
      changeCounts={changeCounts}
      activePath={activePath}
      onSelect={activateRepository}
      onClose={exitGuard.closeTab}
      onReorder={reorderTab}
    />
  );

  return (
    <div
      className="app-shell"
      onKeyDownCapture={(event) => {
        if (!isComposing(event.nativeEvent)) return;
        // IME keys belong to text entry, including Enter's implicit form submit.
        if (event.key === "Enter") event.preventDefault();
        event.stopPropagation();
      }}
      style={
        {
          "--sidebar-saved-width": sidebarWidth === null ? undefined : `${sidebarWidth}px`,
          "--changes-width": changesWidth === null ? undefined : `${changesWidth}px`,
          "--file-split": fileSplit ?? undefined,
          "--history-width": historyWidth === null ? undefined : `${historyWidth}px`,
          "--history-height": historyHeight === null ? undefined : `${historyHeight}px`,
        } as CSSProperties
      }
    >
      <div className="repository-tabs">
        <div className="repository-tab-controls" role="group" aria-label={t("openRepositories")}>
          {repositoryTabs}
          <div ref={setRepositoryControls} className="repository-controls-host" />
        </div>
        <div ref={setSyncControls} className="repository-controls-host" />
      </div>
      {(tabs.length ? tabs : [emptyTab]).map((tab) => (
        <RepositoryWorkspace
          key={tab.snapshot.path}
          tab={tab}
          active={tab.snapshot.path === (activePath ?? "")}
          restoring={activePath === null}
          acceptRepo={acceptRepo}
          forgetWorktree={closeWorktree}
          repositoryControls={repositoryControls}
          syncControls={syncControls}
          onActivate={activateRepository}
          recents={recents}
          split={split}
          setLayout={setLayout}
          saveChangesWidth={saveChangesWidth}
          saveSidebarWidth={saveSidebarWidth}
          saveFileSplit={saveFileSplit}
          saveHistorySize={saveHistorySize}
          theme={theme}
          setTheme={setTheme}
          locale={locale}
          setLocale={setLocale}
          onAbout={openAbout}
          onUnsavedChange={exitGuard.report}
          onOperationChange={exitGuard.reportOperation}
          onChangeCount={reportChangeCount}
        />
      ))}
      {exitGuard.target !== null && (
        <GitModal
          title={t(exitGuard.target.kind === "app" ? "quitUnsavedTitle" : "closeUnsavedTitle")}
          onClose={exitGuard.cancel}
          descriptionId={
            exitGuard.target.kind === "app"
              ? closeDescriptionId
              : `${closeDescriptionId} ${closeDescriptionId}-path`
          }
        >
          <div className="modal-form">
            <p id={closeDescriptionId}>
              {t(exitGuard.target.kind === "app" ? "quitUnsavedHelp" : "closeUnsavedHelp")}
            </p>
            {exitGuard.target.kind === "tab" && (
              <p className="close-target-path" id={`${closeDescriptionId}-path`}>
                <code>{exitGuard.target.path}</code>
              </p>
            )}
            <div className="modal-actions">
              <button className="plain-button" onClick={exitGuard.cancel}>
                {t("keepEditing")}
              </button>
              <button className="primary-button danger" onClick={exitGuard.confirm}>
                {t(exitGuard.target.kind === "app" ? "discardAndQuit" : "discardAndCloseTab")}
              </button>
            </div>
          </div>
        </GitModal>
      )}
      {aboutOpen && <About onClose={() => setAboutOpen(false)} />}
      {exitGuard.error && (
        <Notice message={exitGuard.error} error onDismiss={exitGuard.dismissError} />
      )}
      {storageError ? (
        <Notice message={{ key: storageError }} error onDismiss={preferences.dismissError} />
      ) : (
        restoreError && <Notice message={restoreError} error onDismiss={dismissRestoreError} />
      )}
    </div>
  );
}

const emptyTab: RepositoryTab = {
  snapshot: {
    path: "",
    name: "",
    status: { branch: null, upstream: null, head: null, ahead: 0, behind: 0, files: [] },
    branches: [],
    worktrees: [],
    commits: [],
    historyCursor: null,
    hasOlderCommits: false,
    stashes: [],
    tags: [],
    remotes: [],
    operation: null,
    pushLease: null,
    settings: { name: "", email: "", signCommits: false, signingFormat: "", signingKey: "" },
  },
};
