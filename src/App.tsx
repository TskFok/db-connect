import { DeferredFeature } from "./components/common/DeferredFeatureBoundary";
import { useShallow } from "zustand/react/shallow";
import { useEffect, useState } from "react";
import {
  DiffOutlined,
  SyncOutlined,
  SwapOutlined,
  PlusOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import { Button, message } from "antd";
import { ConnectionList } from "./components/connection/ConnectionList";
import { ConnectionForm } from "./components/connection/ConnectionForm";
import { DatabaseTree } from "./components/database/DatabaseTree";
import { DatabaseOverview } from "./components/database/DatabaseOverview";
import { TableContent } from "./components/table/TableContent";
import { TableTabsBar } from "./components/table/TableTabsBar";
import { SqlEditor } from "./components/sql/SqlEditorLazy";
import { ErrorBoundary } from "./components/common/ErrorBoundary";
import { GlobalLoadingBar } from "./components/common/GlobalLoadingBar";
import { ProjectIntroTrigger } from "./components/common/ProjectIntroTrigger";
import { IdleTimeoutSetting } from "./components/common/IdleTimeoutSetting";
import { WindowLaunchSetting } from "./components/common/WindowLaunchSetting";
import { CommandPalette } from "./components/common/CommandPalette";
import { AppTitlebar } from "./components/layout/AppTitlebar";
import {
  AppIconRail,
  type SidebarPanelMode,
} from "./components/layout/AppIconRail";
import { useSidebarResize } from "./hooks/useSidebarResize";
import { useIdleDisconnect } from "./hooks/useIdleDisconnect";
import { useWindowLaunchState } from "./hooks/useWindowLaunchState";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts";
import { useGlobalErrorHandler } from "./hooks/useGlobalErrorHandler";
import { useConnectionRecovery } from "./hooks/useConnectionRecovery";
import { useConnectionStore } from "./stores/connectionStore";
import { useDatabaseStore } from "./stores/databaseStore";
import { isConnectionLostError } from "./utils/connectionErrors";
import { setActiveViewBreadcrumb } from "./utils/crashBreadcrumbs";
import {
  useSettingsStore,
  SIDEBAR_WIDTH_MIN,
  SIDEBAR_WIDTH_MAX,
} from "./stores/settingsStore";

const loadProjectIntro = () =>
  import("./components/common/ProjectIntroModal").then((module) => ({
    default: module.ProjectIntroModal,
  }));
const loadShortcutsHelp = () =>
  import("./components/common/ShortcutsHelpModal").then((module) => ({
    default: module.ShortcutsHelpModal,
  }));
const loadDatabaseCompare = () =>
  import("./components/databaseCompare/DatabaseCompareModal").then(
    (module) => ({ default: module.DatabaseCompareModal })
  );

const loadDataTaskPanel = () =>
  import("./components/dataTasks/DataTaskPanel").then((module) => ({
    default: module.DataTaskPanel,
  }));

const isMac =
  typeof navigator !== "undefined" && navigator.platform.includes("Mac");
const modLabel = isMac ? "⌘" : "Ctrl";

function BrandLogoSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <ellipse cx="12" cy="6" rx="7.5" ry="3" />
      <path d="M4.5 6v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6" />
      <path d="M4.5 12v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6" />
    </svg>
  );
}

function ConnectedEmptyState({
  connectionName,
  host,
  port,
  onOpenPalette,
}: {
  connectionName: string;
  host: string;
  port: number;
  onOpenPalette: () => void;
}) {
  return (
    <div className="welcome-empty">
      <div className="welcome-logo">
        <BrandLogoSvg />
      </div>
      <h2 className="welcome-title">已连接到 {connectionName}</h2>
      {host && (
        <div className="welcome-meta-pill">
          <span className="app-status-dot" />
          <span>
            {host}
            {port ? `:${port}` : ""}
          </span>
        </div>
      )}
      <p className="welcome-subtitle">
        点击左侧对象树中的数据库浏览表与视图，或按下快捷键快速搜索对象与执行 SQL
      </p>
      <Button icon={<SearchOutlined />} onClick={onOpenPalette}>
        快速搜索对象 ({modLabel}K)
      </Button>
    </div>
  );
}

