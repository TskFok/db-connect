import { useShallow } from "zustand/react/shallow";
import { useEffect, useCallback, useState, useMemo, useRef } from "react";
import {
  Tree,
  Button,
  Typography,
  Space,
  Spin,
  Tooltip,
  Dropdown,
  Tabs,
} from "antd";
import type { MenuProps } from "antd";
import {
  DatabaseOutlined,
  TableOutlined,
  EyeOutlined,
  ReloadOutlined,
  ArrowLeftOutlined,
  DisconnectOutlined,
  EditOutlined,
  SortAscendingOutlined,
  SortDescendingOutlined,
  PlusOutlined,
  CodeOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import type { DataNode, EventDataNode } from "antd/es/tree";
import { SafeInput } from "../common/SafeInput";
import { useDatabaseStore } from "../../stores/databaseStore";
import { useConnectionStore } from "../../stores/connectionStore";
import { useTableDataStore } from "../../stores/tableDataStore";
import { DatabaseEditModal } from "./DatabaseEditModal";
import { DatabaseCreateModal } from "./DatabaseCreateModal";
import { FavoriteTables } from "./FavoriteTables";
import { SavedSqlDropdown } from "./SavedSqlDropdown";
import { useClientReadOnly } from "../../hooks/useClientReadOnly";
import { getDatabaseCapabilities } from "../../utils/databaseCapabilities";

const { Text, Title } = Typography;

export function DatabaseTree() {
  const {
    activeConnection,
    activeConnections,
    activeConnId,
    disconnect,
    switchActive,
    showNewConnectionForm,
  } = useConnectionStore();
  const {
    databases,
    tables,
    selectedDatabase,
    selectedTable,
    openTabs,
    treeLoading,
    databaseSortOrder,
    tableSortOrder,
    loadDatabases,
    loadTables,
    selectDatabase,
    selectTable,
    closeTab,
    refresh,
    expandedKeys,
    setExpandedKeys,
    setDatabaseSortOrder,
    setTableSortOrder,
    openSqlTab,
  } = useDatabaseStore(
    useShallow((s) => ({
      databases: s.databases,
      tables: s.tables,
      selectedDatabase: s.selectedDatabase,
      selectedTable: s.selectedTable,
      openTabs: s.openTabs,
      treeLoading: s.treeLoading,
      databaseSortOrder: s.databaseSortOrder,
      tableSortOrder: s.tableSortOrder,
      loadDatabases: s.loadDatabases,
      loadTables: s.loadTables,
      selectDatabase: s.selectDatabase,
      selectTable: s.selectTable,
      closeTab: s.closeTab,
      refresh: s.refresh,
      expandedKeys: s.expandedKeys,
      setExpandedKeys: s.setExpandedKeys,
      setDatabaseSortOrder: s.setDatabaseSortOrder,
      setTableSortOrder: s.setTableSortOrder,
      openSqlTab: s.openSqlTab,
    }))
  );
  const removeTableFromCache = useTableDataStore((s) => s.removeTableFromCache);

  const connId = activeConnection?.connId ?? "";
  const hasCachedDatabases = useDatabaseStore(
    (s) => (s.connectionStates[connId]?.databases.length ?? 0) > 0
  );
  const clientReadOnly = useClientReadOnly();
  const capabilities = useMemo(
    () => getDatabaseCapabilities(activeConnection?.config.database_type),
    [activeConnection?.config.database_type]
  );
  // 树容器高度 (用于虚拟滚动)
  const treeContainerRef = useRef<HTMLDivElement>(null);
  const [treeHeight, setTreeHeight] = useState(400);
  // Shift+点击时用于关闭已打开的表 tab
  const lastMouseDownShiftRef = useRef(false);

  useEffect(() => {
    const container = treeContainerRef.current;
    if (!container) return;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const height = Math.max(entry.contentRect.height - 8, 200);
      requestAnimationFrame(() => setTreeHeight(height));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  // 右键菜单状态
  const [contextMenuDb, setContextMenuDb] = useState<string | null>(null);
  const [contextMenuPosition, setContextMenuPosition] = useState<{
    x: number;
    y: number;
  } | null>(null);
  // 编辑数据库弹窗状态
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingDb, setEditingDb] = useState<string | null>(null);
  // 新建数据库弹窗状态
  const [createModalOpen, setCreateModalOpen] = useState(false);
  // 侧边栏快速筛选关键词
  const [treeFilter, setTreeFilter] = useState("");

  // 连接后自动加载数据库列表（若尚无缓存）；若有默认数据库则自动选中
  useEffect(() => {
    if (connId && capabilities.tableBrowsing) {
      if (!hasCachedDatabases) {
        const defaultDb = activeConnection?.config.database ?? undefined;
        loadDatabases(connId, defaultDb);
      }
    }
  }, [
    connId,
    capabilities.tableBrowsing,
    loadDatabases,
    activeConnection?.config.database,
    hasCachedDatabases,
  ]);

  // 构建树数据 (memoize 避免大量表时重复渲染)，应用排序与筛选
  const treeData: DataNode[] = useMemo(() => {
    if (!capabilities.tableBrowsing) return [];

    const q = treeFilter.trim().toLowerCase();
    const sortedDatabases = [...databases].sort((a, b) => {
      const cmp = a.localeCompare(b, undefined, { sensitivity: "base" });
      return databaseSortOrder === "asc" ? cmp : -cmp;
    });

    const nodes: DataNode[] = [];
    for (const db of sortedDatabases) {
      const dbTables = tables[db];
      const dbMatches = !q || db.toLowerCase().includes(q);
      const filteredTables = dbTables
        ? dbTables.filter(
            (t) =>
              !q ||
              dbMatches ||
              t.name.toLowerCase().includes(q)
          )
        : undefined;

      if (q && !dbMatches && (!filteredTables || filteredTables.length === 0)) {
        continue;
      }

      const sortedTables = filteredTables
        ? [...filteredTables].sort((a, b) => {
            const cmp = a.name.localeCompare(b.name, undefined, {
              sensitivity: "base",
            });
            return tableSortOrder === "asc" ? cmp : -cmp;
          })
        : undefined;
      const children: DataNode[] | undefined = sortedTables
        ? sortedTables.map((t) => {
            return {
              title: (
                <Tooltip title={t.comment || "无注释"} placement="topLeft">
                  <Text
                    className="db-tree-node-label"
                    style={{
                      display: "block",
                      minWidth: 0,
                      fontSize: 12.5,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                    ellipsis={{ tooltip: t.name }}
                  >
                    {t.name}
                  </Text>
                </Tooltip>
              ),
              key: `table:${db}:${t.name}`,
              icon:
                t.table_type === "VIEW" ? (
                  <EyeOutlined style={{ color: "var(--view-icon)" }} />
                ) : (
                  <TableOutlined style={{ color: "var(--table-icon)" }} />
                ),
              isLeaf: true,
            };
          })
        : undefined;

      nodes.push({
        title: (
          <Text
            strong
            className="db-tree-node-label"
            style={{
              display: "block",
              minWidth: 0,
              fontSize: 12.5,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
            ellipsis={{ tooltip: db }}
          >
            {db}
          </Text>
        ),
        key: `db:${db}`,
        icon: <DatabaseOutlined style={{ color: "var(--accent)" }} />,
        children,
      });
    }
    return nodes;
  }, [
    databases,
    tables,
    databaseSortOrder,
    tableSortOrder,
    treeFilter,
    capabilities.tableBrowsing,
  ]);

  // 展开节点时懒加载表列表
  const onLoadData = useCallback(
    async (node: EventDataNode<DataNode>) => {
      const key = node.key as string;
      if (key.startsWith("db:") && connId && capabilities.tableBrowsing) {
        const db = key.substring(3);
        if (!tables[db]) {
          await loadTables(connId, db);
        }
      }
    },
    [connId, capabilities.tableBrowsing, tables, loadTables]
  );

  // 选中节点 (左键)。Shift+点击已打开的表 → 关闭该 tab
  const onSelect = useCallback(
    (_keys: React.Key[], info: { node: EventDataNode<DataNode> }) => {
      const key = info.node.key as string;
      if (!capabilities.tableBrowsing) return;
      if (key.startsWith("db:") && connId) {
        const db = key.substring(3);
        selectDatabase(connId, db);
      } else if (key.startsWith("table:") && connId) {
        const parts = key.split(":");
        const db = parts[1];
        const table = parts.slice(2).join(":"); // 表名可能含冒号
        if (lastMouseDownShiftRef.current) {
          const idx = openTabs.findIndex(
            (e) => e.type === "table" && e.database === db && e.table === table
          );
          if (idx >= 0) {
            closeTab(connId, idx);
            removeTableFromCache(connId, db, table);
            return;
          }
        }
        selectTable(connId, db, table);
      }
    },
    [
      connId,
      capabilities.tableBrowsing,
      openTabs,
      selectDatabase,
      selectTable,
      closeTab,
      removeTableFromCache,
    ]
  );

  // 展开/收起
  const onExpand = useCallback(
    (keys: React.Key[]) => {
      setExpandedKeys(keys as string[]);
    },
    [setExpandedKeys]
  );

  // 右键点击节点 (阻止浏览器默认菜单，只显示自定义菜单)
  const onRightClick = useCallback(
    (info: { event: React.MouseEvent; node: EventDataNode<DataNode> }) => {
      info.event.preventDefault();
      const key = info.node.key as string;
      if (key.startsWith("db:")) {
        const db = key.substring(3);
        setContextMenuDb(db);
        setContextMenuPosition({
          x: info.event.clientX,
          y: info.event.clientY,
        });
      }
    },
    []
  );

  // 关闭右键菜单
  const closeContextMenu = useCallback(() => {
    setContextMenuDb(null);
    setContextMenuPosition(null);
  }, []);

  // 右键菜单项
  const contextMenuItems: MenuProps["items"] = [
    {
      key: "edit-database",
      label: `编辑${capabilities.databaseObjectNoun}`,
      icon: <EditOutlined />,
      disabled: clientReadOnly || !capabilities.databaseManagement,
      onClick: () => {
        if (contextMenuDb) {
          setEditingDb(contextMenuDb);
          setEditModalOpen(true);
        }
        closeContextMenu();
      },
    },
  ];

  // 断开连接
  const handleDisconnect = useCallback(async () => {
    if (connId) await disconnect(connId);
  }, [connId, disconnect]);

  // 编辑弹窗关闭后的回调
  const handleEditModalClose = useCallback(() => {
    setEditModalOpen(false);
    setEditingDb(null);
  }, []);

  // 编辑成功后刷新
  const handleEditSuccess = useCallback(() => {
    if (connId) {
      refresh(connId);
    }
    setEditModalOpen(false);
    setEditingDb(null);
  }, [connId, refresh]);

  // 选中的 key (memoize 避免每次渲染创建新数组)
  const selectedKeys = useMemo(
    () =>
      selectedDatabase && selectedTable
        ? [`table:${selectedDatabase}:${selectedTable}`]
        : selectedDatabase && !selectedTable
          ? [`db:${selectedDatabase}`]
          : [],
    [selectedDatabase, selectedTable]
  );

  const connectionEntries = Object.entries(activeConnections);
  const hasMultipleConnections = connectionEntries.length > 1;
  const dbNounLabel =
    capabilities.databaseObjectNoun === "schema" ? "Schema" : "数据库";

  return (
    <div className="sidebar-panel db-tree-panel">
      {/* 连接切换器（多连接时显示 Tab） */}
      {hasMultipleConnections && (
        <div
          style={{
            padding: "4px 12px 0",
            borderBottom: "1px solid var(--border)",
          }}
        >
          <Tabs
            size="small"
            activeKey={activeConnId ?? undefined}
            onChange={(key) => switchActive(key)}
            items={connectionEntries.map(([cId, conn]) => ({
              key: cId,
              label: (
                <span
                  style={{
                    maxWidth: 120,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {conn.config.name}
                </span>
              ),
            }))}
          />
        </div>
      )}

      {/* 连接信息头部 */}
      <div className="sidebar-head">
        <div className="sidebar-head-row">
          <Title
            level={5}
            style={{
              margin: 0,
              color: "var(--text-primary)",
              fontSize: 13.5,
              flex: 1,
              minWidth: 0,
            }}
            ellipsis={{ tooltip: activeConnection?.config.name }}
          >
            {activeConnection?.config.name}
          </Title>
          {capabilities.tableBrowsing && (
            <span className="sidebar-count-badge">{databases.length}</span>
          )}
          <Space size={2}>
            <Tooltip
              title={
                !capabilities.databaseManagement
                  ? `当前数据库类型暂不支持新建${capabilities.databaseObjectNoun}`
                  : clientReadOnly
                    ? `只读连接无法新建${capabilities.databaseObjectNoun}`
                    : `新建${capabilities.databaseObjectNoun}`
              }
            >
              <Button
                type="text"
                size="small"
                icon={<PlusOutlined />}
                onClick={() => connId && setCreateModalOpen(true)}
                disabled={
                  !connId || clientReadOnly || !capabilities.databaseManagement
                }
              />
            </Tooltip>
            <Dropdown
              menu={{
                items: [
                  {
                    key: "db-asc",
                    label: "数据库 A→Z",
                    icon: <SortAscendingOutlined />,
                    onClick: () => setDatabaseSortOrder("asc"),
                  },
                  {
                    key: "db-desc",
                    label: "数据库 Z→A",
                    icon: <SortDescendingOutlined />,
                    onClick: () => setDatabaseSortOrder("desc"),
                  },
                  { type: "divider" },
                  {
                    key: "table-asc",
                    label: "表 A→Z",
                    icon: <SortAscendingOutlined />,
                    onClick: () => setTableSortOrder("asc"),
                  },
                  {
                    key: "table-desc",
                    label: "表 Z→A",
                    icon: <SortDescendingOutlined />,
                    onClick: () => setTableSortOrder("desc"),
                  },
                ],
              }}
              trigger={["click"]}
            >
              <Tooltip title="排序">
                <Button
                  type="text"
                  size="small"
                  icon={
                    databaseSortOrder === "asc" && tableSortOrder === "asc" ? (
                      <SortAscendingOutlined />
                    ) : (
                      <SortDescendingOutlined />
                    )
                  }
                />
              </Tooltip>
            </Dropdown>
            <Tooltip
              title={
                capabilities.tableBrowsing
                  ? "刷新"
                  : "当前数据库类型暂不支持对象浏览"
              }
            >
              <Button
                type="text"
                size="small"
                icon={<ReloadOutlined />}
                onClick={() => connId && refresh(connId)}
                loading={treeLoading}
                disabled={!connId || !capabilities.tableBrowsing}
              />
            </Tooltip>
            <Tooltip title="管理连接">
              <Button
                type="text"
                size="small"
                icon={<ArrowLeftOutlined />}
                onClick={showNewConnectionForm}
              />
            </Tooltip>
            <Tooltip title="断开连接">
              <Button
                type="text"
                size="small"
                danger
                icon={<DisconnectOutlined />}
                onClick={handleDisconnect}
              />
            </Tooltip>
          </Space>
        </div>

        {capabilities.tableBrowsing && (
          <div className="sidebar-search-wrap">
            <SafeInput
              size="small"
              allowClear
              prefix={<SearchOutlined style={{ color: "var(--text-3)" }} />}
              placeholder={`筛选${dbNounLabel} / 表`}
              value={treeFilter}
              onChange={(e) => setTreeFilter(e.target.value)}
            />
          </div>
        )}

        <div className="sidebar-quick-bar">
          <Tooltip title="新建 SQL 标签页">
            <span style={{ display: "inline-flex" }}>
              <Button
                type="default"
                size="small"
                icon={<CodeOutlined />}
                aria-label="新建 SQL 标签页"
                onClick={() => connId && openSqlTab(connId)}
                disabled={!connId || !capabilities.sqlEditor}
              />
            </span>
          </Tooltip>
          {capabilities.favoriteTables && (
            <FavoriteTables dropdownTreeEdgeRef={treeContainerRef} />
          )}
          {capabilities.savedSql && (
            <SavedSqlDropdown dropdownTreeEdgeRef={treeContainerRef} />
          )}
        </div>
      </div>

      {/* 数据库树 */}
      <div
        ref={treeContainerRef}
        style={{ flex: 1, overflow: "hidden", padding: "4px 0" }}
        onMouseDown={(e) => {
          lastMouseDownShiftRef.current = e.shiftKey;
        }}
      >
        <Spin spinning={treeLoading && databases.length === 0}>
          {!capabilities.tableBrowsing ? (
            <div
              style={{
                padding: "32px 16px",
                textAlign: "center",
                color: "var(--text-placeholder)",
              }}
            >
              <DatabaseOutlined
                style={{ fontSize: 32, marginBottom: 12, display: "block" }}
              />
              <Text type="secondary">当前数据库类型暂不支持对象浏览</Text>
            </div>
          ) : treeData.length > 0 ? (
            <>
              <Tree
                showIcon
                treeData={treeData}
                loadData={onLoadData}
                expandedKeys={expandedKeys}
                selectedKeys={selectedKeys}
                onExpand={onExpand}
                onSelect={onSelect}
                onRightClick={onRightClick}
                virtual
                height={treeHeight}
                style={{ background: "transparent" }}
              />
              {/* 右键上下文菜单 */}
              {contextMenuDb && contextMenuPosition && (
                <Dropdown
                  menu={{ items: contextMenuItems }}
                  open={true}
                  onOpenChange={(open) => {
                    if (!open) closeContextMenu();
                  }}
                  trigger={["contextMenu"]}
                >
                  <div
                    style={{
                      position: "fixed",
                      left: contextMenuPosition.x,
                      top: contextMenuPosition.y,
                      width: 1,
                      height: 1,
                    }}
                  />
                </Dropdown>
              )}
            </>
          ) : (
            !treeLoading && (
              <div
                style={{
                  padding: "32px 16px",
                  textAlign: "center",
                  color: "var(--text-placeholder)",
                }}
              >
                <DatabaseOutlined
                  style={{ fontSize: 32, marginBottom: 12, display: "block" }}
                />
                <Text type="secondary">
                  {treeFilter.trim() ? "没有匹配的对象" : "无可用数据库"}
                </Text>
              </div>
            )
          )}
        </Spin>
      </div>

      {/* 底部统计与刷新栏 */}
      {capabilities.tableBrowsing && (
        <div className="sidebar-foot">
          <span>
            {treeFilter.trim()
              ? `匹配 ${treeData.length} / ${databases.length}`
              : `共 ${databases.length} 个${dbNounLabel}`}
          </span>
          <button
            type="button"
            className="sidebar-foot-btn"
            disabled={!connId || treeLoading}
            onClick={() => connId && void refresh(connId)}
          >
            <ReloadOutlined style={{ fontSize: 11 }} />
            <span>刷新</span>
          </button>
        </div>
      )}

      {/* 编辑数据库弹窗 */}
      {editingDb && (
        <DatabaseEditModal
          open={editModalOpen}
          database={editingDb}
          connId={connId}
          onClose={handleEditModalClose}
          onSuccess={handleEditSuccess}
        />
      )}
      {/* 新建数据库弹窗 */}
      {capabilities.databaseManagement && (
        <DatabaseCreateModal
          open={createModalOpen}
          connId={connId}
          onClose={() => setCreateModalOpen(false)}
          onSuccess={() => setCreateModalOpen(false)}
        />
      )}
    </div>
  );
}
