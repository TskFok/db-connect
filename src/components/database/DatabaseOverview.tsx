import type { RoutineListProps } from "./RoutineList";
import type { EventListProps } from "./EventList";
import { DeferredFeature } from "../common/DeferredFeatureBoundary";
import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import {
  Typography,
  Empty,
  Spin,
  Button,
  Space,
  Popconfirm,
  Tooltip,
  message,
  Tabs,
  Drawer,
  Descriptions,
} from "antd";
import { SafeInput } from "../common/SafeInput";
import type { ColumnType } from "antd/es/table";
import {
  DatabaseOutlined,
  TableOutlined,
  EyeOutlined,
  PlusOutlined,
  DeleteOutlined,
  ClearOutlined,
  SearchOutlined,
  CloseOutlined,
  StarOutlined,
  StarFilled,
  EditOutlined,
  FunctionOutlined,
  ClockCircleOutlined,
  FilterOutlined,
  InfoCircleOutlined,
  ExportOutlined,
  SyncOutlined,
  SwapOutlined,
  ReloadOutlined,
  ProfileOutlined,
  RightOutlined,
} from "@ant-design/icons";
import type { InputRef } from "antd";
import { useShallow } from "zustand/react/shallow";
import { useDatabaseStore } from "../../stores/databaseStore";
import { useConnectionStore } from "../../stores/connectionStore";
import { useFavoriteStore } from "../../stores/favoriteStore";
import type { SessionInfo, TableInfo } from "../../types";
import { getSessionInfoCached } from "../../services/tauriCommands";
import { CreateTableModal } from "./CreateTableModal";
import { DatabaseEditModal } from "./DatabaseEditModal";
import { DatabaseSqlFileActions } from "./DatabaseSqlFileActions";
import { TableInspectorDrawer } from "./TableInspectorDrawer";
import { isSystemDatabase } from "../../utils/systemDatabase";
import { isConnectionGloballyReadOnly } from "../../utils/sqlFileIoUi";
import { formatTruncateTableError } from "../../utils/truncateTableErrors";
import { useClientReadOnly } from "../../hooks/useClientReadOnly";
import { useAntTableScrollY } from "../../hooks/useAntTableScrollY";
import { formatBytes } from "../../utils/formatBytes";
import {
  filterLargeIndexTables,
  getTableTotalSize,
  summarizeTableStorage,
} from "../../utils/tableStorageStats";
import { getDatabaseCapabilities } from "../../utils/databaseCapabilities";
import {
  DEFAULT_TABLE_LIST_COLUMN_ORDER,
  DEFAULT_TABLE_LIST_COLUMN_WIDTHS,
  filterTables,
  getTableListCellText,
} from "../../utils/databaseOverviewUtils";
import { SortableListTable } from "../common/SortableListTable";
import { useListTableSettings } from "../../hooks/useListTableSettings";
import {
  buildOrderedListColumns,
  LIST_TABLE_IDS,
} from "../../utils/listTableColumns";
import { createListColumnAutoFit } from "../../utils/columnAutoFitWidth";
import { favoriteConnectionKey } from "../../utils/favoriteConnection";
import {
  registerTableListSearchFocus,
  requestTableListSearchFocus,
} from "../../utils/tableListSearchFocus";

const loadRoutineList = () =>
  import("./RoutineList").then((module) => ({ default: module.RoutineList }));
const loadEventList = () =>
  import("./EventList").then((module) => ({ default: module.EventList }));

const loadDataTaskPanel = () =>
  import("../dataTasks/DataTaskPanel").then((module) => ({
    default: module.DataTaskPanel,
  }));
const { Title, Text } = Typography;

function favoriteTableKey(
  connectionId: string,
  database: string,
  table: string
): string {
  return `${connectionId}\n${database}\n${table}`;
}

