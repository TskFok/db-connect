import type { DatabaseType } from "../types";
import { quoteIdentifier } from "./sqlCompletion";

/**
 * 将多条 SQL 语句拆分为单条（按分号分隔，考虑引号、-- 与 # 行注释、块注释内的分号）
 */
export function splitSqlStatements(sql: string): string[] {
  const trimmed = sql.trim();
  if (!trimmed) return [];
  const result: string[] = [];
  let current = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  while (i < trimmed.length) {
    const c = trimmed[i];
    if (inLineComment) {
      current += c;
      if (c === "\n") inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (c === "*" && trimmed[i + 1] === "/") {
        current += "*/";
        inBlockComment = false;
        i += 2;
      } else {
        current += c;
        i++;
      }
      continue;
    }
    if (escaped) {
      current += c;
      escaped = false;
      i++;
      continue;
    }
    if (c === "\\" && (inSingle || inDouble)) {
      escaped = true;
      current += c;
      i++;
      continue;
    }
    if (!inSingle && !inDouble && !inBacktick) {
      if (c === "-" && trimmed[i + 1] === "-") {
        current += "--";
        inLineComment = true;
        i += 2;
        continue;
      }
      if (c === "#") {
        current += c;
        inLineComment = true;
        i++;
        continue;
      }
      if (c === "/" && trimmed[i + 1] === "*") {
        current += "/*";
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (c === "'") {
        inSingle = true;
        current += c;
        i++;
        continue;
      }
      if (c === '"') {
        inDouble = true;
        current += c;
        i++;
        continue;
      }
      if (c === "`") {
        inBacktick = true;
        current += c;
        i++;
        continue;
      }
      if (c === ";") {
        const stmt = current.trim();
        if (stmt) result.push(stmt);
        current = "";
        i++;
        continue;
      }
    } else {
      if (c === "'" && inSingle) inSingle = false;
      if (c === '"' && inDouble) inDouble = false;
      if (c === "`" && inBacktick) inBacktick = false;
    }
    current += c;
    i++;
  }
  const last = current.trim();
  if (last) result.push(last);
  return result;
}

/** 超过该条数时，SQL 编辑器结果区使用摘要 + 可折叠列表，避免海量 DOM */
export const BULK_EXECUTED_SQL_UI_THRESHOLD = 20;

/** 批量模式下折叠面板内最多渲染的条数（其余提示用户在编辑器中查看） */
export const BULK_EXECUTED_SQL_PREVIEW_CAP = 200;

export interface ExecutedSqlPreview {
  total: number;
  visibleSlice: string[];
  hiddenCount: number;
  isBulk: boolean;
}

/**
 * 计算已执行 SQL 列表的展示摘要（批量执行时仅切片 + 计数）
 */
export function getExecutedSqlPreview(
  list: string[],
  threshold: number,
  previewCap: number
): ExecutedSqlPreview {
  const total = list.length;
  if (total === 0) {
    return { total: 0, visibleSlice: [], hiddenCount: 0, isBulk: false };
  }
  const isBulk = total > threshold;
  if (!isBulk) {
    return { total, visibleSlice: list.slice(), hiddenCount: 0, isBulk: false };
  }
  const cap = Math.max(0, Math.floor(previewCap));
  const visibleSlice = list.slice(0, cap);
  const hiddenCount = total - visibleSlice.length;
  return { total, visibleSlice, hiddenCount, isBulk: true };
}

/** 转义 SQL 字符串中的单引号和反斜杠，确保 MySQL 默认字符串模式下字面量可保真 */
export function escapeSqlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "''");
}

/** 按方言转义字符串字面量内容（不含外层引号） */
export function escapeSqlStringForDialect(
  value: string,
  dialect: DatabaseType = "mysql"
): string {
  if (
    dialect === "postgres" ||
    dialect === "sqlite" ||
    dialect === "sqlserver"
  ) {
    return value.replace(/'/g, "''");
  }
  return escapeSqlString(value);
}

/** 转义 MySQL 标识符（数据库名、表名、列名）中的反引号并包裹 */
export function escapeIdentifier(name: string): string {
  return `\`${name.replace(/`/g, "``")}\``;
}

/** 按方言转义并包裹标识符 */
export function escapeIdentifierForDialect(
  name: string,
  dialect: DatabaseType = "mysql"
): string {
  return quoteIdentifier(name, dialect);
}

/** 将值格式化为 SQL 中的字面量 */
export function formatSqlValue(
  value: unknown,
  dialect: DatabaseType = "mysql"
): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") {
    if (dialect === "postgres" || dialect === "sqlite") {
      return value ? "true" : "false";
    }
    return value ? "1" : "0";
  }
  return `'${escapeSqlStringForDialect(String(value), dialect)}'`;
}

/** 按表列顺序保留勾选列，忽略不在表结构中的名字。 */
export function orderedSelectedColumns(
  allColumns: readonly string[],
  selectedColumns: ReadonlySet<string>
): string[] {
  return allColumns.filter((column) => selectedColumns.has(column));
}

/** 所选列中，任意行缺少该字段（属性缺失或值为 undefined）的列名，按 columns 顺序。null 视为已加载。 */
export function columnsMissingInsertValues(
  columns: readonly string[],
  rows: readonly Record<string, unknown>[]
): string[] {
  return columns.filter((column) =>
    rows.some((row) => !(column in row) || row[column] === undefined)
  );
}

