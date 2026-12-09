import { useEffect, useMemo, useRef, useState } from "react";
import {
  SearchOutlined,
  TableOutlined,
  EyeOutlined,
  DatabaseOutlined,
  CodeOutlined,
  DiffOutlined,
  SyncOutlined,
  SwapOutlined,
  PlusOutlined,
  SunOutlined,
  MoonOutlined,
  ApiOutlined,
  QuestionCircleOutlined,
} from "@ant-design/icons";
import { useShallow } from "zustand/react/shallow";
import { useConnectionStore } from "../../stores/connectionStore";
import { useDatabaseStore } from "../../stores/databaseStore";
import { useThemeStore } from "../../stores/themeStore";
import { getDatabaseCapabilities } from "../../utils/databaseCapabilities";

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onOpenCompare: () => void;
  onOpenDataSync: () => void;
  onOpenDataTransfer: () => void;
  onOpenShortcuts: () => void;
  onSelectExplorer: () => void;
}

interface PaletteEntry {
  id: string;
  group: string;
  label: string;
  hint: string;
  mono?: boolean;
  icon: React.ReactNode;
  onSelect: () => void;
}

const SQL_VERB_RE =
  /^\s*(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|WITH|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|USE|PRAGMA|SET|CALL)\b/i;

function CommandPaletteInner({
  onClose,
  onOpenCompare,
  onOpenDataSync,
  onOpenDataTransfer,
  onOpenShortcuts,
  onSelectExplorer,
}: Omit<CommandPaletteProps, "open">) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const {
    activeConnection,
    savedConnections,
    connect,
    showNewConnectionForm,
    hideConnectionForm,
  } = useConnectionStore(
    useShallow((s) => ({
      activeConnection: s.activeConnection,
      savedConnections: s.savedConnections,
      connect: s.connect,
      showNewConnectionForm: s.showNewConnectionForm,
      hideConnectionForm: s.hideConnectionForm,
    }))
  );

  const {
    databases,
    tables,
    selectedDatabase,
    selectDatabase,
    selectTable,
    openSqlTab,
    requestSqlTabExecute,
  } = useDatabaseStore(
    useShallow((s) => ({
      databases: s.databases,
      tables: s.tables,
      selectedDatabase: s.selectedDatabase,
      selectDatabase: s.selectDatabase,
      selectTable: s.selectTable,
      openSqlTab: s.openSqlTab,
      requestSqlTabExecute: s.requestSqlTabExecute,
    }))
  );

  const mode = useThemeStore((s) => s.mode);
  const toggleTheme = useThemeStore((s) => s.toggleTheme);

  const connId = activeConnection?.connId ?? "";
  const capabilities = useMemo(
    () => getDatabaseCapabilities(activeConnection?.config.database_type),
    [activeConnection?.config.database_type]
  );

  useEffect(() => {
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);

  const entries = useMemo<PaletteEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const result: PaletteEntry[] = [];

    const runSqlNow = (sql: string) => {
      if (!connId || !capabilities.sqlEditor) return;
      hideConnectionForm();
      onSelectExplorer();
      openSqlTab(connId, sql);
      const st = useDatabaseStore.getState();
      const tab = st.openTabs[st.activeTabIndex];
      if (tab?.type === "sql") {
        requestSqlTabExecute(connId, tab.id);
      }
      onClose();
    };

    if (q && connId && capabilities.sqlEditor && SQL_VERB_RE.test(query)) {
      result.push({
        id: "exec-sql",
        group: "执行 SQL",
        label: query.trim(),
        hint: "在新标签运行 ↵",
        mono: true,
        icon: <CodeOutlined style={{ color: "var(--accent)" }} />,
        onSelect: () => runSqlNow(query.trim()),
      });
    }

    if (connId && capabilities.tableBrowsing) {
      // 当前库的表/视图优先
      const activeTables = selectedDatabase
        ? (tables[selectedDatabase] ?? [])
        : [];
      const matchedActiveTables = activeTables
        .filter((t) => !q || t.name.toLowerCase().includes(q))
        .slice(0, 14);
      for (const t of matchedActiveTables) {
        const isView = t.table_type === "VIEW";
        result.push({
          id: `table:${selectedDatabase}:${t.name}`,
          group: selectedDatabase ? `表与视图 · ${selectedDatabase}` : "表与视图",
          label: t.name,
          hint: `${t.table_type}${t.rows !== null ? ` · ${t.rows.toLocaleString()} 行` : ""}`,
          mono: true,
          icon: isView ? (
            <EyeOutlined style={{ color: "var(--view-icon)" }} />
          ) : (
            <TableOutlined style={{ color: "var(--table-icon)" }} />
          ),
          onSelect: () => {
            if (!selectedDatabase) return;
            hideConnectionForm();
            onSelectExplorer();
            void selectTable(connId, selectedDatabase, t.name);
            onClose();
          },
        });
      }

      // 其它已加载库的表（仅在输入搜索词时补充）
      if (q && result.length < 18) {
        for (const [db, list] of Object.entries(tables)) {
          if (db === selectedDatabase) continue;
          for (const t of list) {
            if (result.length >= 20) break;
            if (!t.name.toLowerCase().includes(q)) continue;
            const isView = t.table_type === "VIEW";
            result.push({
              id: `table:${db}:${t.name}`,
              group: "其它库的对象",
              label: `${db}.${t.name}`,
              hint: t.table_type,
              mono: true,
              icon: isView ? (
                <EyeOutlined style={{ color: "var(--view-icon)" }} />
              ) : (
                <TableOutlined style={{ color: "var(--table-icon)" }} />
              ),
              onSelect: () => {
                hideConnectionForm();
                onSelectExplorer();
                void selectTable(connId, db, t.name);
                onClose();
              },
            });
          }
        }
      }

      // 数据库/schema
      const matchedDbs = databases
        .filter((db) => !q || db.toLowerCase().includes(q))
        .slice(0, q ? 8 : 5);
      for (const db of matchedDbs) {
        result.push({
          id: `db:${db}`,
          group: capabilities.databaseObjectNoun === "schema" ? "Schema" : "数据库",
          label: db,
          hint: db === selectedDatabase ? "当前" : "打开概览",
          mono: true,
          icon: <DatabaseOutlined style={{ color: "var(--accent)" }} />,
          onSelect: () => {
            hideConnectionForm();
            onSelectExplorer();
            void selectDatabase(connId, db);
            onClose();
          },
        });
      }
    }

    // 快捷命令
    const commands: PaletteEntry[] = [
      ...(connId && capabilities.sqlEditor
        ? [
            {
              id: "cmd:new-sql",
              group: "快捷操作",
              label: "新建 SQL 查询标签页",
              hint: "SQL 编辑器",
              icon: <CodeOutlined style={{ color: "var(--accent)" }} />,
              onSelect: () => {
                hideConnectionForm();
                onSelectExplorer();
                openSqlTab(connId);
                onClose();
              },
            },
          ]
        : []),
      {
        id: "cmd:compare",
        group: "快捷操作",
        label: "打开数据库结构对比",
        hint: "数据库对比",
        icon: <DiffOutlined />,
        onSelect: () => {
          onOpenCompare();
          onClose();
        },
      },
      {
        id: "cmd:sync",
        group: "快捷操作",
        label: "打开数据同步",
        hint: "数据同步",
        icon: <SyncOutlined />,
        onSelect: () => {
          onOpenDataSync();
          onClose();
        },
      },
      {
        id: "cmd:transfer",
        group: "快捷操作",
        label: "打开数据传输",
        hint: "数据传输",
        icon: <SwapOutlined />,
        onSelect: () => {
          onOpenDataTransfer();
          onClose();
        },
      },
      {
        id: "cmd:new-conn",
        group: "快捷操作",
        label: "新建数据库连接",
        hint: "⌘N",
        icon: <PlusOutlined />,
        onSelect: () => {
          showNewConnectionForm();
          onClose();
        },
      },
      {
        id: "cmd:theme",
        group: "快捷操作",
        label: mode === "dark" ? "切换到浅色主题" : "切换到深色主题",
        hint: "⌘L",
        icon: mode === "dark" ? <SunOutlined /> : <MoonOutlined />,
        onSelect: () => {
          toggleTheme();
          onClose();
        },
      },
      {
        id: "cmd:shortcuts",
        group: "快捷操作",
        label: "查看键盘快捷键",
        hint: "⌘/",
        icon: <QuestionCircleOutlined />,
        onSelect: () => {
          onOpenShortcuts();
          onClose();
        },
      },
    ];

    for (const cmd of commands) {
      if (
        !q ||
        cmd.label.toLowerCase().includes(q) ||
        cmd.hint.toLowerCase().includes(q)
      ) {
        result.push(cmd);
      }
    }

    // 已保存的连接
    if (savedConnections.length > 0 && (q || !connId)) {
      const matchedConns = savedConnections
        .filter(
          (c) =>
            !q ||
            c.name.toLowerCase().includes(q) ||
            c.host.toLowerCase().includes(q)
        )
        .slice(0, 6);
      for (const cfg of matchedConns) {
        result.push({
          id: `conn:${cfg.id ?? cfg.name}`,
          group: "已保存的连接",
          label: cfg.name,
          hint: cfg.host ? `${cfg.host}:${cfg.port}` : cfg.sqlite_path ?? "",
          icon: <ApiOutlined style={{ color: "var(--ok)" }} />,
          onSelect: () => {
            hideConnectionForm();
            onSelectExplorer();
            void connect(cfg);
            onClose();
          },
        });
      }
    }

    return result;
  }, [
    query,
    connId,
    capabilities.sqlEditor,
    capabilities.tableBrowsing,
    capabilities.databaseObjectNoun,
    selectedDatabase,
    tables,
    databases,
    savedConnections,
    mode,
    hideConnectionForm,
    onSelectExplorer,
    openSqlTab,
    requestSqlTabExecute,
    selectTable,
    selectDatabase,
    onOpenCompare,
    onOpenDataSync,
    onOpenDataTransfer,
    onOpenShortcuts,
    showNewConnectionForm,
    toggleTheme,
    connect,
    onClose,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-idx="${activeIndex}"]`
    );
    if (typeof activeEl?.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (entries.length > 0) {
        setActiveIndex((i) => (i + 1) % entries.length);
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (entries.length > 0) {
        setActiveIndex((i) => (i - 1 + entries.length) % entries.length);
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const chosen = entries[activeIndex];
      if (chosen) {
        chosen.onSelect();
      } else if (query.trim() && connId && capabilities.sqlEditor) {
        hideConnectionForm();
        onSelectExplorer();
        openSqlTab(connId, query.trim());
        const st = useDatabaseStore.getState();
        const tab = st.openTabs[st.activeTabIndex];
        if (tab?.type === "sql") {
          requestSqlTabExecute(connId, tab.id);
        }
        onClose();
      }
    }
  };

  let lastGroup = "";

  return (
    <div
      className="palette-mask"
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="palette-box" onKeyDown={handleKeyDown}>
        <div className="palette-input-row">
          <SearchOutlined style={{ fontSize: 15 }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索表名、数据库、连接、快捷命令，或输入 SQL 回车运行"
            aria-label="命令面板搜索"
          />
        </div>
        <div className="palette-list" ref={listRef}>
          {entries.length === 0 ? (
            <div className="palette-empty">
              {connId && capabilities.sqlEditor && query.trim()
                ? "未匹配到对象，按 Enter 可直接作为 SQL 在新标签页执行"
                : "没有匹配的对象或命令"}
            </div>
          ) : (
            entries.map((item, idx) => {
              const showGroup = item.group !== lastGroup;
              lastGroup = item.group;
              return (
                <div key={item.id}>
                  {showGroup && (
                    <div className="palette-group-label">{item.group}</div>
                  )}
                  <button
                    type="button"
                    data-palette-idx={idx}
                    className={`palette-item${idx === activeIndex ? " on" : ""}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => item.onSelect()}
                  >
                    <span style={{ display: "inline-flex", fontSize: 14 }}>
                      {item.icon}
                    </span>
                    <span
                      className={`palette-item-name${item.mono ? "" : " sans"}`}
                    >
                      {item.label}
                    </span>
                    <span className="palette-item-hint">{item.hint}</span>
                  </button>
                </div>
              );
            })
          )}
        </div>
        <div className="palette-foot">
          <span>
            <span className="palette-kbd">↑↓</span>选择
          </span>
          <span>
            <span className="palette-kbd">↵</span>打开 / 执行
          </span>
          <span>
            <span className="palette-kbd">Esc</span>关闭
          </span>
        </div>
      </div>
    </div>
  );
}

export function CommandPalette(props: CommandPaletteProps) {
  if (!props.open) return null;
  const { open: _open, ...rest } = props;
  return <CommandPaletteInner {...rest} />;
}
