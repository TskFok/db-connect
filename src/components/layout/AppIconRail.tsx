import { Tooltip } from "antd";
import { useShallow } from "zustand/react/shallow";
import { useConnectionStore } from "../../stores/connectionStore";
import { useDatabaseStore } from "../../stores/databaseStore";
import { getDatabaseCapabilities } from "../../utils/databaseCapabilities";

export type SidebarPanelMode = "explorer" | "connections";

export interface AppIconRailProps {
  sidebarMode: SidebarPanelMode;
  onSelectExplorer: () => void;
  onSelectConnections: () => void;
  onOpenCompare: () => void;
  onOpenDataSync: () => void;
  onOpenDataTransfer: () => void;
  onOpenShortcuts: () => void;
}

export function AppIconRail({
  sidebarMode,
  onSelectExplorer,
  onSelectConnections,
  onOpenCompare,
  onOpenDataSync,
  onOpenDataTransfer,
  onOpenShortcuts,
}: AppIconRailProps) {
  const { activeConnection, showConnectionForm, hideConnectionForm } =
    useConnectionStore(
      useShallow((s) => ({
        activeConnection: s.activeConnection,
        showConnectionForm: s.showConnectionForm,
        hideConnectionForm: s.hideConnectionForm,
      }))
    );

  const { openTabs, activeTabIndex, viewMode, openSqlTab, switchTab } =
    useDatabaseStore(
      useShallow((s) => ({
        openTabs: s.openTabs,
        activeTabIndex: s.activeTabIndex,
        viewMode: s.viewMode,
        openSqlTab: s.openSqlTab,
        switchTab: s.switchTab,
      }))
    );

  const capabilities = getDatabaseCapabilities(
    activeConnection?.config.database_type
  );
  const activeTab = openTabs[activeTabIndex];
  const isSqlActive =
    Boolean(activeConnection) &&
    !showConnectionForm &&
    viewMode === "tab" &&
    activeTab?.type === "sql";
  const isConnectionsActive =
    !activeConnection || showConnectionForm || sidebarMode === "connections";
  const isExplorerActive =
    Boolean(activeConnection) &&
    !showConnectionForm &&
    sidebarMode === "explorer" &&
    !isSqlActive;

  const handleOpenSqlEditor = () => {
    if (!activeConnection || !capabilities.sqlEditor) return;
    hideConnectionForm();
    onSelectExplorer();
    const existingSqlIndex = openTabs.findIndex((tab) => tab.type === "sql");
    if (existingSqlIndex >= 0 && !isSqlActive) {
      switchTab(activeConnection.connId, existingSqlIndex);
    } else {
      openSqlTab(activeConnection.connId);
    }
  };

  return (
    <nav className="app-rail" aria-label="主导航">
      <Tooltip title="对象浏览器" placement="right">
        <button
          type="button"
          className={`app-rail-btn${isExplorerActive ? " active" : ""}`}
          aria-label="对象浏览器"
          disabled={!activeConnection}
          onClick={() => {
            hideConnectionForm();
            onSelectExplorer();
          }}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z" />
            <path d="m3 12.5 9 4.5 9-4.5" />
            <path d="m3 17 9 4.5 9-4.5" />
          </svg>
        </button>
      </Tooltip>

      <Tooltip
        title={
          !activeConnection
            ? "连接数据库后打开 SQL 编辑器"
            : capabilities.sqlEditor
              ? "SQL 编辑器"
              : "当前数据库类型暂不支持 SQL 编辑器"
        }
        placement="right"
      >
        <button
          type="button"
          className={`app-rail-btn${isSqlActive ? " active" : ""}`}
          aria-label="SQL 编辑器"
          disabled={!activeConnection || !capabilities.sqlEditor}
          onClick={handleOpenSqlEditor}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="3" y="4" width="18" height="16" rx="2.5" />
            <path d="m7.5 9.5 3 2.5-3 2.5M13 15h4" />
          </svg>
        </button>
      </Tooltip>

      <Tooltip title="结构对比" placement="right">
        <button
          type="button"
          className="app-rail-btn"
          aria-label="结构对比"
          onClick={onOpenCompare}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="3.5" y="4.5" width="7" height="15" rx="2" />
            <rect x="13.5" y="4.5" width="7" height="15" rx="2" />
            <path d="M6.5 9h1.5M6.5 12h1.5M16 9h1.5M16 12h1.5" />
          </svg>
        </button>
      </Tooltip>

      <Tooltip title="数据同步与传输" placement="right">
        <button
          type="button"
          className="app-rail-btn"
          aria-label="数据同步与传输"
          onClick={onOpenDataSync}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M20 11a8 8 0 0 0-14.5-4.5M4 4.5V7h2.5" />
            <path d="M4 13a8 8 0 0 0 14.5 4.5M20 19.5V17h-2.5" />
          </svg>
        </button>
      </Tooltip>

      <Tooltip title="表数据迁移" placement="right">
        <button
          type="button"
          className="app-rail-btn"
          aria-label="表数据迁移"
          onClick={onOpenDataTransfer}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M4 8h13l-3.5-3.5M20 16H7l3.5 3.5" />
          </svg>
        </button>
      </Tooltip>

      <div className="app-rail-spacer" />
      <div className="app-rail-divider" />

      <Tooltip title="连接管理" placement="right">
        <button
          type="button"
          className={`app-rail-btn${isConnectionsActive ? " active" : ""}`}
          aria-label="连接管理"
          onClick={onSelectConnections}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M9 3v5M15 3v5" />
            <path d="M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0V8Z" />
            <path d="M12 17v4" />
          </svg>
        </button>
      </Tooltip>

      <Tooltip title="键盘快捷键" placement="right">
        <button
          type="button"
          className="app-rail-btn"
          aria-label="键盘快捷键"
          onClick={onOpenShortcuts}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 1-1 1.7" />
            <path d="M12 17h.01" />
          </svg>
        </button>
      </Tooltip>
    </nav>
  );
}
