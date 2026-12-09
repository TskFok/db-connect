import { useMemo } from "react";
import { Dropdown, Tooltip } from "antd";
import type { MenuProps } from "antd";
import {
  DownOutlined,
  SearchOutlined,
  PlusOutlined,
  DisconnectOutlined,
  SwapOutlined,
  ApiOutlined,
  QuestionCircleOutlined,
} from "@ant-design/icons";
import { useShallow } from "zustand/react/shallow";
import { useConnectionStore } from "../../stores/connectionStore";
import { normalizeDatabaseType } from "../../utils/connectionConfig";
import { ThemeToggle } from "../common/ThemeToggle";

const isMac =
  typeof navigator !== "undefined" && navigator.platform.includes("Mac");

const DB_TYPE_LABEL: Record<string, string> = {
  mysql: "MySQL",
  postgres: "PostgreSQL",
  sqlite: "SQLite",
  sqlserver: "SQL Server",
  clickhouse: "ClickHouse",
};

export interface AppTitlebarProps {
  onOpenPalette: () => void;
  onOpenShortcuts: () => void;
  onShowConnections: () => void;
  onShowExplorer: () => void;
}

export function AppTitlebar({
  onOpenPalette,
  onOpenShortcuts,
  onShowConnections,
  onShowExplorer,
}: AppTitlebarProps) {
  const {
    activeConnection,
    activeConnections,
    activeConnId,
    savedConnections,
    switchActive,
    connect,
    disconnect,
    showNewConnectionForm,
    hideConnectionForm,
  } = useConnectionStore(
    useShallow((s) => ({
      activeConnection: s.activeConnection,
      activeConnections: s.activeConnections,
      activeConnId: s.activeConnId,
      savedConnections: s.savedConnections,
      switchActive: s.switchActive,
      connect: s.connect,
      disconnect: s.disconnect,
      showNewConnectionForm: s.showNewConnectionForm,
      hideConnectionForm: s.hideConnectionForm,
    }))
  );

  const dbTypeLabel = activeConnection
    ? DB_TYPE_LABEL[
        normalizeDatabaseType(activeConnection.config.database_type)
      ] ?? "MySQL"
    : null;

  const endpointText = useMemo(() => {
    if (!activeConnection) return null;
    const cfg = activeConnection.config;
    if (normalizeDatabaseType(cfg.database_type) === "sqlite") {
      const path = cfg.sqlite_path ?? "";
      const parts = path.split(/[/\\]/);
      return parts[parts.length - 1] || "SQLite";
    }
    return cfg.port ? `${cfg.host}:${cfg.port}` : cfg.host;
  }, [activeConnection]);

  const menuItems = useMemo<MenuProps["items"]>(() => {
    const items: MenuProps["items"] = [];
    const activeList = Object.entries(activeConnections);

    if (activeList.length > 0) {
      items.push({
        type: "group",
        label: "已建立连接",
        children: activeList.map(([cId, conn]) => ({
          key: `active:${cId}`,
          icon: <SwapOutlined />,
          label: (
            <span
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                justifyContent: "space-between",
                minWidth: 160,
              }}
            >
              <span style={{ fontWeight: cId === activeConnId ? 600 : 400 }}>
                {conn.config.name}
              </span>
              {cId === activeConnId && (
                <span style={{ fontSize: 11, color: "var(--ok)" }}>当前</span>
              )}
            </span>
          ),
          onClick: () => {
            switchActive(cId);
            hideConnectionForm();
            onShowExplorer();
          },
        })),
      });
    }

    const activeConfigIds = new Set(
      activeList.map(([, conn]) => conn.config.id).filter(Boolean)
    );
    const inactiveSaved = savedConnections.filter(
      (cfg) => !cfg.id || !activeConfigIds.has(cfg.id)
    );

    if (inactiveSaved.length > 0) {
      items.push({
        type: "group",
        label: "快速连接",
        children: inactiveSaved.slice(0, 8).map((cfg, idx) => ({
          key: `saved:${cfg.id ?? idx}`,
          icon: <ApiOutlined />,
          label: cfg.name,
          onClick: () => {
            hideConnectionForm();
            void connect(cfg);
          },
        })),
      });
    }

    if (items.length > 0) {
      items.push({ type: "divider" });
    }

    items.push({
      key: "manage-connections",
      icon: <ApiOutlined />,
      label: "管理所有连接",
      onClick: onShowConnections,
    });

    items.push({
      key: "new-connection",
      icon: <PlusOutlined />,
      label: "新建连接",
      onClick: showNewConnectionForm,
    });

    if (activeConnection) {
      items.push({ type: "divider" });
      items.push({
        key: "disconnect-current",
        icon: <DisconnectOutlined />,
        danger: true,
        label: "断开当前连接",
        onClick: () => {
          void disconnect(activeConnection.connId);
        },
      });
    }

    return items;
  }, [
    activeConnections,
    activeConnId,
    savedConnections,
    activeConnection,
    switchActive,
    hideConnectionForm,
    onShowExplorer,
    connect,
    onShowConnections,
    showNewConnectionForm,
    disconnect,
  ]);

  return (
    <header className="app-titlebar">
      <button
        type="button"
        className="app-brand"
        onClick={activeConnection ? onShowExplorer : onShowConnections}
        title="DB Connect"
      >
        <span className="app-brand-logo" aria-hidden>
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <ellipse cx="12" cy="6" rx="7.5" ry="3" />
            <path d="M4.5 6v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6" />
            <path d="M4.5 12v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6" />
          </svg>
        </span>
        <span>DB Connect</span>
      </button>

      <Dropdown menu={{ items: menuItems }} trigger={["click"]}>
        <button
          type="button"
          className="app-conn-pill"
          title="切换或管理数据库连接"
          aria-label="切换连接"
        >
          <span
            className={`app-status-dot${activeConnection ? "" : " offline"}`}
          />
          {activeConnection ? (
            <>
              <span className="app-conn-pill-name">
                {activeConnection.config.name}
              </span>
              {dbTypeLabel && (
                <>
                  <span className="app-conn-pill-sep" />
                  <span>{dbTypeLabel}</span>
                </>
              )}
              {endpointText && (
                <>
                  <span className="app-conn-pill-sep" />
                  <span className="app-conn-pill-meta">{endpointText}</span>
                </>
              )}
            </>
          ) : (
            <span>未连接 · 选择连接</span>
          )}
          <DownOutlined style={{ fontSize: 10, color: "var(--text-3)" }} />
        </button>
      </Dropdown>

      <button
        type="button"
        className="app-cmdk-trigger"
        onClick={onOpenPalette}
        aria-label="打开命令面板"
      >
        <SearchOutlined style={{ fontSize: 13 }} />
        <span className="app-cmdk-trigger-text">
          搜索表、视图、数据库，或直接运行 SQL
        </span>
        <span className="app-cmdk-kbd">{isMac ? "⌘K" : "Ctrl K"}</span>
      </button>

      <div className="app-titlebar-right">
        <ThemeToggle />
        <Tooltip title={`键盘快捷键 (${isMac ? "⌘/" : "Ctrl+/"})`}>
          <button
            type="button"
            className="app-icon-btn"
            onClick={onOpenShortcuts}
            aria-label="快捷键"
          >
            <QuestionCircleOutlined style={{ fontSize: 15 }} />
          </button>
        </Tooltip>
      </div>
    </header>
  );
}