export function DatabaseOverview() {
  const {
    selectedDatabase,
    tables,
    treeLoading,
    loadTables,
    selectTable,
    setTableContentActiveTab,
    createTable,
    dropTable,
    truncateTable,
    dropDatabase,
    refresh,
  } = useDatabaseStore(
    useShallow((s) => ({
      selectedDatabase: s.selectedDatabase,
      tables: s.tables,
      treeLoading: s.treeLoading,
      loadTables: s.loadTables,
      selectTable: s.selectTable,
      setTableContentActiveTab: s.setTableContentActiveTab,
      createTable: s.createTable,
      dropTable: s.dropTable,
      truncateTable: s.truncateTable,
      dropDatabase: s.dropDatabase,
      refresh: s.refresh,
    }))
  );
  const activeConnection = useConnectionStore((s) => s.activeConnection);
  const databaseType = activeConnection?.config.database_type;
  const capabilities = useMemo(
    () => getDatabaseCapabilities(databaseType),
    [databaseType]
  );
  const favorites = useFavoriteStore((s) => s.favorites);
  const toggleFavorite = useFavoriteStore((s) => s.toggleFavorite);
  const connId = activeConnection?.connId ?? "";
  const [tableExportTarget, setTableExportTarget] = useState<{
    connId: string;
    database: string;
    table: string;
  } | null>(null);
  const connectionId = activeConnection
    ? favoriteConnectionKey(activeConnection.config)
    : "";
  const [dataTaskOpen, setDataTaskOpen] = useState(false);
  const [dataTaskKind, setDataTaskKind] = useState<"row_sync" | "transfer">(
    "row_sync"
  );
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [editDbModalOpen, setEditDbModalOpen] = useState(false);
  const [sessionDrawerOpen, setSessionDrawerOpen] = useState(false);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionInfo, setSessionInfo] = useState<SessionInfo | null>(null);
  const [messageApi, contextHolder] = message.useMessage();
  const systemDb = selectedDatabase
    ? isSystemDatabase(selectedDatabase)
    : false;
  const [instanceReadOnly, setInstanceReadOnly] = useState(false);
  const clientReadOnly = useClientReadOnly();
  const writeBlocked = clientReadOnly || instanceReadOnly;
  const favoriteTableKeys = useMemo(
    () =>
      new Set(
        favorites.map((f) =>
          favoriteTableKey(f.connectionId, f.database, f.table)
        )
      ),
    [favorites]
  );
  const {
    getColumnWidth,
    handleColumnResize,
    scrollX: tableListScrollX,
    columnOrder: tableListColumnOrder,
    sortableColumnIds,
    dnd: tableListDnd,
  } = useListTableSettings({
    listId: LIST_TABLE_IDS.DATABASE_TABLE_LIST,
    defaultWidths: DEFAULT_TABLE_LIST_COLUMN_WIDTHS,
    defaultOrder: DEFAULT_TABLE_LIST_COLUMN_ORDER,
  });

  useEffect(() => {
    let cancelled = false;
    if (
      !connId ||
      !selectedDatabase ||
      !(
        capabilities.databaseManagement ||
        capabilities.schemaManagement ||
        capabilities.sqlFileImportExport
      )
    ) {
      setInstanceReadOnly(false);
      return;
    }
    void (async () => {
      try {
        const ro = await isConnectionGloballyReadOnly(
          connId,
          selectedDatabase,
          databaseType
        );
        if (!cancelled) setInstanceReadOnly(ro);
      } catch {
        if (!cancelled) setInstanceReadOnly(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    connId,
    selectedDatabase,
    capabilities.databaseManagement,
    capabilities.schemaManagement,
    capabilities.sqlFileImportExport,
    databaseType,
  ]);

  useEffect(() => {
    if (!sessionDrawerOpen || !connId || !selectedDatabase) {
      setSessionInfo(null);
      setSessionLoading(false);
      return;
    }
    let cancelled = false;
    setSessionLoading(true);
    setSessionInfo(null);
    void getSessionInfoCached(connId, selectedDatabase, { force: true })
      .then((info) => {
        if (!cancelled) setSessionInfo(info);
      })
      .catch((error: unknown) => {
        if (!cancelled) messageApi.error(String(error));
      })
      .finally(() => {
        if (!cancelled) setSessionLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionDrawerOpen, connId, selectedDatabase, messageApi]);

  const sessionLabels = useMemo(() => {
    if (databaseType === "postgres") {
      return {
        version: "version()",
        hostname: "server_host",
        readOnly: "transaction_read_only",
        timeoutHelp: "PostgreSQL 当前返回 0（未配置客户端侧统一超时）",
        timeZone: "TimeZone",
        database: "current_schema",
        connectionId: "pg_backend_pid()",
      };
    }
    if (databaseType === "sqlite") {
      return {
        version: "sqlite_version()",
        hostname: "local",
        readOnly: "read_only",
        timeoutHelp: "SQLite 当前返回 0（未配置统一超时）",
        timeZone: "local",
        database: "database",
        connectionId: "connection_id",
      };
    }
    if (databaseType === "clickhouse") {
      return {
        version: "version()",
        hostname: "hostName()",
        readOnly: "readonly setting",
        timeoutHelp: "ClickHouse 首版返回 0；查询结果通过 max_result_rows 限制",
        timeZone: "timezone()",
        database: "currentDatabase()",
        connectionId: "无连接 ID",
      };
    }
    return {
      version: "@@version",
      hostname: "@@hostname",
      readOnly: "@@read_only",
      timeoutHelp: "MySQL: max_execution_time；MariaDB: max_statement_time",
      timeZone: "@@time_zone",
      database: "DATABASE()",
      connectionId: "CONNECTION_ID()",
    };
  }, [databaseType]);

  // 搜索状态保存在连接缓存中，打开数据表导致概览卸载后仍可恢复。
  const { searchVisible, searchKeyword, setTableSearch } = useDatabaseStore(
    useShallow((s) => {
      const search = selectedDatabase
        ? s.connectionStates[connId]?.tableSearchByDatabase?.[selectedDatabase]
        : undefined;
      return {
        searchVisible: search?.visible ?? false,
        searchKeyword: search?.keyword ?? "",
        setTableSearch: s.setTableSearch,
      };
    })
  );
  const setSearchVisible = useCallback(
    (visible: boolean) => {
      if (connId && selectedDatabase) {
        setTableSearch(connId, selectedDatabase, { visible });
      }
    },
    [connId, selectedDatabase, setTableSearch]
  );
  const setSearchKeyword = useCallback(
    (keyword: string) => {
      if (connId && selectedDatabase) {
        setTableSearch(connId, selectedDatabase, { keyword });
      }
    },
    [connId, selectedDatabase, setTableSearch]
  );
  const [largeIndexOnly, setLargeIndexOnly] = useState(false);
  const [typeFilter, setTypeFilter] = useState<"all" | "TABLE" | "VIEW">("all");
  const [density, setDensity] = useState<"normal" | "compact">("normal");
  const [inspectedTableName, setInspectedTableName] = useState<string | null>(
    null
  );
  const searchInputRef = useRef<InputRef>(null);
  /** 数据库视图：表列表 | 例程 | 事件 */
  const [dbOverviewTab, setDbOverviewTab] = useState<
    "tables" | "routines" | "events"
  >("tables");
  const overviewListRemeasureKey = `${dbOverviewTab}|${selectedDatabase ?? ""}|${inspectedTableName ? "insp" : ""}`;
  const { containerRef: tableListContainerRef, scrollY: tableListScrollY } =
    useAntTableScrollY({ remeasureKey: overviewListRemeasureKey });

  // 切换数据库时重置快速预览与类型筛选
  useEffect(() => {
    setInspectedTableName(null);
    setTypeFilter("all");
  }, [connId, selectedDatabase]);

  // 通过关闭最后一个标签页等路径进入数据库概览且表列表尚未缓存时，自动拉取表列表
  const autoLoadTablesAttemptedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!connId || !selectedDatabase || !capabilities.tableBrowsing) return;
    if (tables[selectedDatabase] !== undefined) {
      autoLoadTablesAttemptedRef.current = null;
      return;
    }
    if (useDatabaseStore.getState().treeLoading) return;
    const attemptKey = `${connId}|${selectedDatabase}`;
    if (autoLoadTablesAttemptedRef.current === attemptKey) return;
    autoLoadTablesAttemptedRef.current = attemptKey;
    void loadTables(connId, selectedDatabase);
  }, [
    connId,
    selectedDatabase,
    capabilities.tableBrowsing,
    tables,
    loadTables,
  ]);

  useEffect(() => {
    return registerTableListSearchFocus(() => {
      const selectSearch = () => {
        searchInputRef.current?.focus({ cursor: "all" });
      };
      if (searchInputRef.current) {
        selectSearch();
      } else {
        setTimeout(selectSearch, 50);
      }
    });
  }, []);

  // Cmd/Ctrl+F 打开搜索并选中已有内容, Escape 关闭
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isMod = e.metaKey || e.ctrlKey;
      if (isMod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSearchVisible(true);
        requestTableListSearchFocus();
      }
      if (e.key === "Escape" && searchVisible) {
        setSearchVisible(false);
        setSearchKeyword("");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [searchVisible, setSearchVisible, setSearchKeyword]);

  const handleCloseSearch = useCallback(() => {
    setSearchVisible(false);
    setSearchKeyword("");
  }, [setSearchVisible, setSearchKeyword]);

  const handleDropTable = useCallback(
    async (tableName: string, e: React.MouseEvent) => {
      e.stopPropagation();
      if (!connId || !selectedDatabase) return;
      if (clientReadOnly) {
        messageApi.warning("当前连接在配置中标记为只读，无法删除表。");
        return;
      }
      if (instanceReadOnly) {
        messageApi.warning(
          "实例处于只读（read_only / super_read_only），无法删除表。"
        );
        return;
      }
      try {
        await dropTable(connId, selectedDatabase, tableName);
        messageApi.success(`表 "${tableName}" 已删除`);
      } catch (err) {
        messageApi.error(
          `删除表失败: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [
      connId,
      selectedDatabase,
      dropTable,
      messageApi,
      clientReadOnly,
      instanceReadOnly,
    ]
  );

  const handleTruncateTable = useCallback(
    async (tableName: string, e: React.MouseEvent) => {
      e.stopPropagation();
      if (!connId || !selectedDatabase) return;
      if (clientReadOnly) {
        messageApi.warning("当前连接在配置中标记为只读，无法 TRUNCATE。");
        return;
      }
      try {
        if (
          await isConnectionGloballyReadOnly(
            connId,
            selectedDatabase,
            databaseType
          )
        ) {
          messageApi.warning(
            databaseType === "postgres"
              ? "当前 PostgreSQL 会话处于只读模式，无法执行 TRUNCATE。请切换到可写连接或调整事务只读设置。"
              : "实例处于只读（read_only / super_read_only），无法执行 TRUNCATE。请在可写主库或副本上操作。"
          );
          return;
        }
        await truncateTable(connId, selectedDatabase, tableName);
        messageApi.success(`表 "${tableName}" 已清空`);
      } catch (err) {
        messageApi.error({
          content: formatTruncateTableError(err),
          duration: 8,
        });
      }
    },
    [
      connId,
      selectedDatabase,
      databaseType,
      truncateTable,
      messageApi,
      clientReadOnly,
    ]
  );

  const columnDefinitions = useMemo<Record<string, ColumnType<TableInfo>>>(
    () => ({
      name: {
        title: "表名",
        dataIndex: "name",
        ellipsis: true,
        sorter: (a: TableInfo, b: TableInfo) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
        sortDirections: ["ascend", "descend"],
        render: (name: string, record: TableInfo) => (
          <span
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              minWidth: 0,
            }}
          >
            {record.table_type === "VIEW" ? (
              <EyeOutlined
                style={{ color: "var(--view-icon)", flexShrink: 0 }}
              />
            ) : (
              <TableOutlined
                style={{ color: "var(--table-icon)", flexShrink: 0 }}
              />
            )}
            <span
              className="db-mono-name"
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {name}
            </span>
          </span>
        ),
      },
      table_type: {
        title: "类型",
        dataIndex: "table_type",
        render: (type: string) => (
          <span className={`db-type-tag${type === "VIEW" ? " view" : ""}`}>
            {type}
          </span>
        ),
      },
      engine: {
        title: "引擎",
        dataIndex: "engine",
        render: (engine: string | null) => (
          <span className="db-mono-muted">{engine ?? "—"}</span>
        ),
      },
      rows: {
        title: "行数",
        dataIndex: "rows",
        align: "right",
        sorter: (a: TableInfo, b: TableInfo) => {
          const ra = a.rows ?? -1;
          const rb = b.rows ?? -1;
          return ra - rb;
        },
        sortDirections: ["descend", "ascend"],
        render: (rows: number | null) => (
          <span className="db-mono-num">
            {rows !== null ? rows.toLocaleString() : "—"}
          </span>
        ),
      },
      data_length: {
        title: "数据大小",
        dataIndex: "data_length",
        align: "right",
        sorter: (a: TableInfo, b: TableInfo) => {
          const sa = a.data_length ?? -1;
          const sb = b.data_length ?? -1;
          return sa - sb;
        },
        sortDirections: ["descend", "ascend"],
        render: (size: number | null) => (
          <span className="db-mono-num" style={{ color: "var(--text-2)" }}>
            {formatBytes(size)}
          </span>
        ),
      },
      index_length: {
        title: "索引容量",
        dataIndex: "index_length",
        align: "right",
        sorter: (a: TableInfo, b: TableInfo) => {
          const sa = a.index_length ?? -1;
          const sb = b.index_length ?? -1;
          return sa - sb;
        },
        sortDirections: ["descend", "ascend"],
        render: (size: number | null) => (
          <span className="db-mono-num" style={{ color: "var(--text-2)" }}>
            {formatBytes(size)}
          </span>
        ),
      },
      total_size: {
        title: "总占用",
        align: "right",
        sorter: (a: TableInfo, b: TableInfo) => {
          const sa = getTableTotalSize(a) ?? -1;
          const sb = getTableTotalSize(b) ?? -1;
          return sa - sb;
        },
        sortDirections: ["descend", "ascend"],
        defaultSortOrder: "descend",
        render: (_: unknown, record: TableInfo) => (
          <span className="db-mono-num">
            {formatBytes(getTableTotalSize(record))}
          </span>
        ),
      },
      comment: {
        title: "注释",
        dataIndex: "comment",
        ellipsis: true,
        render: (comment: string) =>
          comment ? (
            <Text type="secondary">{comment}</Text>
          ) : (
            <Text type="secondary">—</Text>
          ),
      },
      action: {
        title: "操作",
        align: "center",
        render: (_: unknown, record: TableInfo) => {
          const fav = favoriteTableKeys.has(
            favoriteTableKey(connectionId, selectedDatabase ?? "", record.name)
          );
          const isTable = record.table_type !== "VIEW";
          const isInspected = inspectedTableName === record.name;
          return (
            <Space size={2} onClick={(e) => e.stopPropagation()}>
              <Tooltip title={isInspected ? "收起详情预览" : "右侧预览详情"}>
                <Button
                  type="text"
                  size="small"
                  aria-label={`预览表 ${record.name} 详情`}
                  icon={
                    <ProfileOutlined
                      style={{
                        color: isInspected
                          ? "var(--accent)"
                          : "var(--text-3)",
                        fontSize: 13,
                      }}
                    />
                  }
                  onClick={() =>
                    setInspectedTableName((curr) =>
                      curr === record.name ? null : record.name
                    )
                  }
                />
              </Tooltip>
              {capabilities.favoriteTables && (
                <Tooltip title={fav ? "取消收藏" : "收藏"}>
                  <Button
                    aria-label={`${fav ? "取消收藏" : "收藏"} ${selectedDatabase}.${record.name}`}
                    type="text"
                    size="small"
                    icon={
                      fav ? (
                        <StarFilled
                          style={{ color: "#faad14", fontSize: 14 }}
                        />
                      ) : (
                        <StarOutlined
                          style={{
                            color: "var(--text-secondary)",
                            fontSize: 14,
                          }}
                        />
                      )
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      if (selectedDatabase) {
                        toggleFavorite({
                          connectionId,
                          database: selectedDatabase,
                          table: record.name,
                        });
                      }
                    }}
                  />
                </Tooltip>
              )}
              {capabilities.sqlFileImportExport && isTable && (
                <Tooltip title="导出为 SQL">
                  <Button
                    type="text"
                    size="small"
                    icon={<ExportOutlined />}
                    aria-label={`导出表 ${record.name} 为 SQL`}
                    disabled={!connId}
                    onClick={() => {
                      if (selectedDatabase) {
                        setTableExportTarget({
                          connId,
                          database: selectedDatabase,
                          table: record.name,
                        });
                      }
                    }}
                  />
                </Tooltip>
              )}
              {capabilities.schemaManagement &&
                isTable &&
                (writeBlocked ? (
                  <Tooltip
                    title={
                      clientReadOnly
                        ? "当前连接为只读配置，无法 TRUNCATE"
                        : "只读实例无法 TRUNCATE"
                    }
                  >
                    <span onClick={(e) => e.stopPropagation()}>
                      <Button
                        type="text"
                        size="small"
                        icon={<ClearOutlined />}
                        disabled
                        aria-label={`清空表 ${record.name}`}
                      />
                    </span>
                  </Tooltip>
                ) : (
                  <Popconfirm
                    title="确认清空表"
                    description={`将清空表「${record.name}」的全部数据行且不可恢复；表结构保留。是否继续？`}
                    onConfirm={(e) =>
                      handleTruncateTable(
                        record.name,
                        e as unknown as React.MouseEvent
                      )
                    }
                    onCancel={(e) => e?.stopPropagation()}
                    okText="清空"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    getPopupContainer={() => document.body}
                  >
                    <Tooltip title="清空表">
                      <Button
                        type="text"
                        size="small"
                        icon={<ClearOutlined />}
                        onClick={(e) => e.stopPropagation()}
                        aria-label={`清空表 ${record.name}`}
                      />
                    </Tooltip>
                  </Popconfirm>
                ))}
              {capabilities.schemaManagement &&
                (writeBlocked ? (
                  <Tooltip
                    title={
                      clientReadOnly
                        ? "当前连接为只读配置，无法删除表"
                        : "只读实例无法删除表"
                    }
                  >
                    <span onClick={(e) => e.stopPropagation()}>
                      <Button
                        type="text"
                        danger
                        size="small"
                        icon={<DeleteOutlined />}
                        disabled
                      />
                    </span>
                  </Tooltip>
                ) : (
                  <Popconfirm
                    title="确认删除"
                    description={`确定要删除表 "${record.name}" 吗？此操作不可恢复！`}
                    onConfirm={(e) =>
                      handleDropTable(
                        record.name,
                        e as unknown as React.MouseEvent
                      )
                    }
                    onCancel={(e) => e?.stopPropagation()}
                    okText="删除"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                  >
                    <Tooltip title="删除表">
                      <Button
                        type="text"
                        danger
                        size="small"
                        icon={<DeleteOutlined />}
                        onClick={(e) => e.stopPropagation()}
                      />
                    </Tooltip>
                  </Popconfirm>
                ))}
            </Space>
          );
        },
      },
    }),
    [
      handleDropTable,
      handleTruncateTable,
      writeBlocked,
      clientReadOnly,
      capabilities.favoriteTables,
      capabilities.schemaManagement,
      capabilities.sqlFileImportExport,
      connId,
      connectionId,
      selectedDatabase,
      favoriteTableKeys,
      toggleFavorite,
      inspectedTableName,
    ]
  );

  const tableList = useMemo(
    () => (selectedDatabase ? (tables[selectedDatabase] ?? []) : []),
    [selectedDatabase, tables]
  );
  const storageSummary = useMemo(
    () => summarizeTableStorage(tableList),
    [tableList]
  );
  const primaryEngine = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tableList) {
      if (t.engine) {
        counts.set(t.engine, (counts.get(t.engine) ?? 0) + 1);
      }
    }
    let best: string | null = null;
    let max = 0;
    for (const [eng, count] of counts) {
      if (count > max) {
        best = eng;
        max = count;
      }
    }
    return best;
  }, [tableList]);
  const inspectedTable = useMemo(
    () =>
      inspectedTableName
        ? (tableList.find((t) => t.name === inspectedTableName) ?? null)
        : null,
    [inspectedTableName, tableList]
  );
  const filteredList = useMemo(() => {
    let list = filterTables(tableList, searchKeyword);
    if (typeFilter === "VIEW") {
      list = list.filter((t) => t.table_type === "VIEW");
    } else if (typeFilter === "TABLE") {
      list = list.filter((t) => t.table_type !== "VIEW");
    }
    return largeIndexOnly ? filterLargeIndexTables(list) : list;
  }, [tableList, searchKeyword, typeFilter, largeIndexOnly]);

  const getAutoFitWidth = useMemo(
    () =>
      createListColumnAutoFit(
        columnDefinitions,
        filteredList,
        getTableListCellText,
        {
          sortableHeaders: true,
          headerLabels: {
            name: "表名",
            table_type: "类型",
            engine: "引擎",
            rows: "行数",
            data_length: "数据大小",
            index_length: "索引容量",
            total_size: "总占用",
            comment: "注释",
            action: "操作",
          },
          minWidths: { action: DEFAULT_TABLE_LIST_COLUMN_WIDTHS.action },
        }
      ),
    [columnDefinitions, filteredList]
  );

  const columns = useMemo(
    () =>
      buildOrderedListColumns(
        columnDefinitions,
        tableListColumnOrder,
        getColumnWidth,
        handleColumnResize,
        { sortableHeaders: true, getAutoFitWidth }
      ),
    [
      columnDefinitions,
      tableListColumnOrder,
      getColumnWidth,
      handleColumnResize,
      getAutoFitWidth,
    ]
  );

  const handleRowClick = useCallback(
    (record: TableInfo) => {
      if (connId && selectedDatabase) {
        selectTable(connId, selectedDatabase, record.name);
      }
    },
    [connId, selectedDatabase, selectTable]
  );

  const handleEditDbSuccess = useCallback(async () => {
    setEditDbModalOpen(false);
    if (connId) {
      await refresh(connId);
    }
  }, [connId, refresh]);

  const handleDropDatabase = useCallback(async () => {
    if (!connId || !selectedDatabase || systemDb) return;
    const objectNoun = capabilities.databaseObjectNoun;
    if (clientReadOnly) {
      messageApi.warning(`当前连接在配置中标记为只读，无法删除${objectNoun}。`);
      return;
    }
    if (instanceReadOnly) {
      messageApi.warning(
        databaseType === "postgres"
          ? `当前 PostgreSQL 会话处于只读模式，无法删除${objectNoun}。`
          : `实例处于只读（read_only / super_read_only），无法删除${objectNoun}。`
      );
      return;
    }
    try {
      await dropDatabase(connId, selectedDatabase);
      messageApi.success(`${objectNoun}「${selectedDatabase}」已删除`);
    } catch (err) {
      messageApi.error(err instanceof Error ? err.message : String(err));
    }
  }, [
    connId,
    selectedDatabase,
    systemDb,
    dropDatabase,
    messageApi,
    clientReadOnly,
    instanceReadOnly,
    capabilities.databaseObjectNoun,
    databaseType,
  ]);

  if (!selectedDatabase) {
    return null;
  }

  const isMacPlatform =
    typeof navigator !== "undefined" && navigator.platform.includes("Mac");

  return (
    <div className="overview-root">
      {contextHolder}

      <Tabs
        activeKey={dbOverviewTab}
        onChange={(k) =>
          setDbOverviewTab(k as "tables" | "routines" | "events")
        }
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
        }}
        className="full-height-tabs overview-tabs"
        items={[
          {
            key: "tables",
            label: (
              <span>
                <TableOutlined style={{ marginRight: 5 }} />表
                <span className="overview-tab-count">{tableList.length}</span>
              </span>
            ),
            children: (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  height: "100%",
                  minHeight: 0,
                }}
              >
                {/* 对象标题与主操作栏 */}
                <div className="obj-head">
                  <div className="obj-title">
                    <div className="obj-icon">
                      <DatabaseOutlined />
                    </div>
                    <div className="obj-name">
                      <div className="obj-crumb">
                        {activeConnection?.config.name && (
                          <>
                            <span className="obj-crumb-mono">
                              {activeConnection.config.name}
                            </span>
                            <RightOutlined style={{ fontSize: 9 }} />
                          </>
                        )}
                        <span>
                          {capabilities.databaseObjectNoun === "schema"
                            ? "Schema"
                            : "数据库"}
                        </span>
                      </div>
                      <h1 className="obj-heading" title={selectedDatabase}>
                        {selectedDatabase}
                      </h1>
                    </div>
                  </div>

                  <div className="obj-actions">
                    <Button
                      size="small"
                      icon={<SyncOutlined />}
                      disabled={!activeConnection?.config.id}
                      onClick={() => {
                        setDataTaskKind("row_sync");
                        setDataTaskOpen(true);
                      }}
                    >
                      数据同步
                    </Button>
                    <Button
                      size="small"
                      icon={<SwapOutlined />}
                      disabled={!activeConnection?.config.id}
                      onClick={() => {
                        setDataTaskKind("transfer");
                        setDataTaskOpen(true);
                      }}
                    >
                      数据传输
                    </Button>
                    {capabilities.sqlFileImportExport && (
                      <DatabaseSqlFileActions
                        connId={connId}
                        database={selectedDatabase}
                        disabled={!connId || writeBlocked}
                        exportTable={
                          tableExportTarget?.connId === connId &&
                          tableExportTarget.database === selectedDatabase
                            ? tableExportTarget.table
                            : undefined
                        }
                        onCloseTableExport={() => setTableExportTarget(null)}
                      />
                    )}
                    <Tooltip
                      title={
                        databaseType === "postgres"
                          ? "查看 PostgreSQL 版本、连接 ID、只读状态等"
                          : databaseType === "sqlite"
                            ? "查看 SQLite 版本、只读状态、database 等"
                            : databaseType === "clickhouse"
                              ? "查看 ClickHouse 版本、主机、当前 database、时区等"
                              : "查看 @@version、连接 ID、@@read_only 等"
                      }
                    >
                      <Button
                        type="default"
                        size="small"
                        icon={<InfoCircleOutlined />}
                        aria-label="会话信息"
                        onClick={() => setSessionDrawerOpen(true)}
                        disabled={!connId}
                      />
                    </Tooltip>
                    {capabilities.databaseManagement && (
                      <Tooltip
                        title={
                          !connId
                            ? "请先连接"
                            : writeBlocked
                              ? clientReadOnly
                                ? `只读连接无法修改${capabilities.databaseObjectNoun}属性`
                                : `只读实例下无法修改${capabilities.databaseObjectNoun}属性`
                              : capabilities.charsetAndCollation
                                ? `编辑${capabilities.databaseObjectNoun}（名称、字符集）`
                                : `编辑${capabilities.databaseObjectNoun}（仅名称）`
                        }
                      >
                        <Button
                          type="default"
                          size="small"
                          icon={<EditOutlined />}
                          disabled={!connId || writeBlocked}
                          onClick={() => setEditDbModalOpen(true)}
                        />
                      </Tooltip>
                    )}
                    {capabilities.databaseManagement &&
                      (writeBlocked ? (
                        <Tooltip
                          title={
                            systemDb
                              ? `系统${capabilities.databaseObjectNoun}不可删除`
                              : !connId
                                ? "请先连接"
                                : clientReadOnly
                                  ? `只读连接无法删除${capabilities.databaseObjectNoun}`
                                  : `只读实例无法删除${capabilities.databaseObjectNoun}`
                          }
                        >
                          <span>
                            <Button
                              type="default"
                              danger
                              size="small"
                              icon={<DeleteOutlined />}
                              disabled={!connId || systemDb || writeBlocked}
                            />
                          </span>
                        </Tooltip>
                      ) : (
                        <Popconfirm
                          title={`删除${capabilities.databaseObjectNoun}`}
                          description={`确定删除${capabilities.databaseObjectNoun}「${selectedDatabase}」吗？将删除其中所有表与数据，且不可恢复。`}
                          okText="删除"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void handleDropDatabase()}
                        >
                          <Tooltip
                            title={
                              systemDb
                                ? `系统${capabilities.databaseObjectNoun}不可删除`
                                : !connId
                                  ? "请先连接"
                                  : `删除当前${capabilities.databaseObjectNoun}`
                            }
                          >
                            <span>
                              <Button
                                type="default"
                                danger
                                size="small"
                                icon={<DeleteOutlined />}
                                disabled={!connId || systemDb}
                              />
                            </span>
                          </Tooltip>
                        </Popconfirm>
                      ))}
                    {capabilities.schemaManagement && (
                      <Tooltip
                        title={
                          writeBlocked
                            ? clientReadOnly
                              ? "只读连接无法新建表"
                              : "只读实例无法新建表"
                            : undefined
                        }
                      >
                        <Button
                          type="primary"
                          icon={<PlusOutlined />}
                          size="small"
                          disabled={writeBlocked}
                          onClick={() => setCreateModalOpen(true)}
                        >
                          新建表
                        </Button>
                      </Tooltip>
                    )}
                  </div>
                </div>

                {/* 统计指标条 */}
                <div className="stats-strip">
                  <div className="stat-pill">
                    <span className="stat-pill-dot" />
                    <span>表 / 视图</span>
                    <b>
                      {searchKeyword.trim() ||
                      largeIndexOnly ||
                      typeFilter !== "all"
                        ? `${filteredList.length} / ${tableList.length}`
                        : tableList.length}
                    </b>
                  </div>
                  <div className="stat-pill">
                    <span>数据合计</span>
                    <b>{formatBytes(storageSummary.totalDataLength)}</b>
                  </div>
                  <div className="stat-pill">
                    <span>索引合计</span>
                    <b>{formatBytes(storageSummary.totalIndexLength)}</b>
                  </div>
                  <div className="stat-pill">
                    <span>总占用</span>
                    <b>{formatBytes(storageSummary.totalSize)}</b>
                  </div>
                  {primaryEngine && (
                    <div className="stat-pill">
                      <span>引擎</span>
                      <b>{primaryEngine}</b>
                    </div>
                  )}
                </div>

                {/* 筛选与密度工具栏 */}
                <div className="overview-toolbar">
                  {searchVisible ? (
                    <div className="overview-search-input-wrap">
                      <SafeInput
                        ref={searchInputRef}
                        prefix={
                          <SearchOutlined
                            style={{ color: "var(--text-3)" }}
                          />
                        }
                        placeholder="搜索表名或注释..."
                        value={searchKeyword}
                        onChange={(e) => setSearchKeyword(e.target.value)}
                        allowClear
                        size="small"
                        style={{ flex: 1 }}
                      />
                      <Button
                        type="text"
                        size="small"
                        icon={<CloseOutlined />}
                        aria-label="关闭搜索"
                        onClick={handleCloseSearch}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="overview-search-trigger"
                      onClick={() => {
                        setSearchVisible(true);
                        setTimeout(
                          () => searchInputRef.current?.focus(),
                          50
                        );
                      }}
                    >
                      <SearchOutlined style={{ fontSize: 13 }} />
                      <span>搜索表名...</span>
                      <span className="app-cmdk-kbd">
                        {isMacPlatform ? "⌘F" : "Ctrl F"}
                      </span>
                    </button>
                  )}

                  <div className="overview-chips">
                    <button
                      type="button"
                      className={`filter-chip${typeFilter === "all" ? " on" : ""}`}
                      onClick={() => setTypeFilter("all")}
                    >
                      <span className="filter-chip-k">类型</span>
                      <span>全部</span>
                    </button>
                    <button
                      type="button"
                      className={`filter-chip${typeFilter === "TABLE" ? " on" : ""}`}
                      onClick={() => setTypeFilter("TABLE")}
                    >
                      <span className="filter-chip-k">类型</span>
                      <span>表</span>
                    </button>
                    <button
                      type="button"
                      className={`filter-chip${typeFilter === "VIEW" ? " on" : ""}`}
                      onClick={() => setTypeFilter("VIEW")}
                    >
                      <span className="filter-chip-k">类型</span>
                      <span>视图</span>
                    </button>
                    <Tooltip title="仅显示索引容量偏大或索引超过数据容量的表">
                      <button
                        type="button"
                        className={`filter-chip${largeIndexOnly ? " on" : ""}`}
                        onClick={() => setLargeIndexOnly((v) => !v)}
                      >
                        <FilterOutlined style={{ fontSize: 11 }} />
                        <span>大索引</span>
                      </button>
                    </Tooltip>
                  </div>

                  <div className="overview-toolbar-right">
                    <div className="density-seg" role="group" aria-label="行高密度">
                      <Tooltip title="标准行高">
                        <button
                          type="button"
                          className={density === "normal" ? "active" : ""}
                          aria-label="标准行高"
                          onClick={() => setDensity("normal")}
                        >
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                          >
                            <path d="M4 6.5h16M4 12h16M4 17.5h16" />
                          </svg>
                        </button>
                      </Tooltip>
                      <Tooltip title="紧凑行高">
                        <button
                          type="button"
                          className={density === "compact" ? "active" : ""}
                          aria-label="紧凑行高"
                          onClick={() => setDensity("compact")}
                        >
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                          >
                            <path d="M4 5h16M4 8.5h16M4 12h16M4 15.5h16M4 19h16" />
                          </svg>
                        </button>
                      </Tooltip>
                    </div>
                    <Tooltip title="刷新列表">
                      <Button
                        size="small"
                        icon={<ReloadOutlined />}
                        aria-label="刷新列表"
                        loading={treeLoading}
                        disabled={!connId}
                        onClick={() => connId && void refresh(connId)}
                      />
                    </Tooltip>
                  </div>
                </div>

                {/* 表格主体 + 右侧快速详情检查抽屉 */}
                <div className="overview-split">
                  <div
                    ref={tableListContainerRef}
                    className={`overview-grid-pane${density === "compact" ? " density-compact" : ""}`}
                  >
                    <Spin spinning={treeLoading && tableList.length === 0}>
                      {tableList.length > 0 ? (
                        <SortableListTable<TableInfo>
                          className="database-table-list"
                          columns={columns}
                          dataSource={filteredList}
                          rowKey="name"
                          size="small"
                          pagination={false}
                          virtual
                          sortableColumnIds={sortableColumnIds}
                          sensors={tableListDnd.sensors}
                          onColumnDragEnd={tableListDnd.onDragEnd}
                          rowClassName={(record) =>
                            inspectedTableName === record.name
                              ? "ant-table-row-inspected"
                              : ""
                          }
                          onRow={(record) => ({
                            onClick: () => handleRowClick(record),
                            style: { cursor: "pointer" },
                            title: record.comment || "无注释",
                          })}
                          scroll={{
                            x: tableListScrollX,
                            y: tableListScrollY ?? 320,
                          }}
                        />
                      ) : (
                        !treeLoading && (
                          <Empty
                            description="该数据库中没有表"
                            style={{ marginTop: 64 }}
                          />
                        )
                      )}
                    </Spin>
                  </div>

                  {inspectedTable && (
                    <TableInspectorDrawer
                      connId={connId}
                      database={selectedDatabase}
                      table={inspectedTable}
                      canExportSql={capabilities.sqlFileImportExport}
                      canViewIndexes={capabilities.indexManagement}
                      canViewDdl={
                        capabilities.schemaManagement &&
                        databaseType !== "sqlserver"
                      }
                      onClose={() => setInspectedTableName(null)}
                      onOpenData={(tableName) => {
                        setTableContentActiveTab("data");
                        void selectTable(connId, selectedDatabase, tableName);
                      }}
                      onOpenStructure={(tableName) => {
                        setTableContentActiveTab("structure");
                        void selectTable(connId, selectedDatabase, tableName);
                      }}
                      onExportSql={(tableName) => {
                        setTableExportTarget({
                          connId,
                          database: selectedDatabase,
                          table: tableName,
                        });
                      }}
                    />
                  )}
                </div>
              </div>
            ),
          },
          ...(capabilities.routineManagement
            ? [
                {
                  key: "routines",
                  label: (
                    <span>
                      <FunctionOutlined style={{ marginRight: 5 }} />
                      例程
                    </span>
                  ),
                  children: (
                    <div
                      style={{
                        height: "100%",
                        display: "flex",
                        flexDirection: "column",
                        minHeight: 0,
                        overflow: "hidden",
                        padding: "14px 16px",
                      }}
                    >
                      <Space style={{ marginBottom: 10, flexShrink: 0 }}>
                        <DatabaseOutlined style={{ color: "var(--accent)" }} />
                        <Title level={5} style={{ margin: 0 }}>
                          {selectedDatabase}
                        </Title>
                        <Text type="secondary">存储过程与函数</Text>
                      </Space>
                      <DeferredFeature<RoutineListProps>
                        active={dbOverviewTab === "routines"}
                        loader={loadRoutineList}
                        onClose={() => setDbOverviewTab("tables")}
                      >
                        {(Feature) => (
                          <Feature remeasureKey={overviewListRemeasureKey} />
                        )}
                      </DeferredFeature>
                    </div>
                  ),
                },
              ]
            : []),
          ...(capabilities.eventManagement
            ? [
                {
                  key: "events",
                  label: (
                    <span>
                      <ClockCircleOutlined style={{ marginRight: 5 }} />
                      事件
                    </span>
                  ),
                  children: (
                    <div
                      style={{
                        height: "100%",
                        display: "flex",
                        flexDirection: "column",
                        minHeight: 0,
                        overflow: "hidden",
                        padding: "14px 16px",
                      }}
                    >
                      <Space style={{ marginBottom: 10, flexShrink: 0 }}>
                        <DatabaseOutlined style={{ color: "var(--accent)" }} />
                        <Title level={5} style={{ margin: 0 }}>
                          {selectedDatabase}
                        </Title>
                        <Text type="secondary">定时事件（EVENT）</Text>
                      </Space>
                      <DeferredFeature<EventListProps>
                        active={dbOverviewTab === "events"}
                        loader={loadEventList}
                        onClose={() => setDbOverviewTab("tables")}
                      >
                        {(Feature) => (
                          <Feature remeasureKey={overviewListRemeasureKey} />
                        )}
                      </DeferredFeature>
                    </div>
                  ),
                },
              ]
            : []),
        ]}
      />

      <Drawer
        title="会话信息"
        placement="right"
        width={400}
        open={sessionDrawerOpen}
        onClose={() => {
          setSessionDrawerOpen(false);
          setSessionInfo(null);
        }}
        styles={{ body: { padding: "12px 16px" } }}
      >
        <Spin spinning={sessionLoading}>
          {sessionInfo ? (
            <Descriptions column={1} size="small" bordered>
              <Descriptions.Item label={sessionLabels.version}>
                {sessionInfo.version}
              </Descriptions.Item>
              <Descriptions.Item label={sessionLabels.hostname}>
                {sessionInfo.hostname}
              </Descriptions.Item>
              <Descriptions.Item label={sessionLabels.readOnly}>
                {sessionInfo.server_read_only ? "是" : "否"}
              </Descriptions.Item>
              <Descriptions.Item label="SHOW GRANTS（可写）">
                {sessionInfo.grant_write_capable
                  ? "是（含 DML/DDL 等）"
                  : "否（仅 SELECT/USAGE 等，界面已按只读灰显）"}
              </Descriptions.Item>
              <Descriptions.Item label="会话查询超时 (ms)">
                {sessionInfo.max_execution_time_ms}
                <Text type="secondary" style={{ fontSize: 11, marginLeft: 6 }}>
                  {sessionLabels.timeoutHelp}
                </Text>
              </Descriptions.Item>
              <Descriptions.Item label={sessionLabels.timeZone}>
                {sessionInfo.time_zone}
              </Descriptions.Item>
              <Descriptions.Item label={sessionLabels.database}>
                {sessionInfo.database ?? "—"}
              </Descriptions.Item>
              <Descriptions.Item label={sessionLabels.connectionId}>
                {sessionInfo.connection_id}
              </Descriptions.Item>
            </Descriptions>
          ) : !sessionLoading ? (
            <Text type="secondary">暂无数据</Text>
          ) : null}
        </Spin>
      </Drawer>

      {/* 新建表对话框 */}
      <DeferredFeature
        active={dataTaskOpen}
        loader={loadDataTaskPanel}
        onClose={() => setDataTaskOpen(false)}
        modal
      >
        {(Feature) => (
          <Feature
            open={dataTaskOpen}
            kind={dataTaskKind}
            seed={{
              source: {
                saved_connection_id: activeConnection?.config.id ?? "",
                database: selectedDatabase,
              },
            }}
            onClose={() => setDataTaskOpen(false)}
          />
        )}
      </DeferredFeature>
      {capabilities.schemaManagement && (
        <CreateTableModal
          open={createModalOpen}
          onCancel={() => setCreateModalOpen(false)}
          onSuccess={() => {
            setCreateModalOpen(false);
            messageApi.success("表创建成功");
          }}
          connId={connId}
          database={selectedDatabase}
          onCreateTable={createTable}
        />
      )}
      {capabilities.databaseManagement && (
        <DatabaseEditModal
          open={editDbModalOpen}
          database={selectedDatabase}
          connId={connId}
          onClose={() => setEditDbModalOpen(false)}
          onSuccess={handleEditDbSuccess}
        />
      )}
    </div>
  );
}
