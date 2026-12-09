import { useEffect, useState } from "react";
import { Button, Spin, Tooltip, message } from "antd";
import {
  TableOutlined,
  EyeOutlined,
  CloseOutlined,
  EditOutlined,
  DownloadOutlined,
  CopyOutlined,
} from "@ant-design/icons";
import type { ColumnInfo, IndexInfo, TableInfo } from "../../types";
import * as api from "../../services/tauriCommands";
import { formatBytes } from "../../utils/formatBytes";
import { getTableTotalSize } from "../../utils/tableStorageStats";

export interface TableInspectorDrawerProps {
  connId: string;
  database: string;
  table: TableInfo;
  canExportSql: boolean;
  canViewIndexes: boolean;
  canViewDdl: boolean;
  onClose: () => void;
  onOpenData: (tableName: string) => void;
  onOpenStructure: (tableName: string) => void;
  onExportSql: (tableName: string) => void;
}

type InspectorTab = "fields" | "indexes" | "ddl" | "info";

export function TableInspectorDrawer({
  connId,
  database,
  table,
  canExportSql,
  canViewIndexes,
  canViewDdl,
  onClose,
  onOpenData,
  onOpenStructure,
  onExportSql,
}: TableInspectorDrawerProps) {
  const [activeTab, setActiveTab] = useState<InspectorTab>("fields");
  const [fields, setFields] = useState<ColumnInfo[] | null>(null);
  const [indexes, setIndexes] = useState<IndexInfo[] | null>(null);
  const [ddl, setDdl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [messageApi, contextHolder] = message.useMessage();

  const isView = table.table_type === "VIEW";

  // 切换目标表时清空旧缓存
  useEffect(() => {
    setFields(null);
    setIndexes(null);
    setDdl(null);
    setError(null);
  }, [connId, database, table.name]);

  // Esc 关闭抽屉
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  // 按需加载字段 / 索引 / DDL
  useEffect(() => {
    if (!connId || !database || !table.name) return;
    let cancelled = false;

    if (activeTab === "fields" && fields === null) {
      setLoading(true);
      setError(null);
      void api
        .getTableStructure(connId, database, table.name)
        .then((cols) => {
          if (!cancelled) setFields(cols);
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(String(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    } else if (activeTab === "indexes" && indexes === null && canViewIndexes) {
      setLoading(true);
      setError(null);
      void api
        .listIndexes(connId, database, table.name)
        .then((list) => {
          if (!cancelled) setIndexes(list);
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(String(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    } else if (activeTab === "ddl" && ddl === null && canViewDdl) {
      setLoading(true);
      setError(null);
      void api
        .getTableDefinition(connId, database, table.name)
        .then((sql) => {
          if (!cancelled) setDdl(sql);
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(String(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [
    activeTab,
    connId,
    database,
    table.name,
    fields,
    indexes,
    ddl,
    canViewIndexes,
    canViewDdl,
  ]);

  const handleCopyName = async () => {
    try {
      await navigator.clipboard.writeText(table.name);
      messageApi.success(`已复制表名「${table.name}」`);
    } catch {
      messageApi.error("复制失败");
    }
  };

  return (
    <aside className="inspector-drawer" aria-label="对象详情预览">
      {contextHolder}
      <div className="inspector-head">
        <div className="inspector-top">
          <span className={`inspector-top-icon${isView ? " view" : ""}`}>
            {isView ? <EyeOutlined /> : <TableOutlined />}
          </span>
          <h2 title={table.name}>{table.name}</h2>
          <Tooltip title="关闭预览 (Esc)">
            <button
              type="button"
              className="app-icon-btn"
              onClick={onClose}
              aria-label="关闭对象预览"
              style={{ width: 24, height: 24 }}
            >
              <CloseOutlined style={{ fontSize: 12 }} />
            </button>
          </Tooltip>
        </div>

        <div className="inspector-meta">
          <span>{table.table_type}</span>
          {table.engine && <span>{table.engine}</span>}
          {table.rows !== null && (
            <span>{table.rows.toLocaleString()} 行</span>
          )}
        </div>

        <div className="inspector-btns">
          <Button
            size="small"
            icon={<TableOutlined />}
            onClick={() => onOpenData(table.name)}
          >
            查看数据
          </Button>
          <Button
            size="small"
            icon={<EditOutlined />}
            onClick={() => onOpenStructure(table.name)}
          >
            设计表
          </Button>
        </div>
      </div>

      <div className="inspector-tabs" role="tablist">
        <button
          type="button"
          className={activeTab === "fields" ? "active" : ""}
          onClick={() => setActiveTab("fields")}
        >
          字段
        </button>
        {canViewIndexes && (
          <button
            type="button"
            className={activeTab === "indexes" ? "active" : ""}
            onClick={() => setActiveTab("indexes")}
          >
            索引
          </button>
        )}
        {canViewDdl && (
          <button
            type="button"
            className={activeTab === "ddl" ? "active" : ""}
            onClick={() => setActiveTab("ddl")}
          >
            DDL
          </button>
        )}
        <button
          type="button"
          className={activeTab === "info" ? "active" : ""}
          onClick={() => setActiveTab("info")}
        >
          信息
        </button>
      </div>

      <div className="inspector-body">
        <Spin spinning={loading}>
          {error ? (
            <pre className="inspector-code" style={{ color: "var(--warn)" }}>
              {error}
            </pre>
          ) : activeTab === "fields" ? (
            <>
              <div className="inspector-section-label">
                字段 · {fields?.length ?? 0}
              </div>
              {fields && fields.length > 0 ? (
                fields.map((col) => (
                  <div className="inspector-field-card" key={col.name}>
                    <div className="inspector-field-name">{col.name}</div>
                    <div className="inspector-field-type">{col.column_type}</div>
                    <div className="inspector-field-meta">
                      {col.key && (
                        <span className="inspector-pill pk">{col.key}</span>
                      )}
                      <span
                        className={`inspector-pill${!col.nullable ? " nn" : ""}`}
                      >
                        {col.nullable ? "NULL" : "NOT NULL"}
                      </span>
                      {col.default_value !== null && (
                        <span className="inspector-pill">
                          DEFAULT {col.default_value}
                        </span>
                      )}
                      {col.comment && (
                        <span
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={col.comment}
                        >
                          {col.comment}
                        </span>
                      )}
                    </div>
                  </div>
                ))
              ) : !loading ? (
                <div className="inspector-code">暂无字段信息。</div>
              ) : null}
            </>
          ) : activeTab === "indexes" ? (
            <>
              <div className="inspector-section-label">
                索引 · {indexes?.length ?? 0}
              </div>
              {indexes && indexes.length > 0 ? (
                indexes.map((idx) => (
                  <div className="inspector-field-card" key={idx.name}>
                    <div className="inspector-field-name">{idx.name}</div>
                    <div className="inspector-field-type">{idx.index_type}</div>
                    <div className="inspector-field-meta">
                      {idx.is_primary && (
                        <span className="inspector-pill pk">PK</span>
                      )}
                      {idx.unique && !idx.is_primary && (
                        <span className="inspector-pill nn">UNIQUE</span>
                      )}
                      <span className="inspector-pill">
                        {idx.columns.map((c) => c.column_name).join(", ")}
                      </span>
                    </div>
                  </div>
                ))
              ) : !loading ? (
                <div className="inspector-code">该对象没有索引。</div>
              ) : null}
            </>
          ) : activeTab === "ddl" ? (
            <>
              <div className="inspector-section-label">建表语句</div>
              <pre className="inspector-code">
                {ddl ?? (loading ? "加载中..." : "无法获取建表语句。")}
              </pre>
            </>
          ) : (
            <>
              <div className="inspector-section-label">基本信息</div>
              <dl className="inspector-kv">
                <dt>所属库</dt>
                <dd>{database}</dd>
                <dt>类型</dt>
                <dd>{table.table_type}</dd>
                <dt>引擎</dt>
                <dd>{table.engine ?? "—"}</dd>
                <dt>行数</dt>
                <dd>
                  {table.rows !== null ? table.rows.toLocaleString() : "—"}
                </dd>
                <dt>数据大小</dt>
                <dd>{formatBytes(table.data_length)}</dd>
                <dt>索引容量</dt>
                <dd>{formatBytes(table.index_length)}</dd>
                <dt>总占用</dt>
                <dd>{formatBytes(getTableTotalSize(table))}</dd>
                {fields !== null && (
                  <>
                    <dt>字段数</dt>
                    <dd>{fields.length}</dd>
                  </>
                )}
                {table.comment && (
                  <>
                    <dt>注释</dt>
                    <dd>{table.comment}</dd>
                  </>
                )}
              </dl>
            </>
          )}
        </Spin>
      </div>

      <div className="inspector-foot">
        {canExportSql && !isView && (
          <Button
            size="small"
            icon={<DownloadOutlined />}
            style={{ flex: 1 }}
            onClick={() => onExportSql(table.name)}
          >
            导出为 SQL
          </Button>
        )}
        <Tooltip title="复制表名">
          <Button
            size="small"
            icon={<CopyOutlined />}
            aria-label="复制表名"
            onClick={() => void handleCopyName()}
            style={!canExportSql || isView ? { flex: 1 } : undefined}
          >
            {!canExportSql || isView ? "复制表名" : undefined}
          </Button>
        </Tooltip>
      </div>
    </aside>
  );
}