function AppInner() {
  const {
    activeConnection,
    showConnectionForm,
    loading: connectionLoading,
    error,
    clearError,
    loadSavedConnections,
    showNewConnectionForm,
  } = useConnectionStore(
    useShallow((s) => ({
      activeConnection: s.activeConnection,
      showConnectionForm: s.showConnectionForm,
      loading: s.loading,
      error: s.error,
      clearError: s.clearError,
      loadSavedConnections: s.loadSavedConnections,
      showNewConnectionForm: s.showNewConnectionForm,
    }))
  );

  const {
    selectedDatabase,
    selectedTable,
    openTabs,
    activeTabIndex,
    viewMode,
    treeLoading,
    structureLoading,
    tableContentActiveTab,
  } = useDatabaseStore(
    useShallow((s) => ({
      selectedDatabase: s.selectedDatabase,
      selectedTable: s.selectedTable,
      openTabs: s.openTabs,
      activeTabIndex: s.activeTabIndex,
      viewMode: s.viewMode,
      treeLoading: s.treeLoading,
      structureLoading: s.structureLoading,
      tableContentActiveTab: s.tableContentActiveTab,
    }))
  );

  const sidebarWidth = useSettingsStore((s) => s.sidebarWidth);
  const setSidebarWidth = useSettingsStore((s) => s.setSidebarWidth);
  const { siderRef, onMouseDown: handleResizeStart } = useSidebarResize({
    width: sidebarWidth,
    minWidth: SIDEBAR_WIDTH_MIN,
    maxWidth: SIDEBAR_WIDTH_MAX,
    onCommit: setSidebarWidth,
  });

  const [messageApi, contextHolder] = message.useMessage();
  const [introVisible, setIntroVisible] = useState(false);
  const [compareVisible, setCompareVisible] = useState(false);
  const [dataTaskKind, setDataTaskKind] = useState<"row_sync" | "transfer">(
    "row_sync"
  );
  const [dataTaskVisible, setDataTaskVisible] = useState(false);
  const [paletteVisible, setPaletteVisible] = useState(false);
  const [sidebarMode, setSidebarMode] = useState<SidebarPanelMode>("explorer");

  useWindowLaunchState();

  // 全局错误监听
  useGlobalErrorHandler(messageApi);

  // 全局快捷键
  const { shortcutsVisible, setShortcutsVisible } = useKeyboardShortcuts();

  // ⌘K / Ctrl+K 打开命令面板
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteVisible((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 建立连接后自动切回对象浏览器
  useEffect(() => {
    if (activeConnection && !showConnectionForm) {
      setSidebarMode("explorer");
    }
  }, [activeConnection, showConnectionForm]);

  // 长时间空闲后自动断开连接，减少凭据驻留时间
  useIdleDisconnect((msg) => messageApi.info(msg));

  // 屏幕休眠 / 网络恢复后探测连接，失效则自动清理，避免页面停留在"已死却显示已连接"状态
  useConnectionRecovery((msg) => messageApi.warning(msg));

  // 初始加载已保存的连接
  useEffect(() => {
    loadSavedConnections();
  }, [loadSavedConnections]);

  // 显示错误信息；若错误形态属于"连接已死"，则同时把当前活跃连接强制清理，
  // 让用户可以直接点击连接重新建立，而不必关闭页面再来。
  useEffect(() => {
    if (!error) return;
    messageApi.error({
      content: (
        <div
          style={{
            display: "inline-block",
            verticalAlign: "top",
            textAlign: "left",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            maxWidth: "min(720px, calc(100vw - 80px))",
            maxHeight: "min(360px, 50vh)",
            overflowY: "auto",
          }}
        >
          {error}
        </div>
      ),
      duration: 8,
    });
    if (isConnectionLostError(error)) {
      const { activeConnId, forceCleanupConnection } =
        useConnectionStore.getState();
      if (activeConnId) {
        void forceCleanupConnection(activeConnId);
      }
    }
    clearError();
  }, [error, messageApi, clearError]);

  useEffect(() => {
    if (showConnectionForm) {
      setActiveViewBreadcrumb("connection-form");
      return;
    }

    if (!activeConnection) {
      setActiveViewBreadcrumb("connection-list");
      return;
    }

    const activeTab = openTabs[activeTabIndex];
    if (viewMode === "overview" && selectedDatabase) {
      setActiveViewBreadcrumb("database-overview", {
        connection: activeConnection.config.name,
        database: selectedDatabase,
        source: activeTab?.type === "sql" ? "sql-tab" : undefined,
      });
      return;
    }

    if (activeTab?.type === "sql") {
      setActiveViewBreadcrumb("sql-tab", {
        connection: activeConnection.config.name,
        database: selectedDatabase,
        tab_id: activeTab.id,
      });
      return;
    }

    if (activeTab?.type === "table") {
      setActiveViewBreadcrumb("table-content", {
        connection: activeConnection.config.name,
        database: activeTab.database,
        table: activeTab.table,
        tab: tableContentActiveTab,
      });
      return;
    }

    if (selectedDatabase) {
      setActiveViewBreadcrumb("database-overview", {
        connection: activeConnection.config.name,
        database: selectedDatabase,
      });
      return;
    }

    setActiveViewBreadcrumb("connection-home", {
      connection: activeConnection.config.name,
    });
  }, [
    activeConnection,
    activeTabIndex,
    openTabs,
    selectedDatabase,
    selectedTable,
    showConnectionForm,
    viewMode,
    tableContentActiveTab,
  ]);

  // 是否有任何全局加载状态
  const isGlobalLoading = connectionLoading || treeLoading || structureLoading;
  const showDatabaseTree =
    Boolean(activeConnection) &&
    !showConnectionForm &&
    sidebarMode === "explorer";

  return (
    <div className="app-shell" onContextMenu={(e) => e.preventDefault()}>
      {contextHolder}

      {/* 全局加载条 */}
      <GlobalLoadingBar loading={isGlobalLoading} />

      {/* 顶部标题栏 */}
      <AppTitlebar
        onOpenPalette={() => setPaletteVisible(true)}
        onOpenShortcuts={() => setShortcutsVisible(true)}
        onShowConnections={() => setSidebarMode("connections")}
        onShowExplorer={() => setSidebarMode("explorer")}
      />

      {/* 命令面板 (⌘K) */}
      <CommandPalette
        open={paletteVisible}
        onClose={() => setPaletteVisible(false)}
        onOpenCompare={() => setCompareVisible(true)}
        onOpenDataSync={() => {
          setDataTaskKind("row_sync");
          setDataTaskVisible(true);
        }}
        onOpenDataTransfer={() => {
          setDataTaskKind("transfer");
          setDataTaskVisible(true);
        }}
        onOpenShortcuts={() => setShortcutsVisible(true)}
        onSelectExplorer={() => setSidebarMode("explorer")}
      />

      {/* 懒加载弹窗 */}
      <DeferredFeature
        active={shortcutsVisible}
        loader={loadShortcutsHelp}
        onClose={() => setShortcutsVisible(false)}
        modal
      >
        {(Feature) => (
          <Feature
            open={shortcutsVisible}
            onClose={() => setShortcutsVisible(false)}
          />
        )}
      </DeferredFeature>
      <DeferredFeature
        active={introVisible}
        loader={loadProjectIntro}
        onClose={() => setIntroVisible(false)}
        modal
      >
        {(Feature) => (
          <Feature open={introVisible} onClose={() => setIntroVisible(false)} />
        )}
      </DeferredFeature>
      <DeferredFeature
        active={compareVisible}
        loader={loadDatabaseCompare}
        onClose={() => setCompareVisible(false)}
        modal
      >
        {(Feature) => (
          <Feature
            open={compareVisible}
            onClose={() => setCompareVisible(false)}
          />
        )}
      </DeferredFeature>

      <DeferredFeature
        active={dataTaskVisible}
        loader={loadDataTaskPanel}
        onClose={() => setDataTaskVisible(false)}
        modal
      >
        {(Feature) => (
          <Feature
            open={dataTaskVisible}
            kind={dataTaskKind}
            onClose={() => setDataTaskVisible(false)}
          />
        )}
      </DeferredFeature>

      {/* 主体区域：左侧暗色图标栏 + 可调宽对象树/连接列表 + 主工作区 */}
      <div className="app-body">
        <AppIconRail
          sidebarMode={sidebarMode}
          onSelectExplorer={() => setSidebarMode("explorer")}
          onSelectConnections={() => setSidebarMode("connections")}
          onOpenCompare={() => setCompareVisible(true)}
          onOpenDataSync={() => {
            setDataTaskKind("row_sync");
            setDataTaskVisible(true);
          }}
          onOpenDataTransfer={() => {
            setDataTaskKind("transfer");
            setDataTaskVisible(true);
          }}
          onOpenShortcuts={() => setShortcutsVisible(true)}
        />

        {/* 左侧边栏（可拖拽调整宽度） */}
        <div
          ref={siderRef}
          className="app-resizable-sider"
          style={{
            flex: `0 0 ${sidebarWidth}px`,
            width: sidebarWidth,
            minWidth: SIDEBAR_WIDTH_MIN,
            maxWidth: SIDEBAR_WIDTH_MAX,
          }}
        >
          <div style={{ flex: 1, overflow: "hidden", minWidth: 0 }}>
            {showDatabaseTree ? <DatabaseTree /> : <ConnectionList />}
          </div>
          <div
            className="app-sider-resize-handle"
            onMouseDown={handleResizeStart}
            title="拖拽调整宽度"
          />
        </div>

        {/* 主内容工作区 */}
        <main className="app-workspace">
          {showConnectionForm ? (
            <div className="connection-form-page">
              <ConnectionForm />
            </div>
          ) : activeConnection ? (
            openTabs.length > 0 ? (
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: "flex",
                  flexDirection: "column",
                }}
              >
                <TableTabsBar />
                {(() => {
                  const activeTab = openTabs[activeTabIndex];
                  // overview：点击数据库后展示表列表，不随激活标签跳转
                  if (viewMode === "overview" && selectedDatabase) {
                    return (
                      <div
                        style={{
                          flex: 1,
                          minHeight: 0,
                          display: "flex",
                          flexDirection: "column",
                        }}
                      >
                        <DatabaseOverview />
                      </div>
                    );
                  }
                  if (activeTab?.type === "sql") {
                    return (
                      <div className="sql-editor-pane">
                        <SqlEditor key={activeTab.id} tabId={activeTab.id} />
                      </div>
                    );
                  }
                  if (
                    activeTab?.type === "table" &&
                    selectedDatabase &&
                    selectedTable
                  ) {
                    return (
                      <TableContent
                        key={`${selectedDatabase}|${selectedTable}`}
                      />
                    );
                  }
                  return selectedDatabase ? (
                    <div
                      style={{
                        flex: 1,
                        minHeight: 0,
                        display: "flex",
                        flexDirection: "column",
                      }}
                    >
                      <DatabaseOverview />
                    </div>
                  ) : (
                    <ConnectedEmptyState
                      connectionName={activeConnection.config.name}
                      host={activeConnection.config.host}
                      port={activeConnection.config.port}
                      onOpenPalette={() => setPaletteVisible(true)}
                    />
                  );
                })()}
              </div>
            ) : selectedDatabase ? (
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: "flex",
                  flexDirection: "column",
                }}
              >
                <DatabaseOverview />
              </div>
            ) : (
              <ConnectedEmptyState
                connectionName={activeConnection.config.name}
                host={activeConnection.config.host}
                port={activeConnection.config.port}
                onOpenPalette={() => setPaletteVisible(true)}
              />
            )
          ) : (
            <div className="welcome-empty">
              <div className="welcome-logo">
                <BrandLogoSvg />
              </div>
              <h1 className="welcome-title">DB Connect</h1>
              <p className="welcome-subtitle">
                选择左侧已保存的连接快速接入，或新建 MySQL、PostgreSQL、SQLite、SQL
                Server、ClickHouse 连接
              </p>
              <Button
                type="primary"
                icon={<PlusOutlined />}
                onClick={showNewConnectionForm}
              >
                新建连接
              </Button>
              <div className="welcome-shortcuts">
                <span>
                  <span className="shortcut-key">{modLabel}</span> +{" "}
                  <span className="shortcut-key">K</span> 命令面板
                </span>
                <span>
                  <span className="shortcut-key">{modLabel}</span> +{" "}
                  <span className="shortcut-key">N</span> 新建连接
                </span>
                <span>
                  <span className="shortcut-key">{modLabel}</span> +{" "}
                  <span className="shortcut-key">/</span> 查看全部快捷键
                </span>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* 底部状态栏 */}
      <footer className="app-statusbar">
        <div className="app-sb-left">
          {activeConnection ? (
            <>
              <span className="app-sb-conn">
                <span className="app-status-dot" />
                <span>已连接</span>
                <strong>
                  {activeConnection.config.host
                    ? `${activeConnection.config.host}:${activeConnection.config.port}`
                    : activeConnection.config.name}
                </strong>
                {activeConnection.config.database && (
                  <span>/ {activeConnection.config.database}</span>
                )}
              </span>
              {selectedDatabase && selectedTable && (
                <>
                  <span className="app-sb-div" />
                  <span className="app-sb-meta">
                    {selectedDatabase}.{selectedTable}
                  </span>
                </>
              )}
              {activeConnection.config.ssh && (
                <>
                  <span className="app-sb-div" />
                  <span className="app-sb-meta">
                    SSH: {activeConnection.config.ssh.host}
                  </span>
                </>
              )}
            </>
          ) : (
            <span className="app-sb-conn">
              <span className="app-status-dot offline" />
              <span>未连接</span>
            </span>
          )}
        </div>

        <div className="app-sb-right">
          <Button
            type="text"
            size="small"
            icon={<DiffOutlined />}
            aria-label="数据库对比"
            onClick={() => setCompareVisible(true)}
          >
            数据库对比
          </Button>
          <Button
            type="text"
            size="small"
            icon={<SyncOutlined />}
            aria-label="数据同步"
            onClick={() => {
              setDataTaskKind("row_sync");
              setDataTaskVisible(true);
            }}
          >
            数据同步
          </Button>
          <Button
            type="text"
            size="small"
            icon={<SwapOutlined />}
            aria-label="数据传输"
            onClick={() => {
              setDataTaskKind("transfer");
              setDataTaskVisible(true);
            }}
          >
            数据传输
          </Button>
          <span className="app-sb-div" />
          <WindowLaunchSetting />
          <IdleTimeoutSetting />
          <ProjectIntroTrigger onOpen={() => setIntroVisible(true)} />
        </div>
      </footer>
    </div>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <AppInner />
    </ErrorBoundary>
  );
}

export default App;