/**
 * 生成 INSERT 语句
 * @param tableName 表名
 * @param allColumns 所有列名
 * @param rows 行数据 (object 格式)
 * @param excludeColumns 需要排除的列 (主键列)
 * @param dialect 数据库方言，决定标识符引用与字面量格式
 * @param exportOptions SQL 文件可指定 schema 并保留标识列值
 */
export function generateInsertStatements(
  tableName: string,
  allColumns: string[],
  rows: Record<string, unknown>[],
  excludeColumns: string[] = [],
  dialect: DatabaseType = "mysql",
  exportOptions?: { schema?: string; preserveIdentity?: boolean }
): string {
  const cols = allColumns.filter((c) => !excludeColumns.includes(c));
  if (cols.length === 0 || rows.length === 0) return "";

  const colsPart = cols
    .map((c) => escapeIdentifierForDialect(c, dialect))
    .join(", ");
  const tableIdentifier = escapeIdentifierForDialect(tableName, dialect);
  const tableRef = exportOptions?.schema
    ? `${escapeIdentifierForDialect(exportOptions.schema, dialect)}.${tableIdentifier}`
    : tableIdentifier;
  const override =
    exportOptions?.preserveIdentity && dialect === "postgres"
      ? " OVERRIDING SYSTEM VALUE"
      : "";

  const useUnicodeLiterals =
    exportOptions !== undefined && dialect === "sqlserver";
  const statements = rows.map((row) => {
    const values = cols.map((col) => {
      const literal = formatSqlValue(row[col], dialect);
      return useUnicodeLiterals && literal.startsWith("'")
        ? `N${literal}`
        : literal;
    });
    return `INSERT INTO ${tableRef} (${colsPart})${override} VALUES (${values.join(", ")});`;
  });

  if (exportOptions?.preserveIdentity && dialect === "sqlserver") {
    return [
      `SET IDENTITY_INSERT ${tableRef} ON;`,
      ...statements,
      `SET IDENTITY_INSERT ${tableRef} OFF;`,
    ].join("\n");
  }
  return statements.join("\n");
}

/** JSON.stringify 的 replacer：避免 BigInt 导致序列化抛错 */
function jsonSerializeReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  return value;
}

/**
 * 将多行数据按指定列导出为 JSON 数组字符串（每行一个对象，键顺序与 columnKeys 一致）
 */
export function rowsToJsonArrayString(
  rows: Record<string, unknown>[],
  columnKeys: string[]
): string {
  if (columnKeys.length === 0) return "[]";
  const arr = rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (const k of columnKeys) {
      obj[k] = row[k];
    }
    return obj;
  });
  return JSON.stringify(arr, jsonSerializeReplacer, 2);
}

/** 生成主键的稳定字符串 key，用于按行分组 */
function primaryKeysToRowKey(primaryKeys: Record<string, unknown>): string {
  return Object.entries(primaryKeys)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join("|");
}

/**
 * 根据待提交修改生成 UPDATE 语句（每行一条 SQL，多列合并到 SET 子句）
 * @param database 数据库名
 * @param table 表名
 * @param changes 待提交修改列表，每项包含 primaryKeys、colName、newValue
 * @param dialect 数据库方言，决定标识符引用与字面量格式
 */
export function generateUpdateStatements(
  database: string,
  table: string,
  changes: Array<{
    primaryKeys: Record<string, unknown>;
    colName: string;
    newValue: unknown;
  }>,
  dialect: DatabaseType = "mysql"
): string {
  const tableRef = `${escapeIdentifierForDialect(database, dialect)}.${escapeIdentifierForDialect(table, dialect)}`;
  const byRow = new Map<
    string,
    Array<{ colName: string; newValue: unknown }>
  >();
  for (const change of changes) {
    if (Object.keys(change.primaryKeys).length === 0) continue;
    const key = primaryKeysToRowKey(change.primaryKeys);
    const list = byRow.get(key) ?? [];
    list.push({ colName: change.colName, newValue: change.newValue });
    byRow.set(key, list);
  }
  const primaryKeysByKey = new Map<string, Record<string, unknown>>();
  for (const change of changes) {
    if (Object.keys(change.primaryKeys).length === 0) continue;
    const key = primaryKeysToRowKey(change.primaryKeys);
    if (!primaryKeysByKey.has(key))
      primaryKeysByKey.set(key, change.primaryKeys);
  }
  return Array.from(byRow.entries())
    .map(([rowKey, cols]) => {
      const primaryKeys = primaryKeysByKey.get(rowKey)!;
      const whereClause = Object.entries(primaryKeys)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(
          ([k, v]) =>
            `${escapeIdentifierForDialect(k, dialect)} = ${formatSqlValue(v, dialect)}`
        )
        .join(" AND ");
      const setClause = cols
        .map(
          (c) =>
            `${escapeIdentifierForDialect(c.colName, dialect)} = ${formatSqlValue(c.newValue, dialect)}`
        )
        .join(", ");
      return `UPDATE ${tableRef} SET ${setClause} WHERE ${whereClause};`;
    })
    .join("\n");
}
