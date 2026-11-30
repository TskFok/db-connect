pub use crate::db::batch_update::RowUpdate as SqliteRowUpdate;
use crate::db::batch_update::{build_batch_update_statements, BatchDialect, BatchUpdateStatement};
use crate::db::dialect::SQLITE_DIALECT;
use crate::db::metadata_batch::{group_tables, normalize_databases};
use crate::db::result_budget::ResultBudget;
use crate::db::sql_utils::{
    sqlite_count_query, sqlite_id, sqlite_paginated_select, sqlite_str, validate_column_type,
    validate_where_clause,
};
use crate::db::table_query::TableQueryCancellation;
use crate::models::types::{
    AddColumnRequest, ColumnInfo, ConnectionConfig, CreateIndexRequest, CreateTableRequest,
    CreateTriggerRequest, DatabaseTableList, ForeignKeyInfo, IndexColumnInfo, IndexInfo,
    QueryResult, SessionInfo, SqlCompletionColumn, SqlCompletionForeignKey, SqlCompletionMetadata,
    SqlCompletionTable, SqlExecuteResult, TableInfo, TriggerInfo,
};
use deadpool_sqlite::{Config as SqliteConfig, Object as SqliteObject, Pool, Runtime};
use rusqlite::types::Value as SqliteValue;
use rusqlite::{params_from_iter, OptionalExtension};
use serde_json::Value as JsonValue;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::time::Instant;

const JS_MAX_SAFE_INTEGER: i64 = 9007199254740991;
const JS_MIN_SAFE_INTEGER: i64 = -9007199254740991;
const SQLITE_NO_PRIMARY_KEY_EDIT_ERROR: &str = "SQLite 表没有主键，无法安全定位要修改的行";
const SQLITE_VIEW_TABLE_OPERATION_ERROR: &str = "SQLite 视图不支持该表操作";

#[derive(Clone)]
pub struct SqlitePoolHandle {
    pub pool: Pool,
}

pub fn sqlite_path_from_config(config: &ConnectionConfig) -> Result<String, String> {
    let path = config
        .sqlite_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "SQLite 连接需要选择数据库文件".to_string())?;
    Ok(path.to_string())
}

pub fn build_sqlite_pool(config: &ConnectionConfig) -> Result<SqlitePoolHandle, String> {
    let path = sqlite_path_from_config(config)?;
    if !Path::new(&path).exists() {
        return Err("SQLite 数据库文件不存在".to_string());
    }
    let cfg = SqliteConfig::new(path);
    let pool = cfg
        .create_pool(Runtime::Tokio1)
        .map_err(|e| format!("构造 SQLite 连接池失败: {}", e))?;
    Ok(SqlitePoolHandle { pool })
}

pub async fn test_pool(pool: &Pool) -> Result<(), String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(|conn| {
        conn.query_row("SELECT 1", [], |_row| Ok(()))
            .map_err(|e| format!("查询测试失败: {}", e))
    })
    .await
    .map_err(|e| format!("SQLite 连接任务失败: {}", e))?
}

pub async fn ping_pool(pool: &Pool) -> bool {
    tokio::time::timeout(std::time::Duration::from_secs(3), test_pool(pool))
        .await
        .is_ok_and(|r| r.is_ok())
}

pub async fn list_databases(pool: &Pool) -> Result<Vec<String>, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(|conn| {
        let mut stmt = conn
            .prepare("PRAGMA database_list")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("SQLite 查询任务失败: {}", e))?
}

pub async fn run_sql_on_pool(
    pool: &Pool,
    sql: &str,
    read_only: bool,
    start: Instant,
) -> Result<SqlExecuteResult, String> {
    if read_only && !SQLITE_DIALECT.sql_editor_allowed_on_read_only_connection(sql) {
        return Err("当前连接为只读模式，仅允许 SELECT/EXPLAIN/安全 PRAGMA 等读操作".to_string());
    }
    let sql = sql.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| run_sql_on_conn(conn, &sql, start))
        .await
        .map_err(|e| format!("SQLite SQL 执行任务失败: {}", e))?
}

fn run_sql_on_conn(
    conn: &mut rusqlite::Connection,
    sql: &str,
    start: Instant,
) -> Result<SqlExecuteResult, String> {
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("执行 SQL 失败: {}", e))?;
    let column_count = stmt.column_count();

    if column_count > 0 {
        let columns = stmt.column_names().map(str::to_string).collect::<Vec<_>>();
        let mut budget = ResultBudget::default();
        budget.add_columns(&columns)?;
        let mut query = stmt.query([]).map_err(|e| format!("执行查询失败: {}", e))?;
        let mut rows = Vec::new();

        while let Some(row) = query.next().map_err(|e| format!("执行查询失败: {}", e))? {
            let mut values = Vec::with_capacity(column_count);
            for idx in 0..column_count {
                let value: SqliteValue = row
                    .get(idx)
                    .map_err(|e| format!("读取查询结果失败: {}", e))?;
                values.push(sqlite_value_to_json(&value));
            }
            budget.add_row(&values)?;
            rows.push(values);
        }

        let elapsed = start.elapsed().as_millis() as u64;
        let row_count = rows.len();
        return Ok(SqlExecuteResult {
            result_type: "select".to_string(),
            columns: Some(columns),
            rows: Some(rows),
            affected_rows: None,
            message: format!("返回 {} 行 (耗时 {}ms)", row_count, elapsed),
            execution_time_ms: elapsed,
        });
    }

    let affected = stmt
        .execute([])
        .map_err(|e| format!("执行 SQL 失败: {}", e))? as u64;
    let elapsed = start.elapsed().as_millis() as u64;

    Ok(SqlExecuteResult {
        result_type: "modify".to_string(),
        columns: None,
        rows: None,
        affected_rows: Some(affected),
        message: format!("执行成功, 影响 {} 行 (耗时 {}ms)", affected, elapsed),
        execution_time_ms: elapsed,
    })
}

pub async fn explain_sql_on_pool(
    pool: &Pool,
    sql: &str,
    analyze: bool,
    start: Instant,
) -> Result<SqlExecuteResult, String> {
    if analyze {
        return Err("SQLite 暂不支持 EXPLAIN ANALYZE".to_string());
    }

    let trimmed = sql.trim();
    let explain_sql = if trimmed.to_uppercase().starts_with("EXPLAIN") {
        trimmed.to_string()
    } else {
        format!("EXPLAIN QUERY PLAN {}", trimmed)
    };
    run_sql_on_pool(pool, &explain_sql, false, start).await
}

pub async fn get_sql_completion_metadata(
    pool: &Pool,
    database: Option<String>,
) -> Result<SqlCompletionMetadata, String> {
    let databases = list_databases(pool).await?;
    let Some(schema) = database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return Ok(SqlCompletionMetadata {
            databases,
            tables: Vec::new(),
            columns: Vec::new(),
        });
    };

    let schema_id = sqlite_id(&schema);
    let sql = format!(
        "SELECT m.name AS table_name, \
                x.name AS column_name, \
                x.type AS column_type \
         FROM {}.sqlite_schema AS m \
         LEFT JOIN pragma_table_xinfo(m.name, ?1) AS x \
         WHERE m.type IN ('table', 'view') \
           AND m.name NOT LIKE 'sqlite_%' \
         ORDER BY m.name, x.cid",
        schema_id
    );

    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    let (tables, columns) = conn
        .interact(move |conn| {
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([schema.as_str()], |row| {
                    Ok((
                        row.get::<_, String>("table_name")?,
                        row.get::<_, Option<String>>("column_name")?,
                        row.get::<_, Option<String>>("column_type")?,
                    ))
                })
                .map_err(|e| e.to_string())?;

            let mut seen_tables = BTreeSet::new();
            let mut tables = Vec::new();
            let mut columns = Vec::new();

            for row in rows {
                let (table_name, column_name, column_type) = row.map_err(|e| e.to_string())?;
                if seen_tables.insert(table_name.clone()) {
                    tables.push(SqlCompletionTable {
                        name: table_name.clone(),
                    });
                }
                if let Some(name) = column_name {
                    columns.push(SqlCompletionColumn {
                        table: table_name,
                        name,
                        data_type: column_type,
                    });
                }
            }

            Ok::<(Vec<SqlCompletionTable>, Vec<SqlCompletionColumn>), String>((tables, columns))
        })
        .await
        .map_err(|e| format!("SQLite 查询任务失败: {}", e))??;

    Ok(SqlCompletionMetadata {
        databases,
        tables,
        columns,
    })
}

pub async fn get_session_info(
    pool: &Pool,
    database: Option<String>,
    _path: Option<String>,
    read_only: bool,
) -> Result<SessionInfo, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("读取 SQLite 会话信息失败: {}", e))?;
    let version = conn
        .interact(|conn| {
            conn.query_row("SELECT sqlite_version()", [], |row| row.get::<_, String>(0))
                .map_err(|e| format!("读取 SQLite 版本失败: {}", e))
        })
        .await
        .map_err(|e| format!("SQLite 会话信息任务失败: {}", e))??;

    let database = database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| Some("main".to_string()));

    Ok(SessionInfo {
        version,
        hostname: "local".to_string(),
        server_read_only: read_only,
        max_execution_time_ms: 0,
        time_zone: "local".to_string(),
        database,
        connection_id: 0,
        grant_write_capable: !read_only,
    })
}

pub async fn list_tables(pool: &Pool, database: &str) -> Result<Vec<TableInfo>, String> {
    let mut groups = list_tables_batch(pool, &[database.to_string()]).await?;
    Ok(groups.remove(0).tables)
}

pub async fn list_tables_batch(
    pool: &Pool,
    databases: &[String],
) -> Result<Vec<DatabaseTableList>, String> {
    let databases = normalize_databases(databases)?;
    if databases.is_empty() {
        return Ok(Vec::new());
    }
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| {
        // 仅在内存中拼接各分支；所有 attached 别名均在当前物理连接解析。
        let branches = databases
            .iter()
            .enumerate()
            .map(|(index, database)| {
                format!(
                    "SELECT {} AS request_order, name, type \
             FROM {}.sqlite_schema \
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'",
                    index,
                    sqlite_id(database)
                )
            })
            .collect::<Vec<_>>();
        let sql = format!(
            "{} ORDER BY request_order, name",
            branches.join(" UNION ALL ")
        );
        let mut statement = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], |row| {
                let index: u32 = row.get("request_order")?;
                let object_type: String = row.get("type")?;
                Ok((
                    databases[index as usize].clone(),
                    TableInfo {
                        name: row.get("name")?,
                        table_type: if object_type == "view" {
                            "VIEW"
                        } else {
                            "TABLE"
                        }
                        .to_string(),
                        engine: (object_type == "table").then(|| "SQLite".to_string()),
                        rows: None,
                        data_length: None,
                        index_length: None,
                        comment: String::new(),
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        let rows = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        group_tables(&databases, rows)
    })
    .await
    .map_err(|e| format!("SQLite 查询任务失败: {}", e))?
}

pub async fn get_table_structure(
    pool: &Pool,
    database: &str,
    table: &str,
) -> Result<Vec<ColumnInfo>, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    let database = database.to_string();
    let table = table.to_string();

    conn.interact(move |conn| {
        let mut stmt = conn
            .prepare(
                "SELECT name, \
                        type, \
                        \"notnull\", \
                        dflt_value, \
                        pk, \
                        hidden \
                 FROM pragma_table_xinfo(?1, ?2) \
                 ORDER BY cid",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([table.as_str(), database.as_str()], |row| {
                let notnull: i64 = row.get("notnull")?;
                let pk: i64 = row.get("pk")?;
                let hidden: i64 = row.get("hidden")?;
                Ok(ColumnInfo {
                    name: row.get("name")?,
                    column_type: row.get("type")?,
                    nullable: notnull == 0 && pk == 0,
                    key: if pk > 0 {
                        "PRI".to_string()
                    } else {
                        String::new()
                    },
                    default_value: row.get("dflt_value")?,
                    extra: if hidden != 0 {
                        "generated".to_string()
                    } else {
                        String::new()
                    },
                    comment: String::new(),
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("SQLite 查询任务失败: {}", e))?
}

fn sqlite_qualified_id(schema: &str, name: &str) -> String {
    format!("{}.{}", sqlite_id(schema), sqlite_id(name))
}

pub async fn list_indexes(
    pool: &Pool,
    database: &str,
    table: &str,
) -> Result<Vec<IndexInfo>, String> {
    let database = database.to_string();
    let table = table.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| list_indexes_on_conn(conn, &database, &table))
        .await
        .map_err(|e| format!("SQLite 索引查询任务失败: {}", e))?
}

fn list_indexes_on_conn(
    conn: &rusqlite::Connection,
    database: &str,
    table: &str,
) -> Result<Vec<IndexInfo>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT il.name AS index_name,
                    il.\"unique\" AS unique_flag,
                    il.origin,
                    il.partial,
                    ix.seqno,
                    ix.cid,
                    ix.name AS column_name,
                    ix.\"desc\" AS desc_flag,
                    ix.coll
             FROM pragma_index_list(?1, ?2) AS il
             LEFT JOIN pragma_index_xinfo(il.name, ?2) AS ix
             ORDER BY il.seq, ix.seqno",
        )
        .map_err(|e| format!("查询 SQLite 索引失败: {}", e))?;
    let mut rows = stmt
        .query([table, database])
        .map_err(|e| format!("查询 SQLite 索引失败: {}", e))?;
    let mut indexes: Vec<IndexInfo> = Vec::new();
    let mut positions: HashMap<String, usize> = HashMap::new();

    while let Some(row) = rows
        .next()
        .map_err(|e| format!("读取 SQLite 索引失败: {}", e))?
    {
        let name: String = row
            .get("index_name")
            .map_err(|e| format!("读取 SQLite 索引名称失败: {}", e))?;
        let unique_flag: i64 = row.get("unique_flag").unwrap_or(0);
        let origin: String = row.get("origin").unwrap_or_default();
        let partial: i64 = row.get("partial").unwrap_or(0);
        let pos = if let Some(pos) = positions.get(&name).copied() {
            pos
        } else {
            let pos = indexes.len();
            positions.insert(name.clone(), pos);
            indexes.push(IndexInfo {
                name: name.clone(),
                unique: unique_flag != 0,
                index_type: "BTREE".to_string(),
                columns: Vec::new(),
                is_primary: origin == "pk",
                comment: if partial != 0 {
                    "partial".to_string()
                } else {
                    String::new()
                },
            });
            pos
        };

        let cid: Option<i64> = row.get("cid").unwrap_or(None);
        let column_name: Option<String> = row.get("column_name").unwrap_or(None);
        if cid.unwrap_or(-1) < 0 {
            continue;
        }
        let Some(column_name) = column_name else {
            continue;
        };
        let seqno: Option<i64> = row.get("seqno").unwrap_or(None);
        let desc_flag: Option<i64> = row.get("desc_flag").unwrap_or(None);
        indexes[pos].columns.push(IndexColumnInfo {
            column_name,
            seq_in_index: seqno.unwrap_or(0).saturating_add(1) as u32,
            collation: Some(if desc_flag.unwrap_or(0) != 0 {
                "D".to_string()
            } else {
                "A".to_string()
            }),
            sub_part: None,
        });
    }

    for index in &mut indexes {
        index.columns.sort_by_key(|column| column.seq_in_index);
    }
    Ok(indexes)
}

fn validate_sqlite_object_name(kind: &str, value: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("{}不能为空", kind));
    }
    Ok(())
}

pub fn build_sqlite_create_index_sql(
    database: &str,
    table: &str,
    request: &CreateIndexRequest,
) -> Result<String, String> {
    validate_sqlite_object_name("数据库名", database)?;
    validate_sqlite_object_name("表名", table)?;
    validate_sqlite_object_name("索引名称", &request.index_name)?;
    if request.columns.is_empty() {
        return Err("至少需要选择一列".to_string());
    }

    let index_kind = match request.index_type.to_uppercase().as_str() {
        "UNIQUE" => "CREATE UNIQUE INDEX",
        "FULLTEXT" | "SPATIAL" => {
            return Err("SQLite 暂不支持通过当前入口创建 FULLTEXT 或 SPATIAL 索引".to_string());
        }
        _ => "CREATE INDEX",
    };
    let columns = request
        .columns
        .iter()
        .map(|column| {
            validate_sqlite_object_name("列名", &column.column_name)?;
            let order = match column.order.as_deref().map(str::to_uppercase) {
                Some(order) if order == "DESC" => "DESC",
                _ => "ASC",
            };
            Ok(format!("{} {}", sqlite_id(&column.column_name), order))
        })
        .collect::<Result<Vec<_>, String>>()?;

    Ok(format!(
        "{} {} ON {} ({})",
        index_kind,
        sqlite_qualified_id(database, &request.index_name),
        sqlite_id(table),
        columns.join(", ")
    ))
}

pub async fn create_index(
    pool: &Pool,
    database: &str,
    table: &str,
    request: &CreateIndexRequest,
) -> Result<(), String> {
    let sql = build_sqlite_create_index_sql(database, table, request)?;
    execute_table_ddl(pool, "创建索引", database, table, sql).await
}

pub async fn delete_index(pool: &Pool, database: &str, index_name: &str) -> Result<(), String> {
    let sql = build_drop_index_sql(database, index_name)?;
    execute_ddl(pool, "删除索引", sql).await
}

pub fn build_drop_index_sql(database: &str, index_name: &str) -> Result<String, String> {
    validate_sqlite_object_name("数据库名", database)?;
    validate_sqlite_object_name("索引名称", index_name)?;
    Ok(format!(
        "DROP INDEX {}",
        sqlite_qualified_id(database, index_name)
    ))
}

#[derive(Debug, Clone)]
struct SqliteForeignKeyAgg {
    id: i64,
    table_name: String,
    referenced_table_name: String,
    columns: Vec<(i64, String, String)>,
    update_rule: String,
    delete_rule: String,
}

struct SqliteCompletionForeignKeyAgg {
    referenced_table: String,
    columns: Vec<(i64, String, String)>,
    complete: bool,
}

fn escape_sqlite_completion_fk_id_part(value: &str) -> String {
    value.replace('%', "%25").replace('.', "%2E")
}

/// 一次表值 pragma 查询读取所选 attached database 的全部显式列外键。
/// `REFERENCES parent` 未声明目标列时，pragma 的 `to` 为 NULL，本期跳过整条约束。
pub async fn list_sql_completion_foreign_keys(
    pool: &Pool,
    namespace: &str,
) -> Result<Vec<SqlCompletionForeignKey>, String> {
    let namespace = namespace.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| list_sql_completion_foreign_keys_on_conn(conn, &namespace))
        .await
        .map_err(|e| format!("SQLite 外键查询任务失败: {}", e))?
}

fn list_sql_completion_foreign_keys_on_conn(
    conn: &rusqlite::Connection,
    namespace: &str,
) -> Result<Vec<SqlCompletionForeignKey>, String> {
    validate_sqlite_object_name("数据库名", namespace)?;
    let sql = format!(
        "SELECT m.name AS table_name, fk.id, fk.seq, \
                fk.\"table\" AS referenced_table, fk.\"from\" AS child_column, \
                fk.\"to\" AS parent_column \
         FROM {}.sqlite_schema AS m \
         JOIN pragma_foreign_key_list(m.name, ?1) AS fk \
         WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' \
         ORDER BY m.name, fk.id, fk.seq",
        sqlite_id(namespace)
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("查询 SQLite 外键失败: {}", e))?;
    let mut rows = stmt
        .query([namespace])
        .map_err(|e| format!("查询 SQLite 外键失败: {}", e))?;
    let mut map: BTreeMap<(String, String, i64), SqliteCompletionForeignKeyAgg> = BTreeMap::new();
    while let Some(row) = rows
        .next()
        .map_err(|e| format!("读取 SQLite 外键失败: {}", e))?
    {
        let table_name: String = row.get("table_name").map_err(|e| e.to_string())?;
        let id: i64 = row.get("id").map_err(|e| e.to_string())?;
        let seq: i64 = row.get("seq").map_err(|e| e.to_string())?;
        let referenced_table: String = row.get("referenced_table").map_err(|e| e.to_string())?;
        let child_column: Option<String> = row.get("child_column").map_err(|e| e.to_string())?;
        let parent_column: Option<String> = row.get("parent_column").map_err(|e| e.to_string())?;
        let complete = child_column.as_deref().is_some_and(|s| !s.is_empty())
            && parent_column.as_deref().is_some_and(|s| !s.is_empty());
        let entry = map
            .entry((namespace.to_string(), table_name, id))
            .or_insert_with(|| SqliteCompletionForeignKeyAgg {
                referenced_table,
                columns: Vec::new(),
                complete: true,
            });
        entry.complete &= complete;
        if let (Some(child), Some(parent)) = (child_column, parent_column) {
            entry.columns.push((seq, child, parent));
        }
    }
    Ok(map
        .into_iter()
        .filter_map(|((database, table_name, id), mut agg)| {
            if !agg.complete || agg.columns.is_empty() || agg.referenced_table.is_empty() {
                return None;
            }
            agg.columns.sort_by_key(|(seq, _, _)| *seq);
            Some(SqlCompletionForeignKey {
                id: format!(
                    "{}.{}.fk_{}",
                    escape_sqlite_completion_fk_id_part(&database),
                    escape_sqlite_completion_fk_id_part(&table_name),
                    id
                ),
                constraint_name: format!("fk_{}_{}", table_name, id),
                table_namespace: database.clone(),
                table_name,
                columns: agg
                    .columns
                    .iter()
                    .map(|(_, child, _)| child.clone())
                    .collect(),
                referenced_namespace: database,
                referenced_table: agg.referenced_table,
                referenced_columns: agg
                    .columns
                    .into_iter()
                    .map(|(_, _, parent)| parent)
                    .collect(),
            })
        })
        .collect())
}

pub async fn list_foreign_keys(
    pool: &Pool,
    database: &str,
    table: &str,
) -> Result<Vec<ForeignKeyInfo>, String> {
    let database = database.to_string();
    let table = table.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| list_foreign_keys_on_conn(conn, &database, &table))
        .await
        .map_err(|e| format!("SQLite 外键查询任务失败: {}", e))?
}

fn list_foreign_keys_on_conn(
    conn: &rusqlite::Connection,
    database: &str,
    table: &str,
) -> Result<Vec<ForeignKeyInfo>, String> {
    validate_sqlite_object_name("数据库名", database)?;
    validate_sqlite_object_name("表名", table)?;
    let sql = format!(
        "SELECT m.name AS table_name,
                fk.id,
                fk.seq,
                fk.\"table\" AS referenced_table,
                fk.\"from\" AS column_name,
                fk.\"to\" AS referenced_column,
                fk.on_update,
                fk.on_delete
         FROM {}.sqlite_schema AS m
         JOIN pragma_foreign_key_list(m.name, ?1) AS fk
         WHERE m.type = 'table'
         ORDER BY m.name, fk.id, fk.seq",
        sqlite_id(database)
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("查询 SQLite 外键失败: {}", e))?;
    let mut rows = stmt
        .query([database])
        .map_err(|e| format!("查询 SQLite 外键失败: {}", e))?;
    let mut map: BTreeMap<(String, i64), SqliteForeignKeyAgg> = BTreeMap::new();

    while let Some(row) = rows
        .next()
        .map_err(|e| format!("读取 SQLite 外键失败: {}", e))?
    {
        let table_name: String = row.get("table_name").unwrap_or_default();
        let id: i64 = row.get("id").unwrap_or(0);
        let seq: i64 = row.get("seq").unwrap_or(0);
        let referenced_table_name: String = row.get("referenced_table").unwrap_or_default();
        let column_name: String = row.get("column_name").unwrap_or_default();
        let referenced_column: String = row.get("referenced_column").unwrap_or_default();
        let update_rule: String = row.get("on_update").unwrap_or_default();
        let delete_rule: String = row.get("on_delete").unwrap_or_default();
        map.entry((table_name.clone(), id))
            .and_modify(|agg| {
                agg.columns
                    .push((seq, column_name.clone(), referenced_column.clone()));
            })
            .or_insert_with(|| SqliteForeignKeyAgg {
                id,
                table_name,
                referenced_table_name,
                columns: vec![(seq, column_name, referenced_column)],
                update_rule,
                delete_rule,
            });
    }

    let mut result = Vec::new();
    for mut agg in map.into_values() {
        let direction = if agg.table_name == table {
            "outgoing"
        } else if agg.referenced_table_name == table {
            "incoming"
        } else {
            continue;
        };
        agg.columns.sort_by_key(|(seq, _, _)| *seq);
        result.push(ForeignKeyInfo {
            constraint_name: format!("fk_{}_{}", agg.table_name, agg.id),
            direction: direction.to_string(),
            table_schema: database.to_string(),
            table_name: agg.table_name,
            column_names: agg
                .columns
                .iter()
                .map(|(_, column, _)| column.clone())
                .collect(),
            referenced_table_schema: database.to_string(),
            referenced_table_name: agg.referenced_table_name,
            referenced_column_names: agg
                .columns
                .iter()
                .map(|(_, _, column)| column.clone())
                .collect(),
            update_rule: agg.update_rule,
            delete_rule: agg.delete_rule,
        });
    }

    result.sort_by(|a, b| {
        a.direction
            .cmp(&b.direction)
            .then_with(|| a.constraint_name.cmp(&b.constraint_name))
    });
    Ok(result)
}

pub fn parse_sqlite_trigger_timing_event(sql: &str) -> (String, String) {
    let tokens = sql
        .split(|c: char| c.is_whitespace() || c == '(' || c == ')')
        .map(|token| token.trim_matches(|c| c == '"' || c == '`' || c == '[' || c == ']'))
        .filter(|token| !token.is_empty())
        .map(str::to_uppercase)
        .collect::<Vec<_>>();
    for pair in tokens.windows(2) {
        let timing = pair[0].as_str();
        let event = pair[1].as_str();
        if (timing == "BEFORE" || timing == "AFTER")
            && (event == "INSERT" || event == "UPDATE" || event == "DELETE")
        {
            return (timing.to_string(), event.to_string());
        }
    }
    (String::new(), String::new())
}

pub async fn list_triggers(
    pool: &Pool,
    database: &str,
    table: Option<&str>,
) -> Result<Vec<TriggerInfo>, String> {
    let database = database.to_string();
    let table = table.map(str::to_string);
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| list_triggers_on_conn(conn, &database, table.as_deref()))
        .await
        .map_err(|e| format!("SQLite 触发器查询任务失败: {}", e))?
}

fn list_triggers_on_conn(
    conn: &rusqlite::Connection,
    database: &str,
    table: Option<&str>,
) -> Result<Vec<TriggerInfo>, String> {
    validate_sqlite_object_name("数据库名", database)?;
    let sql = format!(
        "SELECT name, tbl_name, sql
         FROM {}.sqlite_schema
         WHERE type = 'trigger'
         ORDER BY name",
        sqlite_id(database)
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("查询 SQLite 触发器失败: {}", e))?;
    let rows = stmt
        .query_map([], |row| {
            let name: String = row.get("name")?;
            let table_name: String = row.get("tbl_name")?;
            let definition: String = row.get::<_, Option<String>>("sql")?.unwrap_or_default();
            let (timing, event) = parse_sqlite_trigger_timing_event(&definition);
            Ok(TriggerInfo {
                name,
                event,
                timing,
                table_name,
                statement: definition,
                created: None,
                sql_mode: String::new(),
                definer: String::new(),
            })
        })
        .map_err(|e| format!("查询 SQLite 触发器失败: {}", e))?;

    let mut triggers = Vec::new();
    for row in rows {
        let trigger = row.map_err(|e| format!("读取 SQLite 触发器失败: {}", e))?;
        if table.is_none_or(|table| trigger.table_name == table) {
            triggers.push(trigger);
        }
    }
    Ok(triggers)
}

pub async fn get_trigger_definition(
    pool: &Pool,
    database: &str,
    trigger_name: &str,
    table: Option<&str>,
) -> Result<String, String> {
    validate_sqlite_object_name("触发器名称", trigger_name)?;
    let database = database.to_string();
    let trigger_name = trigger_name.to_string();
    let table = table.map(str::to_string);
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| {
        let sql = format!(
            "SELECT sql
             FROM {}.sqlite_schema
             WHERE type = 'trigger'
               AND name = ?1
               AND (?2 IS NULL OR tbl_name = ?2)",
            sqlite_id(&database)
        );
        conn.query_row(&sql, (&trigger_name, table.as_deref()), |row| {
            row.get::<_, Option<String>>(0)
        })
        .optional()
        .map_err(|e| format!("查询 SQLite 触发器定义失败: {}", e))?
        .flatten()
        .ok_or_else(|| format!("触发器 '{}' 不存在", trigger_name))
    })
    .await
    .map_err(|e| format!("SQLite 触发器定义任务失败: {}", e))?
}

fn validate_sqlite_trigger_request(request: &CreateTriggerRequest) -> Result<(), String> {
    validate_sqlite_object_name("触发器名称", &request.name)?;
    if request.body.trim().is_empty() {
        return Err("触发器语句体不能为空".to_string());
    }
    let timing = request.timing.to_uppercase();
    if timing != "BEFORE" && timing != "AFTER" {
        return Err("触发器时机必须为 BEFORE 或 AFTER".to_string());
    }
    let event = request.event.to_uppercase();
    if event != "INSERT" && event != "UPDATE" && event != "DELETE" {
        return Err("触发器事件必须为 INSERT、UPDATE 或 DELETE".to_string());
    }
    Ok(())
}

pub fn build_sqlite_create_trigger_sql(
    database: &str,
    table: &str,
    request: &CreateTriggerRequest,
) -> Result<String, String> {
    validate_sqlite_object_name("数据库名", database)?;
    validate_sqlite_object_name("表名", table)?;
    validate_sqlite_trigger_request(request)?;
    Ok(format!(
        "CREATE TRIGGER {}\n{} {} ON {}\n{}",
        sqlite_id(&request.name),
        request.timing.to_uppercase(),
        request.event.to_uppercase(),
        sqlite_qualified_id(database, table),
        request.body.trim()
    ))
}

pub async fn create_trigger(
    pool: &Pool,
    database: &str,
    table: &str,
    request: &CreateTriggerRequest,
) -> Result<(), String> {
    let sql = build_sqlite_create_trigger_sql(database, table, request)?;
    execute_table_ddl(pool, "创建触发器", database, table, sql).await
}

pub async fn drop_trigger(pool: &Pool, database: &str, trigger_name: &str) -> Result<(), String> {
    let sql = build_drop_trigger_sql(database, trigger_name)?;
    execute_ddl(pool, "删除触发器", sql).await
}

pub fn build_drop_trigger_sql(database: &str, trigger_name: &str) -> Result<String, String> {
    validate_sqlite_object_name("数据库名", database)?;
    validate_sqlite_object_name("触发器名称", trigger_name)?;
    Ok(format!(
        "DROP TRIGGER {}",
        sqlite_qualified_id(database, trigger_name)
    ))
}

pub async fn run_one_statement(conn: &SqliteObject, stmt: &str) -> Result<(), String> {
    let stmt = stmt.trim().to_string();
    if stmt.is_empty() {
        return Ok(());
    }
    conn.interact(move |conn| run_one_statement_on_conn(conn, &stmt))
        .await
        .map_err(|e| format!("SQLite 导入任务失败: {}", e))?
}

pub fn run_one_statement_on_conn(
    conn: &mut rusqlite::Connection,
    stmt: &str,
) -> Result<(), String> {
    let stmt = stmt.trim();
    if stmt.is_empty() {
        return Ok(());
    }
    conn.execute_batch(stmt)
        .map_err(|e| format!("导入 SQL 失败: {}", e))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqliteExportObject {
    pub object_type: String,
    pub name: String,
    pub table_name: String,
    pub sql: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqliteExportTable {
    pub name: String,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqliteExportMetadata {
    pub schema: String,
    pub objects: Vec<SqliteExportObject>,
    pub tables: Vec<SqliteExportTable>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqliteExportInsertBatch {
    pub table: String,
    pub columns: Vec<String>,
    pub rows: Vec<String>,
}

pub async fn load_export_metadata(
    pool: &Pool,
    schema: &str,
    table: Option<&str>,
) -> Result<SqliteExportMetadata, String> {
    let schema = schema.to_string();
    let table = table.map(str::to_owned);
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| load_export_metadata_on_conn(conn, &schema, table.as_deref()))
        .await
        .map_err(|e| format!("SQLite 导出元数据任务失败: {}", e))?
}

fn load_export_metadata_on_conn(
    conn: &rusqlite::Connection,
    schema: &str,
    table: Option<&str>,
) -> Result<SqliteExportMetadata, String> {
    validate_sqlite_object_name("数据库名", schema)?;
    let object_sql = format!(
        "SELECT type, name, tbl_name, sql
         FROM {}.sqlite_schema
         WHERE type IN ('table', 'view', 'index', 'trigger')
           AND name NOT GLOB 'sqlite_*'
           AND (?1 IS NULL OR (tbl_name = ?1 AND type IN ('table', 'index')))
         ORDER BY CASE type
           WHEN 'table' THEN 1
           WHEN 'view' THEN 2
           WHEN 'index' THEN 3
           WHEN 'trigger' THEN 4
           ELSE 5
         END, name",
        sqlite_id(schema)
    );
    let mut stmt = conn
        .prepare(&object_sql)
        .map_err(|e| format!("查询 SQLite 导出对象失败: {}", e))?;
    let rows = stmt
        .query_map([table], |row| {
            Ok(SqliteExportObject {
                object_type: row.get("type")?,
                name: row.get("name")?,
                table_name: row.get("tbl_name")?,
                sql: row.get::<_, Option<String>>("sql")?.unwrap_or_default(),
            })
        })
        .map_err(|e| format!("查询 SQLite 导出对象失败: {}", e))?;
    let mut objects = Vec::new();
    for row in rows {
        let object = row.map_err(|e| format!("读取 SQLite 导出对象失败: {}", e))?;
        if !object.sql.trim().is_empty() {
            objects.push(object);
        }
    }

    let column_sql = format!(
        "SELECT m.name AS table_name,
                x.name AS column_name
         FROM {}.sqlite_schema AS m
         JOIN pragma_table_xinfo(m.name, ?1) AS x
         WHERE m.type = 'table'
           AND m.name NOT GLOB 'sqlite_*'
           AND (?2 IS NULL OR m.name = ?2)
           AND x.hidden = 0
         ORDER BY m.name, x.cid",
        sqlite_id(schema)
    );
    let mut column_stmt = conn
        .prepare(&column_sql)
        .map_err(|e| format!("查询 SQLite 导出列失败: {}", e))?;
    let column_rows = column_stmt
        .query_map(rusqlite::params![schema, table], |row| {
            Ok((
                row.get::<_, String>("table_name")?,
                row.get::<_, String>("column_name")?,
            ))
        })
        .map_err(|e| format!("查询 SQLite 导出列失败: {}", e))?;
    let mut columns_by_table: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for row in column_rows {
        let (table_name, column_name) =
            row.map_err(|e| format!("读取 SQLite 导出列失败: {}", e))?;
        columns_by_table
            .entry(table_name)
            .or_default()
            .push(column_name);
    }

    let tables = objects
        .iter()
        .filter(|object| object.object_type == "table")
        .map(|object| SqliteExportTable {
            name: object.name.clone(),
            columns: columns_by_table.remove(&object.name).unwrap_or_default(),
        })
        .collect();

    Ok(SqliteExportMetadata {
        schema: schema.to_string(),
        objects,
        tables,
    })
}

fn build_sqlite_export_data_query(
    schema: &str,
    tables: &[SqliteExportTable],
    max_rows: u64,
) -> Option<String> {
    let parts = tables
        .iter()
        .enumerate()
        .filter(|(_, table)| !table.columns.is_empty())
        .map(|(idx, table)| {
            let values_sql = table
                .columns
                .iter()
                .map(|column| format!("quote({})", sqlite_id(column)))
                .collect::<Vec<_>>()
                .join(" || ', ' || ");
            format!(
                "SELECT * FROM (SELECT {} AS table_order, {} AS table_name, {} AS values_sql FROM {} LIMIT {})",
                idx,
                sqlite_str(&table.name),
                values_sql,
                sqlite_qualified_id(schema, &table.name),
                max_rows
            )
        })
        .collect::<Vec<_>>();
    if parts.is_empty() {
        return None;
    }
    Some(format!(
        "SELECT table_name, values_sql FROM ({}) AS exported_rows ORDER BY table_order",
        parts.join(" UNION ALL ")
    ))
}

pub async fn load_export_insert_batches(
    pool: &Pool,
    schema: &str,
    tables: &[SqliteExportTable],
    max_rows: u64,
) -> Result<(Vec<SqliteExportInsertBatch>, u64), String> {
    let schema = schema.to_string();
    let tables = tables.to_vec();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| {
        let Some(sql) = build_sqlite_export_data_query(&schema, &tables, max_rows) else {
            return Ok((Vec::new(), 0));
        };
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("导出 SQLite 表数据失败: {}", e))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>("table_name")?,
                    row.get::<_, String>("values_sql")?,
                ))
            })
            .map_err(|e| format!("导出 SQLite 表数据失败: {}", e))?;
        let mut rows_by_table: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut total = 0u64;
        for row in rows {
            let (table_name, values_sql) =
                row.map_err(|e| format!("读取 SQLite 表数据失败: {}", e))?;
            total += 1;
            rows_by_table
                .entry(table_name)
                .or_default()
                .push(values_sql);
        }
        let batches = tables
            .into_iter()
            .filter_map(|table| {
                rows_by_table
                    .remove(&table.name)
                    .filter(|rows| !rows.is_empty())
                    .map(|rows| SqliteExportInsertBatch {
                        table: table.name,
                        columns: table.columns,
                        rows,
                    })
            })
            .collect();
        Ok((batches, total))
    })
    .await
    .map_err(|e| format!("SQLite 导出数据任务失败: {}", e))?
}

fn ensure_sqlite_semicolon(sql: &str) -> String {
    let trimmed = sql.trim();
    if trimmed.ends_with(';') {
        trimmed.to_string()
    } else {
        format!("{};", trimmed)
    }
}

fn append_sqlite_ddl(out: &mut String, ddl: &str) {
    if ddl.trim().is_empty() {
        return;
    }
    out.push_str(&ensure_sqlite_semicolon(ddl));
    out.push('\n');
}

pub fn build_export_script(
    metadata: &SqliteExportMetadata,
    inserts: &[SqliteExportInsertBatch],
) -> Result<String, String> {
    validate_sqlite_object_name("数据库名", &metadata.schema)?;
    let mut inserts_by_table = inserts
        .iter()
        .map(|batch| (batch.table.as_str(), batch))
        .collect::<BTreeMap<_, _>>();
    let mut out = String::new();
    out.push_str("-- DB Connect SQLite export\n");
    out.push_str("PRAGMA foreign_keys=OFF;\n");
    out.push_str("BEGIN TRANSACTION;\n");

    for object in metadata
        .objects
        .iter()
        .filter(|object| object.object_type == "table")
    {
        append_sqlite_ddl(&mut out, &object.sql);
        if let Some(batch) = inserts_by_table.remove(object.name.as_str()) {
            let columns_sql = batch
                .columns
                .iter()
                .map(|column| sqlite_id(column))
                .collect::<Vec<_>>()
                .join(", ");
            for row in &batch.rows {
                out.push_str(&format!(
                    "INSERT INTO {} ({}) VALUES ({});\n",
                    sqlite_id(&batch.table),
                    columns_sql,
                    row
                ));
            }
        }
    }

    for object_type in ["view", "index", "trigger"] {
        for object in metadata
            .objects
            .iter()
            .filter(|object| object.object_type == object_type)
        {
            append_sqlite_ddl(&mut out, &object.sql);
        }
    }

    out.push_str("COMMIT;\n");
    out.push_str("PRAGMA foreign_keys=ON;\n");
    Ok(out)
}

pub fn sqlite_value_to_json(value: &SqliteValue) -> JsonValue {
    match value {
        SqliteValue::Null => JsonValue::Null,
        SqliteValue::Integer(i) => {
            if (JS_MIN_SAFE_INTEGER..=JS_MAX_SAFE_INTEGER).contains(i) {
                serde_json::json!(*i)
            } else {
                JsonValue::String(i.to_string())
            }
        }
        SqliteValue::Real(n) => serde_json::json!(*n),
        SqliteValue::Text(s) => JsonValue::String(s.clone()),
        SqliteValue::Blob(bytes) => JsonValue::String(format!("[binary {} bytes]", bytes.len())),
    }
}

pub fn build_order_by_sql(fields: &[(&str, &str)]) -> String {
    if fields.is_empty() {
        return String::new();
    }
    let mut parts = Vec::new();
    for (column, order) in fields {
        let col = column.trim();
        if col.is_empty() {
            continue;
        }
        let safe_order = if order.to_uppercase() == "DESC" {
            "DESC"
        } else {
            "ASC"
        };
        parts.push(format!("{} {}", sqlite_id(col), safe_order));
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!(" ORDER BY {}", parts.join(", "))
    }
}

async fn interact_table_query<T, F>(
    pool: &Pool,
    cancellation: &TableQueryCancellation,
    query: F,
) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&mut rusqlite::Connection) -> Result<T, String> + Send + 'static,
{
    let conn = cancellation
        .run(async {
            pool.get()
                .await
                .map_err(|e| format!("获取 SQLite 连接失败: {}", e))
        })
        .await?;
    let interrupt = cancellation
        .run(async {
            conn.interact(|conn| conn.get_interrupt_handle())
                .await
                .map_err(|e| format!("SQLite 查询任务失败: {}", e))
        })
        .await?;

    let worker_cancellation = cancellation.clone();
    let worker = conn.interact(move |conn| {
        worker_cancellation.check()?;
        let progress_cancellation = worker_cancellation.clone();
        // interrupt 对尚未开始的语句无效；progress handler 覆盖 COUNT 与数据查询的间隙。
        conn.progress_handler(1000, Some(move || progress_cancellation.is_cancelled()))
            .map_err(|e| format!("设置 SQLite 查询中断失败: {}", e))?;
        let result = query(conn);
        let cleared = conn
            .progress_handler(0, None::<fn() -> bool>)
            .map_err(|e| format!("清理 SQLite 查询中断失败: {}", e));
        worker_cancellation.check()?;
        cleared?;
        result
    });
    tokio::pin!(worker);
    let mut finished = false;
    let result = cancellation
        .run(async {
            let result = (&mut worker).await;
            finished = true;
            result.map_err(|e| format!("SQLite 查询任务失败: {}", e))?
        })
        .await;
    if !finished {
        interrupt.interrupt();
        // 丢弃 interact future 不会停止后台线程；等它退出后才可归还连接。
        let _ = worker.await;
    }
    cancellation.check()?;
    result
}

pub async fn query_table_count(
    pool: &Pool,
    database: &str,
    table: &str,
    where_clause: Option<String>,
    cancellation: &TableQueryCancellation,
) -> Result<u64, String> {
    let where_sql = build_where_sql(&where_clause)?;
    let count_sql = sqlite_count_query(database, table, &where_sql);
    interact_table_query(pool, cancellation, move |conn| {
        let count = conn
            .query_row(&count_sql, [], |row| row.get::<_, i64>(0))
            .map_err(|e| e.to_string())?;
        Ok(i64_to_u64(count))
    })
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn query_table_data(
    pool: &Pool,
    database: &str,
    table: &str,
    page: u32,
    page_size: u32,
    order_sql: String,
    where_clause: Option<String>,
    select_columns: Option<Vec<String>>,
    skip_count: Option<bool>,
    cancellation: &TableQueryCancellation,
) -> Result<QueryResult, String> {
    let start = Instant::now();
    let where_sql = build_where_sql(&where_clause)?;
    let select_part = build_select_part(&select_columns);
    let offset = (page.saturating_sub(1) as u64) * page_size as u64;
    let count_sql = sqlite_count_query(database, table, &where_sql);
    let data_sql = sqlite_paginated_select(
        &select_part,
        database,
        table,
        &where_sql,
        &order_sql,
        page_size as u64,
        offset,
    );

    let (columns, rows, total) = interact_table_query(pool, cancellation, move |conn| {
        let total = if skip_count == Some(true) {
            0
        } else {
            let count = conn
                .query_row(&count_sql, [], |row| row.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            i64_to_u64(count)
        };

        let (columns, rows) = select_json_rows(conn, &data_sql, &[])?;
        Ok::<(Vec<String>, Vec<Vec<JsonValue>>, u64), String>((columns, rows, total))
    })
    .await?;

    Ok(QueryResult {
        columns,
        rows,
        total,
        execution_time_ms: start.elapsed().as_millis() as u64,
    })
}

pub async fn get_primary_keys(
    pool: &Pool,
    database: &str,
    table: &str,
) -> Result<Vec<String>, String> {
    let database = database.to_string();
    let table = table.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| get_primary_keys_on_conn(conn, &database, &table))
        .await
        .map_err(|e| format!("SQLite 查询任务失败: {}", e))?
}

fn get_primary_keys_on_conn(
    conn: &rusqlite::Connection,
    database: &str,
    table: &str,
) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare("SELECT name FROM pragma_table_xinfo(?1, ?2) WHERE pk > 0 ORDER BY pk")
        .map_err(|e| format!("查询主键信息失败: {}", e))?;
    let rows = stmt
        .query_map([table, database], |row| row.get::<_, String>(0))
        .map_err(|e| format!("查询主键信息失败: {}", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("读取主键信息失败: {}", e))?);
    }
    Ok(out)
}

pub fn json_to_sqlite_value(value: &JsonValue) -> SqliteValue {
    match value {
        JsonValue::Null => SqliteValue::Null,
        JsonValue::Bool(b) => SqliteValue::Integer(if *b { 1 } else { 0 }),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqliteValue::Integer(i)
            } else if let Some(u) = n.as_u64() {
                if let Ok(i) = i64::try_from(u) {
                    SqliteValue::Integer(i)
                } else {
                    SqliteValue::Real(n.as_f64().unwrap_or(0.0))
                }
            } else {
                SqliteValue::Real(n.as_f64().unwrap_or(0.0))
            }
        }
        JsonValue::String(s) => SqliteValue::Text(s.clone()),
        other => SqliteValue::Text(other.to_string()),
    }
}

fn map_entries(values: &HashMap<String, JsonValue>) -> Vec<(String, SqliteValue)> {
    let mut entries = values
        .iter()
        .map(|(k, v)| (k.clone(), json_to_sqlite_value(v)))
        .collect::<Vec<_>>();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    entries
}

fn ensure_primary_key_table(primary_key_columns: &[String]) -> Result<(), String> {
    if primary_key_columns.is_empty() {
        Err(SQLITE_NO_PRIMARY_KEY_EDIT_ERROR.to_string())
    } else {
        Ok(())
    }
}

fn ordered_primary_key_entries(
    primary_key_columns: &[String],
    values: &HashMap<String, JsonValue>,
    missing_message: &str,
) -> Result<Vec<(String, SqliteValue)>, String> {
    ensure_primary_key_table(primary_key_columns)?;
    primary_key_columns
        .iter()
        .map(|column| {
            values
                .get(column)
                .map(|value| (column.clone(), json_to_sqlite_value(value)))
                .ok_or_else(|| missing_message.to_string())
        })
        .collect()
}

pub fn build_insert_statement(
    database: &str,
    table: &str,
    entries: &[(String, SqliteValue)],
) -> (String, Vec<SqliteValue>) {
    let columns = entries
        .iter()
        .map(|(column, _)| sqlite_id(column))
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = (1..=entries.len())
        .map(|idx| format!("?{}", idx))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "INSERT INTO {}.{} ({}) VALUES ({})",
        sqlite_id(database),
        sqlite_id(table),
        columns,
        placeholders
    );
    let params = entries.iter().map(|(_, value)| value.clone()).collect();
    (sql, params)
}

pub fn build_update_statement(
    database: &str,
    table: &str,
    primary_keys: &[(String, SqliteValue)],
    updates: &[(String, SqliteValue)],
) -> (String, Vec<SqliteValue>) {
    let mut idx = 1usize;
    let mut params = Vec::with_capacity(primary_keys.len() + updates.len());

    let set_parts = updates
        .iter()
        .map(|(column, value)| {
            let part = format!("{} = ?{}", sqlite_id(column), idx);
            idx += 1;
            params.push(value.clone());
            part
        })
        .collect::<Vec<_>>();
    let where_parts = primary_keys
        .iter()
        .map(|(column, value)| {
            let part = format!("{} = ?{}", sqlite_id(column), idx);
            idx += 1;
            params.push(value.clone());
            part
        })
        .collect::<Vec<_>>();

    let sql = format!(
        "UPDATE {}.{} SET {} WHERE {}",
        sqlite_id(database),
        sqlite_id(table),
        set_parts.join(", "),
        where_parts.join(" AND ")
    );
    (sql, params)
}

fn build_delete_statement(
    database: &str,
    table: &str,
    primary_keys: &[(String, SqliteValue)],
) -> (String, Vec<SqliteValue>) {
    let where_parts = primary_keys
        .iter()
        .enumerate()
        .map(|(idx, (column, _))| format!("{} = ?{}", sqlite_id(column), idx + 1))
        .collect::<Vec<_>>();
    let sql = format!(
        "DELETE FROM {}.{} WHERE {}",
        sqlite_id(database),
        sqlite_id(table),
        where_parts.join(" AND ")
    );
    let params = primary_keys
        .iter()
        .map(|(_, value)| value.clone())
        .collect::<Vec<_>>();
    (sql, params)
}

pub async fn insert_row(
    pool: &Pool,
    database: &str,
    table: &str,
    values: HashMap<String, JsonValue>,
) -> Result<u64, String> {
    if values.is_empty() {
        return Err("没有提供要插入的数据".to_string());
    }
    let primary_key_columns = get_primary_keys(pool, database, table).await?;
    ensure_primary_key_table(&primary_key_columns)?;

    let entries = map_entries(&values);
    let (sql, params) = build_insert_statement(database, table, &entries);
    execute_write(pool, "插入数据", sql, params).await
}

pub async fn update_row(
    pool: &Pool,
    database: &str,
    table: &str,
    primary_keys: HashMap<String, JsonValue>,
    updates: HashMap<String, JsonValue>,
) -> Result<u64, String> {
    if updates.is_empty() {
        return Err("没有提供要更新的数据".to_string());
    }
    if primary_keys.is_empty() {
        return Err("没有提供主键信息".to_string());
    }

    let primary_key_columns = get_primary_keys(pool, database, table).await?;
    let pk_entries =
        ordered_primary_key_entries(&primary_key_columns, &primary_keys, "存在缺少主键信息的行")?;
    let update_entries = map_entries(&updates);
    let (sql, params) = build_update_statement(database, table, &pk_entries, &update_entries);
    execute_write(pool, "更新数据", sql, params).await
}

pub async fn batch_update_rows(
    pool: &Pool,
    database: &str,
    table: &str,
    rows: Vec<SqliteRowUpdate>,
) -> Result<u64, String> {
    if rows.is_empty() {
        return Err("没有提供要更新的数据".to_string());
    }
    let primary_key_columns = get_primary_keys(pool, database, table).await?;
    ensure_primary_key_table(&primary_key_columns)?;
    let statements = build_batch_update_statements(
        BatchDialect::Sqlite,
        database,
        table,
        &primary_key_columns,
        &rows,
    )?;
    execute_batch_updates_in_transaction(pool, statements).await
}

pub async fn delete_rows(
    pool: &Pool,
    database: &str,
    table: &str,
    primary_keys: Vec<HashMap<String, JsonValue>>,
) -> Result<u64, String> {
    if primary_keys.is_empty() {
        return Err("没有提供要删除的行".to_string());
    }

    let primary_key_columns = get_primary_keys(pool, database, table).await?;
    ensure_primary_key_table(&primary_key_columns)?;
    let statements = primary_keys
        .iter()
        .map(|row| {
            let pk_entries =
                ordered_primary_key_entries(&primary_key_columns, row, "存在主键信息不完整的行")?;
            Ok(build_delete_statement(database, table, &pk_entries))
        })
        .collect::<Result<Vec<_>, String>>()?;
    execute_writes_in_transaction(pool, "删除数据", statements).await
}

pub async fn query_full_rows(
    pool: &Pool,
    database: &str,
    table: &str,
    primary_key_column: &str,
    primary_key_values: Vec<JsonValue>,
) -> Result<QueryResult, String> {
    if primary_key_values.is_empty() {
        return Err("没有提供主键值".to_string());
    }
    let primary_keys = primary_key_values
        .into_iter()
        .map(|value| HashMap::from([(primary_key_column.to_string(), value)]))
        .collect::<Vec<_>>();

    query_full_rows_by_primary_keys(pool, database, table, primary_keys).await
}

pub async fn query_full_rows_by_primary_keys(
    pool: &Pool,
    database: &str,
    table: &str,
    primary_keys: Vec<HashMap<String, JsonValue>>,
) -> Result<QueryResult, String> {
    if primary_keys.is_empty() {
        return Err("没有提供主键信息".to_string());
    }
    let primary_key_columns = get_primary_keys(pool, database, table).await?;
    ensure_primary_key_table(&primary_key_columns)?;

    let start = Instant::now();
    let (sql, params) =
        build_query_full_rows_statement(database, table, &primary_key_columns, &primary_keys)?;

    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    let (columns, rows) = conn
        .interact(move |conn| select_json_rows(conn, &sql, &params))
        .await
        .map_err(|e| format!("SQLite 查询任务失败: {}", e))??;

    Ok(QueryResult {
        total: rows.len() as u64,
        columns,
        rows,
        execution_time_ms: start.elapsed().as_millis() as u64,
    })
}

fn build_query_full_rows_statement(
    database: &str,
    table: &str,
    primary_key_columns: &[String],
    rows: &[HashMap<String, JsonValue>],
) -> Result<(String, Vec<SqliteValue>), String> {
    let mut params = Vec::with_capacity(primary_key_columns.len() * rows.len());
    let mut param_idx = 1usize;
    let where_groups = rows
        .iter()
        .map(|row| {
            let pk_entries =
                ordered_primary_key_entries(primary_key_columns, row, "存在主键信息不完整的行")?;
            let parts = pk_entries
                .into_iter()
                .map(|(column, value)| {
                    let part = format!("{} = ?{}", sqlite_id(&column), param_idx);
                    param_idx += 1;
                    params.push(value);
                    part
                })
                .collect::<Vec<_>>();
            Ok(format!("({})", parts.join(" AND ")))
        })
        .collect::<Result<Vec<_>, String>>()?;

    Ok((
        format!(
            "SELECT * FROM {}.{} WHERE {}",
            sqlite_id(database),
            sqlite_id(table),
            where_groups.join(" OR ")
        ),
        params,
    ))
}

fn select_json_rows(
    conn: &rusqlite::Connection,
    sql: &str,
    params: &[SqliteValue],
) -> Result<(Vec<String>, Vec<Vec<JsonValue>>), String> {
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("查询完整行数据失败: {}", e))?;
    let columns = stmt.column_names().map(str::to_string).collect::<Vec<_>>();
    let mut budget = ResultBudget::default();
    budget.add_columns(&columns)?;
    let col_count = stmt.column_count();
    let mut query = stmt
        .query(params_from_iter(params.iter()))
        .map_err(|e| format!("查询完整行数据失败: {}", e))?;
    let mut rows = Vec::new();
    while let Some(row) = query
        .next()
        .map_err(|e| format!("查询完整行数据失败: {}", e))?
    {
        let mut values = Vec::with_capacity(col_count);
        for idx in 0..col_count {
            let value: SqliteValue = row
                .get(idx)
                .map_err(|e| format!("读取完整行数据失败: {}", e))?;
            values.push(sqlite_value_to_json(&value));
        }
        budget.add_row(&values)?;
        rows.push(values);
    }
    Ok((columns, rows))
}

async fn execute_write(
    pool: &Pool,
    action: &str,
    sql: String,
    params: Vec<SqliteValue>,
) -> Result<u64, String> {
    let action = action.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| {
        conn.execute(&sql, params_from_iter(params.iter()))
            .map(|affected| affected as u64)
            .map_err(|e| format!("{}失败: {}", action, e))
    })
    .await
    .map_err(|e| format!("SQLite 写入任务失败: {}", e))?
}

async fn execute_batch_updates_in_transaction(
    pool: &Pool,
    statements: Vec<BatchUpdateStatement>,
) -> Result<u64, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| {
        let tx = conn
            .transaction()
            .map_err(|e| format!("开启事务失败: {}", e))?;
        let result = (|| -> Result<u64, String> {
            let mut seen = std::collections::HashSet::new();
            // 先校验全部分组和分块，数据库按实际类型及排序规则识别重复目标。
            for statement in &statements {
                let params = statement
                    .validation_params
                    .iter()
                    .map(json_to_sqlite_value)
                    .collect::<Vec<_>>();
                let mut query = tx
                    .prepare(&statement.validation_sql)
                    .map_err(|e| e.to_string())?;
                let targets = query
                    .query_map(params_from_iter(params.iter()), |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, i32>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                let mut target_count = 0;
                for target in targets {
                    let (identity, matches) = target.map_err(|e| e.to_string())?;
                    if matches > 1 || !seen.insert(identity) {
                        return Err("批量更新存在重复目标行".to_string());
                    }
                    target_count += 1;
                }
                if statement
                    .expected_matches
                    .is_some_and(|expected| target_count != expected)
                {
                    return Err("批量更新目标数据已变更，请刷新后重试".to_string());
                }
            }

            let mut total = 0;
            // 一次执行一个集合 UPDATE 块，不按输入行执行 SQL。
            for statement in &statements {
                let params = statement
                    .params
                    .iter()
                    .map(json_to_sqlite_value)
                    .collect::<Vec<_>>();
                total += tx
                    .execute(&statement.sql, params_from_iter(params.iter()))
                    .map_err(|e| e.to_string())? as u64;
            }
            Ok(total)
        })();
        match result {
            Ok(total) => {
                tx.commit().map_err(|e| format!("提交事务失败: {}", e))?;
                Ok(total)
            }
            Err(error) => {
                let _ = tx.rollback();
                Err(format!("批量更新失败，已回滚（未提交任何修改）: {}", error))
            }
        }
    })
    .await
    .map_err(|e| format!("SQLite 写入任务失败: {}", e))?
}

async fn execute_writes_in_transaction(
    pool: &Pool,
    action: &str,
    statements: Vec<(String, Vec<SqliteValue>)>,
) -> Result<u64, String> {
    let action = action.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| {
        let tx = conn
            .transaction()
            .map_err(|e| format!("开启事务失败: {}", e))?;
        let mut total = 0u64;
        for (sql, params) in &statements {
            match tx.execute(sql, params_from_iter(params.iter())) {
                Ok(affected) => total += affected as u64,
                Err(e) => {
                    let _ = tx.rollback();
                    return Err(format!("{}失败，已回滚（未提交任何修改）: {}", action, e));
                }
            }
        }
        tx.commit().map_err(|e| format!("提交事务失败: {}", e))?;
        Ok(total)
    })
    .await
    .map_err(|e| format!("SQLite 写入任务失败: {}", e))?
}

pub fn build_sqlite_column_definition(
    column_type: &str,
    nullable: bool,
    default_value: &Option<String>,
) -> Result<String, String> {
    validate_column_type(column_type)?;
    let mut parts = vec![column_type.trim().to_string()];
    if !nullable {
        parts.push("NOT NULL".to_string());
    }
    if let Some(default) = default_value.as_deref().map(str::trim) {
        if !default.is_empty() {
            parts.push(format!("DEFAULT {}", sqlite_default_sql(default)?));
        }
    }
    Ok(parts.join(" "))
}

fn sqlite_default_sql(default: &str) -> Result<String, String> {
    if default.contains(';')
        || default.contains("--")
        || default.contains("/*")
        || default.contains("*/")
    {
        return Err("SQLite 默认值包含非法字符".to_string());
    }
    let upper = default.to_uppercase();
    let raw = upper == "NULL"
        || upper == "TRUE"
        || upper == "FALSE"
        || upper.starts_with("CURRENT_TIMESTAMP")
        || upper.starts_with("CURRENT_DATE")
        || upper.starts_with("CURRENT_TIME")
        || default.parse::<f64>().is_ok();
    if raw {
        Ok(default.to_string())
    } else {
        Ok(sqlite_str(default))
    }
}

pub fn build_create_table_sql(
    database: &str,
    request: &CreateTableRequest,
) -> Result<String, String> {
    if request.columns.is_empty() {
        return Err("至少需要定义一个列".to_string());
    }
    let mut parts = request
        .columns
        .iter()
        .map(|column| {
            let def = build_sqlite_column_definition(
                &column.column_type,
                column.nullable,
                &column.default_value,
            )?;
            Ok(format!("  {} {}", sqlite_id(&column.name), def))
        })
        .collect::<Result<Vec<_>, String>>()?;
    if !request.primary_keys.is_empty() {
        let pk_cols = request
            .primary_keys
            .iter()
            .map(|column| sqlite_id(column))
            .collect::<Vec<_>>()
            .join(", ");
        parts.push(format!("  PRIMARY KEY ({})", pk_cols));
    }
    Ok(format!(
        "CREATE TABLE {}.{} (\n{}\n)",
        sqlite_id(database),
        sqlite_id(&request.table_name),
        parts.join(",\n")
    ))
}

pub async fn create_table(
    pool: &Pool,
    database: &str,
    request: &CreateTableRequest,
) -> Result<(), String> {
    let sql = build_create_table_sql(database, request)?;
    execute_ddl(pool, "新建表", sql).await
}

pub fn build_add_column_sql(
    database: &str,
    table: &str,
    request: &AddColumnRequest,
) -> Result<String, String> {
    let def = build_sqlite_column_definition(
        &request.column_type,
        request.nullable,
        &request.default_value,
    )?;
    Ok(format!(
        "ALTER TABLE {}.{} ADD COLUMN {} {}",
        sqlite_id(database),
        sqlite_id(table),
        sqlite_id(&request.name),
        def
    ))
}

pub async fn add_column(
    pool: &Pool,
    database: &str,
    table: &str,
    request: &AddColumnRequest,
) -> Result<(), String> {
    let sql = build_add_column_sql(database, table, request)?;
    execute_table_ddl(pool, "新增列", database, table, sql).await
}

pub async fn drop_column(
    pool: &Pool,
    database: &str,
    table: &str,
    column_name: &str,
) -> Result<(), String> {
    let sql = format!(
        "ALTER TABLE {}.{} DROP COLUMN {}",
        sqlite_id(database),
        sqlite_id(table),
        sqlite_id(column_name)
    );
    execute_table_ddl(pool, "删除列", database, table, sql).await
}

pub async fn drop_table(pool: &Pool, database: &str, table: &str) -> Result<(), String> {
    let sql = format!("DROP TABLE {}.{}", sqlite_id(database), sqlite_id(table));
    execute_table_ddl(pool, "删除表", database, table, sql).await
}

pub fn build_rename_table_sql(database: &str, old_name: &str, new_name: &str) -> String {
    format!(
        "ALTER TABLE {}.{} RENAME TO {}",
        sqlite_id(database),
        sqlite_id(old_name),
        sqlite_id(new_name)
    )
}

pub async fn rename_table(
    pool: &Pool,
    database: &str,
    old_name: &str,
    new_name: &str,
) -> Result<(), String> {
    let sql = build_rename_table_sql(database, old_name, new_name);
    execute_table_ddl(pool, "重命名表", database, old_name, sql).await
}

pub async fn truncate_table(pool: &Pool, database: &str, table: &str) -> Result<(), String> {
    let sql = format!("DELETE FROM {}.{}", sqlite_id(database), sqlite_id(table));
    execute_table_ddl(pool, "清空表", database, table, sql).await
}

async fn execute_ddl(pool: &Pool, action: &str, sql: String) -> Result<(), String> {
    let action = action.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| {
        conn.execute(&sql, [])
            .map(|_| ())
            .map_err(|e| format!("{}失败: {}", action, e))
    })
    .await
    .map_err(|e| format!("SQLite DDL 任务失败: {}", e))?
}

async fn execute_table_ddl(
    pool: &Pool,
    action: &str,
    database: &str,
    table: &str,
    sql: String,
) -> Result<(), String> {
    let action = action.to_string();
    let database = database.to_string();
    let table = table.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("获取 SQLite 连接失败: {}", e))?;
    conn.interact(move |conn| {
        ensure_not_view(conn, &database, &table)?;
        conn.execute(&sql, [])
            .map(|_| ())
            .map_err(|e| format!("{}失败: {}", action, e))
    })
    .await
    .map_err(|e| format!("SQLite DDL 任务失败: {}", e))?
}

fn ensure_not_view(conn: &rusqlite::Connection, database: &str, table: &str) -> Result<(), String> {
    if sqlite_object_type(conn, database, table)?.as_deref() == Some("view") {
        return Err(SQLITE_VIEW_TABLE_OPERATION_ERROR.to_string());
    }
    Ok(())
}

fn sqlite_object_type(
    conn: &rusqlite::Connection,
    database: &str,
    table: &str,
) -> Result<Option<String>, String> {
    let sql = format!(
        "SELECT type FROM {}.sqlite_schema WHERE name = ?1 AND type IN ('table', 'view')",
        sqlite_id(database)
    );
    conn.query_row(&sql, [table], |row| row.get::<_, String>(0))
        .optional()
        .map_err(|e| format!("查询 SQLite 对象类型失败: {}", e))
}

fn build_where_sql(where_clause: &Option<String>) -> Result<String, String> {
    match where_clause {
        Some(w) if !w.trim().is_empty() => {
            validate_where_clause(w)?;
            Ok(format!(" WHERE {}", w))
        }
        _ => Ok(String::new()),
    }
}

fn build_select_part(select_columns: &Option<Vec<String>>) -> String {
    match select_columns {
        Some(cols) if !cols.is_empty() => {
            let columns = cols
                .iter()
                .map(|c| c.trim())
                .filter(|c| !c.is_empty())
                .map(sqlite_id)
                .collect::<Vec<_>>();
            if columns.is_empty() {
                "*".to_string()
            } else {
                columns.join(", ")
            }
        }
        _ => "*".to_string(),
    }
}

fn i64_to_u64(value: i64) -> u64 {
    u64::try_from(value).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::types::{
        AddColumnRequest, CreateIndexColumn, CreateIndexRequest, CreateTableColumnDef,
        CreateTableRequest, CreateTriggerRequest,
    };
    use rusqlite::types::Value as SqliteValue;
    use serde_json::Value as JsonValue;
    use std::collections::HashMap;
    use std::fs;
    use std::path::PathBuf;
    use uuid::Uuid;

    #[tokio::test]
    async fn metadata_batch_contract_empty_and_oversized_do_not_acquire_sqlite() {
        let pool = SqliteConfig::new(":memory:")
            .builder(Runtime::Tokio1)
            .unwrap()
            .max_size(1)
            .build()
            .unwrap();
        pool.close();
        assert!(list_tables_batch(&pool, &[]).await.unwrap().is_empty());
        let oversized = (0..257).map(|i| format!("db{i}")).collect::<Vec<_>>();
        assert!(list_tables_batch(&pool, &oversized)
            .await
            .unwrap_err()
            .contains("256"));
    }

    #[tokio::test]
    async fn metadata_batch_attached_connection_scope() {
        let pool = SqliteConfig::new(":memory:")
            .builder(Runtime::Tokio1)
            .unwrap()
            .max_size(1)
            .build()
            .unwrap();
        let conn = pool.get().await.unwrap();
        conn.interact(|conn| {
            conn.execute_batch(
                "ATTACH DATABASE ':memory:' AS \"other\";
             ATTACH DATABASE ':memory:' AS \"quote'`[\"\"schema\";
             ATTACH DATABASE ':memory:' AS empty;
             CREATE TABLE main.same(id INTEGER PRIMARY KEY AUTOINCREMENT);
             CREATE VIEW main.same_view AS SELECT id FROM same;
             CREATE TEMP TABLE same(id);
             CREATE TABLE other.same(id);
             CREATE TABLE \"quote'`[\"\"schema\".same(id);",
            )
        })
        .await
        .unwrap()
        .unwrap();
        drop(conn);
        let databases = vec![
            "other".into(),
            "empty".into(),
            "main".into(),
            "temp".into(),
            "quote'`[\"schema".into(),
            "main".into(),
        ];
        let result = list_tables_batch(&pool, &databases).await.unwrap();
        assert_eq!(
            result
                .iter()
                .map(|v| v.database.as_str())
                .collect::<Vec<_>>(),
            ["other", "empty", "main", "temp", "quote'`[\"schema"]
        );
        assert!(result[1].tables.is_empty());
        assert_eq!(
            result[2]
                .tables
                .iter()
                .map(|v| v.name.as_str())
                .collect::<Vec<_>>(),
            ["same", "same_view"]
        );
        assert_eq!(result[2].tables[0].engine.as_deref(), Some("SQLite"));
        assert_eq!(result[2].tables[1].engine, None);
        assert_eq!(result[2].tables[1].table_type, "VIEW");
        assert_eq!(result[2].tables[0].rows, None);
        assert_eq!(result[3].tables[0].name, "same");
        assert_eq!(result[4].tables[0].name, "same");
        assert_eq!(
            serde_json::to_value(list_tables(&pool, "main").await.unwrap()).unwrap(),
            serde_json::to_value(&result[2].tables).unwrap()
        );
        let other_connection = SqliteConfig::new(":memory:")
            .builder(Runtime::Tokio1)
            .unwrap()
            .max_size(1)
            .build()
            .unwrap();
        assert!(
            list_tables_batch(&other_connection, &["main".into(), "other".into()])
                .await
                .unwrap_err()
                .contains("other.sqlite_schema")
        );
    }

    #[tokio::test]
    async fn metadata_batch_authorizer_and_missing_schema_fail_whole_request() {
        use rusqlite::hooks::{AuthContext, Authorization};
        let pool = SqliteConfig::new(":memory:")
            .builder(Runtime::Tokio1)
            .unwrap()
            .max_size(1)
            .build()
            .unwrap();
        let conn = pool.get().await.unwrap();
        conn.interact(|conn| {
            conn.execute_batch("CREATE TABLE visible(id); ATTACH DATABASE ':memory:' AS secret; CREATE TABLE secret.hidden(id);").unwrap();
            conn.authorizer(Some(|ctx: AuthContext<'_>| {
                if ctx.database_name == Some("secret") { Authorization::Deny } else { Authorization::Allow }
            })).unwrap();
        }).await.unwrap();
        drop(conn);
        assert!(list_tables_batch(&pool, &["main".into(), "secret".into()])
            .await
            .is_err());
        assert!(list_tables_batch(&pool, &["main".into(), "missing".into()])
            .await
            .is_err());
        assert_eq!(list_tables(&pool, "main").await.unwrap()[0].name, "visible");
    }

    #[test]
    fn full_rows_result_budget_stops_before_later_sqlite_row_error() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        let result = select_json_rows(
            &conn,
            "WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<100002)
             SELECT CASE WHEN x=100002 THEN json('invalid') ELSE 'ok' END AS v FROM seq",
            &[],
        );
        assert!(result.unwrap_err().contains("最大行数"));
        let next = select_json_rows(&conn, "SELECT 42 AS n", &[]).unwrap();
        assert_eq!(next.1, vec![vec![serde_json::json!(42)]]);
    }

    #[tokio::test]
    async fn table_and_full_rows_result_budget_reject_oversized_payload_and_pool_recovers() {
        let pool = SqliteConfig::new(":memory:")
            .builder(Runtime::Tokio1)
            .unwrap()
            .max_size(1)
            .build()
            .unwrap();
        let conn = pool.get().await.unwrap();
        conn.interact(|conn| {
            conn.execute_batch(
                "CREATE TABLE payloads (id INTEGER PRIMARY KEY, body TEXT);
                INSERT INTO payloads VALUES (1, CAST(zeroblob(8388608) AS TEXT));
                CREATE TABLE empty_no_key (name TEXT);",
            )
            .unwrap();
        })
        .await
        .unwrap();
        drop(conn);
        let page = query_table_data(
            &pool,
            "main",
            "payloads",
            1,
            10,
            String::new(),
            None,
            None,
            Some(true),
            &TableQueryCancellation::default(),
        )
        .await;
        assert!(page.is_err(), "超限表页不得作为成功结果返回");
        assert!(page.unwrap_err().contains("最大字节数"));
        let full =
            query_full_rows(&pool, "main", "payloads", "id", vec![serde_json::json!(1)]).await;
        assert!(full.is_err(), "超限完整行不得作为成功结果返回");
        assert!(full.unwrap_err().contains("最大字节数"));
        let empty = query_table_data(
            &pool,
            "main",
            "empty_no_key",
            1,
            10,
            String::new(),
            None,
            None,
            Some(true),
            &TableQueryCancellation::default(),
        )
        .await
        .unwrap();
        assert_eq!(empty.columns, vec!["name"]);
        assert!(empty.rows.is_empty());
        let next = run_sql_on_pool(&pool, "SELECT 42", true, Instant::now())
            .await
            .unwrap();
        assert_eq!(next.rows.unwrap(), vec![vec![serde_json::json!(42)]]);
    }

    #[tokio::test]
    async fn sql_completion_foreign_keys_from_memory_schema_keep_pairs_and_namespace() {
        let pool = SqliteConfig::new(":memory:")
            .builder(Runtime::Tokio1)
            .unwrap()
            .max_size(1)
            .build()
            .unwrap();
        let conn = pool.get().await.unwrap();
        conn.interact(|conn| {
            conn.execute_batch(
                "CREATE TABLE users (tenant_id INTEGER, id INTEGER, PRIMARY KEY (tenant_id, id));
                 CREATE TABLE orders (tenant_id INTEGER, buyer_id INTEGER,
                   FOREIGN KEY (tenant_id, buyer_id) REFERENCES users (tenant_id, id));
                 CREATE TABLE employees (id INTEGER PRIMARY KEY, manager_id INTEGER,
                   FOREIGN KEY (manager_id) REFERENCES employees (id));
                 CREATE TABLE implicit_ref (user_id INTEGER REFERENCES employees);
                 ATTACH DATABASE ':memory:' AS archive;
                 CREATE TABLE archive.users (id INTEGER PRIMARY KEY);
                 CREATE TABLE archive.orders (user_id INTEGER REFERENCES users(id));",
            )
        })
        .await
        .unwrap()
        .unwrap();
        drop(conn);

        let main = list_sql_completion_foreign_keys(&pool, "main")
            .await
            .unwrap();
        assert_eq!(main.len(), 2); // implicit_ref has no explicit parent column.
        let orders = main.iter().find(|fk| fk.table_name == "orders").unwrap();
        assert_eq!(orders.table_namespace, "main");
        assert_eq!(orders.referenced_namespace, "main");
        assert_eq!(orders.referenced_table, "users");
        assert_eq!(orders.columns, vec!["tenant_id", "buyer_id"]);
        assert_eq!(orders.referenced_columns, vec!["tenant_id", "id"]);
        assert_eq!(orders.id, "main.orders.fk_0");
        let self_ref = main.iter().find(|fk| fk.table_name == "employees").unwrap();
        assert_eq!(self_ref.columns, vec!["manager_id"]);
        assert_eq!(self_ref.referenced_columns, vec!["id"]);

        let archive = list_sql_completion_foreign_keys(&pool, "archive")
            .await
            .unwrap();
        assert_eq!(archive.len(), 1);
        assert_eq!(archive[0].id, "archive.orders.fk_0");
        assert_eq!(archive[0].referenced_namespace, "archive");
        assert_eq!(archive[0].columns, vec!["user_id"]);
        assert_eq!(archive[0].referenced_columns, vec!["id"]);
    }

    #[tokio::test]
    async fn sql_completion_foreign_keys_empty_memory_database_is_empty() {
        let pool = SqliteConfig::new(":memory:")
            .builder(Runtime::Tokio1)
            .unwrap()
            .max_size(1)
            .build()
            .unwrap();
        assert!(list_sql_completion_foreign_keys(&pool, "main")
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn sql_completion_foreign_keys_ids_distinguish_dotted_namespace_and_table() {
        let pool = SqliteConfig::new(":memory:")
            .builder(Runtime::Tokio1)
            .unwrap()
            .max_size(1)
            .build()
            .unwrap();
        let conn = pool.get().await.unwrap();
        conn.interact(|conn| {
            conn.execute_batch(
                "CREATE TABLE users (id INTEGER PRIMARY KEY);
                 CREATE TABLE \"a.b\" (user_id INTEGER REFERENCES users(id));
                 ATTACH DATABASE ':memory:' AS \"main.a\";
                 CREATE TABLE \"main.a\".users (id INTEGER PRIMARY KEY);
                 CREATE TABLE \"main.a\".b (user_id INTEGER REFERENCES users(id));",
            )
        })
        .await
        .unwrap()
        .unwrap();
        drop(conn);

        let main = list_sql_completion_foreign_keys(&pool, "main")
            .await
            .unwrap();
        let attached = list_sql_completion_foreign_keys(&pool, "main.a")
            .await
            .unwrap();
        assert_eq!(main.len(), 1);
        assert_eq!(attached.len(), 1);
        assert_ne!(main[0].id, attached[0].id);
    }

    async fn test_pool_with_schema() -> (Pool, PathBuf) {
        let path = std::env::temp_dir().join(format!("db-connect-{}.sqlite", Uuid::new_v4()));
        fs::File::create(&path).expect("create sqlite test file");
        let cfg = SqliteConfig::new(path.to_str().expect("utf8 sqlite path"));
        let pool = cfg
            .create_pool(Runtime::Tokio1)
            .expect("create sqlite pool");
        let conn = pool.get().await.expect("get sqlite connection");
        conn.interact(|conn| {
            conn.execute_batch(
                "CREATE TABLE users (
                    id INTEGER PRIMARY KEY,
                    name TEXT NOT NULL DEFAULT 'anon',
                    age INTEGER,
                    big INTEGER,
                    active INTEGER,
                    profile TEXT,
                    payload BLOB,
                    upper_name TEXT GENERATED ALWAYS AS (upper(name)) VIRTUAL
                );
                CREATE TABLE order_items (
                    order_id INTEGER NOT NULL,
                    item_id INTEGER NOT NULL,
                    qty INTEGER NOT NULL,
                    PRIMARY KEY (order_id, item_id)
                );
                CREATE TABLE posts (
                    id INTEGER PRIMARY KEY,
                    user_id INTEGER,
                    title TEXT,
                    FOREIGN KEY (user_id)
                        REFERENCES users(id)
                        ON UPDATE CASCADE
                        ON DELETE SET NULL
                );
                CREATE TABLE no_pk (
                    name TEXT
                );
                CREATE UNIQUE INDEX idx_users_name ON users (name DESC);
                CREATE INDEX idx_users_age_partial ON users (age) WHERE age IS NOT NULL;
                INSERT INTO users (id, name, age, big, payload)
                VALUES
                    (1, 'Alice', 30, 9007199254740992, X'000102'),
                    (2, 'Bob', 20, 42, X'FF');
                CREATE TRIGGER trg_users_ai
                AFTER INSERT ON users
                BEGIN
                    UPDATE users SET active = 1 WHERE id = NEW.id;
                END;
                CREATE VIEW adult_users AS
                    SELECT id, name FROM users WHERE age >= 18;",
            )
            .map_err(|e| e.to_string())
        })
        .await
        .expect("sqlite interact")
        .expect("seed sqlite schema");
        drop(conn);
        (pool, path)
    }

    #[tokio::test]
    async fn sqlite_indexes_list_create_and_drop_with_sqlite_ddl() {
        let (pool, path) = test_pool_with_schema().await;

        let indexes = list_indexes(&pool, "main", "users")
            .await
            .expect("list sqlite indexes");
        let name_idx = indexes
            .iter()
            .find(|idx| idx.name == "idx_users_name")
            .expect("unique name index");
        assert!(name_idx.unique);
        assert_eq!(name_idx.index_type, "BTREE");
        assert!(!name_idx.is_primary);
        assert_eq!(name_idx.columns[0].column_name, "name");
        assert_eq!(name_idx.columns[0].seq_in_index, 1);
        assert_eq!(name_idx.columns[0].collation.as_deref(), Some("D"));

        let partial_idx = indexes
            .iter()
            .find(|idx| idx.name == "idx_users_age_partial")
            .expect("partial index");
        assert_eq!(partial_idx.comment, "partial");

        let pk_indexes = list_indexes(&pool, "main", "order_items")
            .await
            .expect("list primary key index");
        assert!(pk_indexes
            .iter()
            .any(|idx| idx.name.starts_with("sqlite_autoindex_") && idx.is_primary));

        let request = CreateIndexRequest {
            index_name: "idx_users_email".to_string(),
            index_type: "UNIQUE".to_string(),
            index_method: Some("BTREE".to_string()),
            columns: vec![CreateIndexColumn {
                column_name: "profile".to_string(),
                length: None,
                order: Some("ASC".to_string()),
            }],
            comment: Some("ignored by sqlite".to_string()),
        };
        let sql = build_sqlite_create_index_sql("main", "users", &request)
            .expect("build sqlite create index sql");
        assert_eq!(
            sql,
            "CREATE UNIQUE INDEX \"main\".\"idx_users_email\" ON \"users\" (\"profile\" ASC)"
        );

        create_index(&pool, "main", "users", &request)
            .await
            .expect("create sqlite unique index");
        let indexes = list_indexes(&pool, "main", "users")
            .await
            .expect("list indexes after create");
        assert!(indexes.iter().any(|idx| idx.name == "idx_users_email"));

        delete_index(&pool, "main", "idx_users_email")
            .await
            .expect("drop sqlite index");
        let indexes = list_indexes(&pool, "main", "users")
            .await
            .expect("list indexes after drop");
        assert!(!indexes.iter().any(|idx| idx.name == "idx_users_email"));

        let mut unsupported = request;
        unsupported.index_type = "FULLTEXT".to_string();
        let err = build_sqlite_create_index_sql("main", "users", &unsupported)
            .expect_err("fulltext unsupported");
        assert_eq!(
            err,
            "SQLite 暂不支持通过当前入口创建 FULLTEXT 或 SPATIAL 索引"
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_foreign_keys_are_loaded_in_one_schema_query_and_grouped() {
        let (pool, path) = test_pool_with_schema().await;

        let outgoing = list_foreign_keys(&pool, "main", "posts")
            .await
            .expect("list outgoing foreign keys");
        assert_eq!(outgoing.len(), 1);
        assert_eq!(outgoing[0].constraint_name, "fk_posts_0");
        assert_eq!(outgoing[0].direction, "outgoing");
        assert_eq!(outgoing[0].table_schema, "main");
        assert_eq!(outgoing[0].table_name, "posts");
        assert_eq!(outgoing[0].column_names, vec!["user_id"]);
        assert_eq!(outgoing[0].referenced_table_schema, "main");
        assert_eq!(outgoing[0].referenced_table_name, "users");
        assert_eq!(outgoing[0].referenced_column_names, vec!["id"]);
        assert_eq!(outgoing[0].update_rule, "CASCADE");
        assert_eq!(outgoing[0].delete_rule, "SET NULL");

        let incoming = list_foreign_keys(&pool, "main", "users")
            .await
            .expect("list incoming foreign keys");
        assert_eq!(incoming.len(), 1);
        assert_eq!(incoming[0].constraint_name, "fk_posts_0");
        assert_eq!(incoming[0].direction, "incoming");

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_triggers_list_definition_create_and_drop() {
        let (pool, path) = test_pool_with_schema().await;

        let triggers = list_triggers(&pool, "main", Some("users"))
            .await
            .expect("list sqlite triggers");
        let trigger = triggers
            .iter()
            .find(|item| item.name == "trg_users_ai")
            .expect("seed trigger");
        assert_eq!(trigger.timing, "AFTER");
        assert_eq!(trigger.event, "INSERT");
        assert_eq!(trigger.table_name, "users");
        assert!(trigger.statement.contains("CREATE TRIGGER trg_users_ai"));
        assert_eq!(trigger.created, None);
        assert_eq!(trigger.sql_mode, "");
        assert_eq!(trigger.definer, "");

        let definition = get_trigger_definition(&pool, "main", "trg_users_ai", Some("users"))
            .await
            .expect("get sqlite trigger definition");
        assert!(definition.contains("AFTER INSERT ON users"));

        let request = CreateTriggerRequest {
            name: "trg_users_bu".to_string(),
            timing: "BEFORE".to_string(),
            event: "UPDATE".to_string(),
            body: "BEGIN\n  SELECT RAISE(IGNORE);\nEND".to_string(),
        };
        let sql = build_sqlite_create_trigger_sql("main", "users", &request)
            .expect("build sqlite trigger sql");
        assert_eq!(
            sql,
            "CREATE TRIGGER \"trg_users_bu\"\nBEFORE UPDATE ON \"main\".\"users\"\nBEGIN\n  SELECT RAISE(IGNORE);\nEND"
        );

        create_trigger(&pool, "main", "users", &request)
            .await
            .expect("create sqlite trigger");
        assert!(list_triggers(&pool, "main", Some("users"))
            .await
            .expect("list triggers after create")
            .iter()
            .any(|item| item.name == "trg_users_bu"));

        drop_trigger(&pool, "main", "trg_users_bu")
            .await
            .expect("drop sqlite trigger");
        assert!(!list_triggers(&pool, "main", Some("users"))
            .await
            .expect("list triggers after drop")
            .iter()
            .any(|item| item.name == "trg_users_bu"));

        assert_eq!(
            parse_sqlite_trigger_timing_event("CREATE TRIGGER weird BEGIN SELECT 1; END"),
            (String::new(), String::new())
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_import_statement_runner_executes_sql_and_reports_failures() {
        let (pool, path) = test_pool_with_schema().await;
        let conn = pool.get().await.expect("get sqlite connection");

        run_one_statement(
            &conn,
            "CREATE TABLE imported (id INTEGER PRIMARY KEY, name TEXT);",
        )
        .await
        .expect("create imported table");
        run_one_statement(&conn, "INSERT INTO imported (id, name) VALUES (1, 'Ada');")
            .await
            .expect("insert imported row");
        run_one_statement(&conn, "SELECT * FROM imported;")
            .await
            .expect("select statements are allowed during import");

        let count = query_table_count(
            &pool,
            "main",
            "imported",
            None,
            &TableQueryCancellation::default(),
        )
        .await
        .expect("imported count");
        assert_eq!(count, 1);

        let err = run_one_statement(&conn, "INSERT INTO missing_table VALUES (1);")
            .await
            .expect_err("bad import statement reports error");
        assert!(err.contains("no such table"));

        drop(conn);
        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_export_script_includes_schema_data_and_sqlite_literals() {
        let (pool, path) = test_pool_with_schema().await;

        let metadata = load_export_metadata(&pool, "main", None)
            .await
            .expect("load sqlite export metadata");
        assert!(metadata
            .objects
            .iter()
            .any(|object| { object.object_type == "table" && object.name == "users" }));
        assert!(metadata.objects.iter().any(|object| {
            object.object_type == "index" && object.name == "idx_users_age_partial"
        }));
        assert!(!metadata
            .objects
            .iter()
            .any(|object| object.name.starts_with("sqlite_autoindex_")));

        let (inserts, rows) = load_export_insert_batches(&pool, "main", &metadata.tables, 100)
            .await
            .expect("load sqlite export rows");
        assert_eq!(rows, 2);

        let script = build_export_script(&metadata, &inserts).expect("build sqlite export script");
        assert!(script.starts_with("-- DB Connect SQLite export\n"));
        assert!(script.contains("PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;"));
        assert!(script.contains("CREATE TABLE users"));
        assert!(script.contains("CREATE INDEX idx_users_age_partial"));
        assert!(script.contains("CREATE TRIGGER trg_users_ai"));
        assert!(script.contains(
            "INSERT INTO \"users\" (\"id\", \"name\", \"age\", \"big\", \"active\", \"profile\", \"payload\") VALUES (1, 'Alice', 30, 9007199254740992, NULL, NULL, X'000102');"
        ));
        assert!(script.contains("COMMIT;\nPRAGMA foreign_keys=ON;"));

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_single_table_export_restores_only_selected_table_and_index() {
        let (pool, path) = test_pool_with_schema().await;
        let conn = pool.get().await.unwrap();
        conn.interact(|conn| {
            conn.execute_batch(
                "CREATE TABLE 'order'' details'(id INTEGER PRIMARY KEY, label TEXT, upper_label TEXT GENERATED ALWAYS AS (upper(label)));
                 CREATE INDEX details_label ON 'order'' details'(label);
                 CREATE VIEW details_view AS SELECT * FROM 'order'' details';
                 INSERT INTO 'order'' details'(id, label) VALUES (1, '小明''s'), (2, '第二行');",
            )
        })
        .await
        .unwrap()
        .unwrap();
        drop(conn);

        let metadata = load_export_metadata(&pool, "main", Some("order' details"))
            .await
            .unwrap();
        let (inserts, count) = load_export_insert_batches(&pool, "main", &metadata.tables, 1)
            .await
            .unwrap();
        assert_eq!(count, 1);
        let script = build_export_script(&metadata, &inserts).unwrap();
        let target = rusqlite::Connection::open_in_memory().unwrap();
        target.execute_batch(&script).unwrap();
        let objects = target
            .prepare("SELECT name FROM sqlite_schema ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(objects, ["details_label", "order' details"]);
        let row = target
            .query_row(
                "SELECT id, label, upper_label FROM 'order'' details'",
                [],
                |row| {
                    Ok((
                        row.get::<_, i32>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row, (1, "小明's".to_string(), "小明'S".to_string()));
        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_metadata_lists_databases_tables_and_columns() {
        let (pool, path) = test_pool_with_schema().await;

        let databases = list_databases(&pool).await.expect("list databases");
        assert_eq!(databases, vec!["main"]);

        let tables = list_tables(&pool, "main").await.expect("list tables");
        let users = tables
            .iter()
            .find(|t| t.name == "users")
            .expect("users table");
        assert_eq!(users.table_type, "TABLE");
        assert_eq!(users.engine.as_deref(), Some("SQLite"));
        assert_eq!(users.rows, None);
        assert_eq!(users.data_length, None);
        assert_eq!(users.index_length, None);
        assert_eq!(users.comment, "");

        let view = tables
            .iter()
            .find(|t| t.name == "adult_users")
            .expect("adult_users view");
        assert_eq!(view.table_type, "VIEW");
        assert_eq!(view.engine, None);

        let columns = get_table_structure(&pool, "main", "users")
            .await
            .expect("get table structure");
        let id = columns.iter().find(|c| c.name == "id").expect("id column");
        assert_eq!(id.column_type, "INTEGER");
        assert!(!id.nullable);
        assert_eq!(id.key, "PRI");

        let name = columns
            .iter()
            .find(|c| c.name == "name")
            .expect("name column");
        assert_eq!(name.column_type, "TEXT");
        assert!(!name.nullable);
        assert_eq!(name.default_value.as_deref(), Some("'anon'"));

        let generated = columns
            .iter()
            .find(|c| c.name == "upper_name")
            .expect("generated column");
        assert_eq!(generated.extra, "generated");

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_data_queries_count_page_sort_and_convert_values() {
        let (pool, path) = test_pool_with_schema().await;

        let count = query_table_count(
            &pool,
            "main",
            "users",
            Some("\"age\" >= 20".to_string()),
            &TableQueryCancellation::default(),
        )
        .await
        .expect("query count");
        assert_eq!(count, 2);

        let order_sql = build_order_by_sql(&[("age", "DESC"), ("name", "invalid")]);
        assert_eq!(order_sql, " ORDER BY \"age\" DESC, \"name\" ASC");

        let result = query_table_data(
            &pool,
            "main",
            "users",
            1,
            1,
            order_sql,
            Some("\"age\" >= 20".to_string()),
            Some(vec![
                "name".to_string(),
                "big".to_string(),
                "payload".to_string(),
            ]),
            Some(false),
            &TableQueryCancellation::default(),
        )
        .await
        .expect("query data");

        assert_eq!(result.columns, vec!["name", "big", "payload"]);
        assert_eq!(result.total, 2);
        assert_eq!(result.rows.len(), 1);
        assert_eq!(result.rows[0][0], JsonValue::String("Alice".to_string()));
        assert_eq!(
            result.rows[0][1],
            JsonValue::String("9007199254740992".to_string())
        );
        assert_eq!(
            result.rows[0][2],
            JsonValue::String("[binary 3 bytes]".to_string())
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_table_count_cancellation_interrupts_worker_and_reuses_connection() {
        assert_table_query_cancellation(false).await;
    }

    #[tokio::test]
    async fn sqlite_table_data_cancellation_interrupts_worker_and_reuses_connection() {
        assert_table_query_cancellation(true).await;
    }

    async fn assert_table_query_cancellation(data: bool) {
        use crate::db::table_query::TableQueryRegistry;
        use std::time::Duration;

        let (pool, path) = single_connection_test_pool_with_schema().await;
        let conn = pool.get().await.expect("get connection");
        let interrupt = conn
            .interact(|conn| {
                conn.execute_batch(
                    "CREATE VIEW slow_query AS
                     WITH RECURSIVE nums(value) AS (
                         SELECT 1 UNION ALL SELECT value + 1 FROM nums WHERE value < 100000000
                     ) SELECT SUM(value) AS total FROM nums;",
                )
                .expect("create slow query view");
                conn.get_interrupt_handle()
            })
            .await
            .expect("prepare slow query");
        drop(conn);

        let registry = TableQueryRegistry::default();
        let guard = registry.register("sqlite", Some("slow")).unwrap();
        let cancellation = guard.cancellation.clone();
        let query_pool = pool.clone();
        let mut query = tokio::spawn(async move {
            if data {
                query_table_data(
                    &query_pool,
                    "main",
                    "slow_query",
                    1,
                    1,
                    String::new(),
                    None,
                    None,
                    Some(true),
                    &cancellation,
                )
                .await
                .map(|_| ())
            } else {
                query_table_count(&query_pool, "main", "slow_query", None, &cancellation)
                    .await
                    .map(|_| ())
            }
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        registry.cancel("sqlite", "slow");
        let result = tokio::time::timeout(Duration::from_secs(1), &mut query).await;
        // 即使取消实现回归，也中断测试工作线程，避免慢查询拖住整个测试进程。
        if result.is_err() {
            interrupt.interrupt();
            let _ = query.await;
        }
        assert!(
            matches!(result, Ok(Ok(Err(_)))),
            "取消应及时结束真实 SQLite 查询: {result:?}"
        );

        let conn = tokio::time::timeout(Duration::from_secs(1), pool.get())
            .await
            .expect("cancelled worker must release pool connection")
            .expect("reuse cancelled connection");
        let sum = conn
            .interact(|conn| {
                conn.query_row(
                    "WITH RECURSIVE nums(value) AS (
                    SELECT 1 UNION ALL SELECT value + 1 FROM nums WHERE value < 10000
                 ) SELECT SUM(value) FROM nums",
                    [],
                    |row| row.get::<_, i64>(0),
                )
            })
            .await
            .expect("reused worker should run")
            .expect("no cancelled progress hook may remain");
        assert_eq!(sum, 50_005_000);
        drop(conn);
        let count = query_table_count(
            &pool,
            "main",
            "users",
            None,
            &TableQueryCancellation::default(),
        )
        .await
        .expect("subsequent table query must succeed");
        assert_eq!(count, 2);
        drop(pool);
        let _ = fs::remove_file(path);
    }

    async fn single_connection_test_pool_with_schema() -> (Pool, PathBuf) {
        let (_, path) = test_pool_with_schema().await;
        let pool = SqliteConfig::new(&path)
            .builder(Runtime::Tokio1)
            .unwrap()
            .max_size(1)
            .build()
            .unwrap();
        (pool, path)
    }

    #[tokio::test]
    async fn sqlite_table_query_cancellation_between_statements_stops_next_statement() {
        use std::time::Duration;

        let (pool, path) = single_connection_test_pool_with_schema().await;
        let conn = pool.get().await.unwrap();
        let interrupt = conn
            .interact(|conn| conn.get_interrupt_handle())
            .await
            .unwrap();
        drop(conn);
        let token = TableQueryCancellation::default();
        let worker_token = token.clone();
        let query_pool = pool.clone();
        let mut query = tokio::spawn(async move {
            interact_table_query(&query_pool, &token, move |conn| {
                conn.query_row("SELECT 1", [], |row| row.get::<_, i64>(0))
                    .map_err(|e| e.to_string())?;
                worker_token.cancel();
                // 让异步端在两条 SQL 之间调用 interrupt；后续 SQL 仍须被 progress hook 中断。
                std::thread::sleep(Duration::from_millis(50));
                conn.query_row(
                    "WITH RECURSIVE nums(value) AS (
                        SELECT 1 UNION ALL SELECT value + 1 FROM nums WHERE value < 100000000
                     ) SELECT SUM(value) FROM nums",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .map_err(|e| e.to_string())
            })
            .await
        });
        let result = tokio::time::timeout(Duration::from_secs(1), &mut query).await;
        if result.is_err() {
            interrupt.interrupt();
            let _ = query.await;
        }
        assert!(
            matches!(result, Ok(Ok(Err(_)))),
            "阶段间取消也应停止后续 SQL: {result:?}"
        );
        drop(pool);
        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_table_count_cancellation_does_not_wait_for_pool_connection() {
        use crate::db::table_query::TableQueryRegistry;
        use std::time::Duration;

        let (pool, path) = single_connection_test_pool_with_schema().await;
        let held = pool.get().await.expect("hold only pool connection");
        let registry = TableQueryRegistry::default();
        let guard = registry.register("sqlite", Some("waiting")).unwrap();
        let query = query_table_count(&pool, "main", "users", None, &guard.cancellation);
        let cancel = async {
            tokio::task::yield_now().await;
            registry.cancel("sqlite", "waiting");
        };
        let result = tokio::time::timeout(Duration::from_millis(500), async {
            tokio::join!(query, cancel).0
        })
        .await;
        assert!(
            matches!(result, Ok(Err(_))),
            "取消不应等待连接归还: {result:?}"
        );
        drop(held);
        drop(pool);
        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_get_primary_keys_preserves_pk_order_and_blocks_no_pk_writes() {
        let (pool, path) = test_pool_with_schema().await;

        assert_eq!(
            get_primary_keys(&pool, "main", "users")
                .await
                .expect("users primary key"),
            vec!["id".to_string()]
        );
        assert_eq!(
            get_primary_keys(&pool, "main", "order_items")
                .await
                .expect("composite primary key"),
            vec!["order_id".to_string(), "item_id".to_string()]
        );
        assert!(get_primary_keys(&pool, "main", "no_pk")
            .await
            .expect("no pk table")
            .is_empty());

        let mut values = HashMap::new();
        values.insert("name".to_string(), JsonValue::String("orphan".to_string()));
        let err = insert_row(&pool, "main", "no_pk", values)
            .await
            .expect_err("no primary key tables cannot be edited");
        assert_eq!(err, "SQLite 表没有主键，无法安全定位要修改的行");

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_query_full_rows_supports_composite_primary_keys() {
        let (pool, path) = test_pool_with_schema().await;

        insert_row(
            &pool,
            "main",
            "order_items",
            HashMap::from([
                ("order_id".to_string(), serde_json::json!(10)),
                ("item_id".to_string(), serde_json::json!(1)),
                ("qty".to_string(), serde_json::json!(2)),
            ]),
        )
        .await
        .expect("insert first order item");
        insert_row(
            &pool,
            "main",
            "order_items",
            HashMap::from([
                ("order_id".to_string(), serde_json::json!(10)),
                ("item_id".to_string(), serde_json::json!(2)),
                ("qty".to_string(), serde_json::json!(5)),
            ]),
        )
        .await
        .expect("insert second order item");

        let result = query_full_rows_by_primary_keys(
            &pool,
            "main",
            "order_items",
            vec![
                HashMap::from([
                    ("order_id".to_string(), serde_json::json!(10)),
                    ("item_id".to_string(), serde_json::json!(1)),
                ]),
                HashMap::from([
                    ("order_id".to_string(), serde_json::json!(10)),
                    ("item_id".to_string(), serde_json::json!(2)),
                ]),
            ],
        )
        .await
        .expect("query composite primary key rows");

        assert_eq!(result.total, 2);
        let order_id_idx = result
            .columns
            .iter()
            .position(|column| column == "order_id")
            .expect("order_id column");
        let item_id_idx = result
            .columns
            .iter()
            .position(|column| column == "item_id")
            .expect("item_id column");
        let qty_idx = result
            .columns
            .iter()
            .position(|column| column == "qty")
            .expect("qty column");
        assert!(result.rows.iter().any(|row| {
            row[order_id_idx] == serde_json::json!(10)
                && row[item_id_idx] == serde_json::json!(1)
                && row[qty_idx] == serde_json::json!(2)
        }));
        assert!(result.rows.iter().any(|row| {
            row[order_id_idx] == serde_json::json!(10)
                && row[item_id_idx] == serde_json::json!(2)
                && row[qty_idx] == serde_json::json!(5)
        }));

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_crud_binds_params_and_uses_table_primary_keys() {
        let (pool, path) = test_pool_with_schema().await;

        let mut values = HashMap::new();
        values.insert("id".to_string(), serde_json::json!(3));
        values.insert("name".to_string(), JsonValue::String("Cara".to_string()));
        values.insert("age".to_string(), serde_json::json!(25));
        values.insert("active".to_string(), JsonValue::Bool(true));
        values.insert("profile".to_string(), serde_json::json!({"role": "admin"}));
        assert_eq!(
            insert_row(&pool, "main", "users", values)
                .await
                .expect("insert row"),
            1
        );

        let mut pk = HashMap::new();
        pk.insert("id".to_string(), serde_json::json!(3));
        let mut updates = HashMap::new();
        updates.insert("name".to_string(), JsonValue::String("Cora".to_string()));
        updates.insert("age".to_string(), JsonValue::Null);
        assert_eq!(
            update_row(&pool, "main", "users", pk, updates)
                .await
                .expect("update row"),
            1
        );

        let batch_rows = vec![
            SqliteRowUpdate {
                primary_keys: HashMap::from([("id".to_string(), serde_json::json!(1))]),
                updates: HashMap::from([(
                    "name".to_string(),
                    JsonValue::String("Alicia".to_string()),
                )]),
            },
            SqliteRowUpdate {
                primary_keys: HashMap::from([("id".to_string(), serde_json::json!(2))]),
                updates: HashMap::from([(
                    "name".to_string(),
                    JsonValue::String("Bobby".to_string()),
                )]),
            },
        ];
        assert_eq!(
            batch_update_rows(&pool, "main", "users", batch_rows)
                .await
                .expect("batch update rows"),
            2
        );

        let result = query_full_rows(
            &pool,
            "main",
            "users",
            "id",
            vec![serde_json::json!(1), serde_json::json!(3)],
        )
        .await
        .expect("query full rows");
        assert!(result.columns.iter().any(|column| column == "profile"));
        assert_eq!(result.total, 2);
        let id_idx = result
            .columns
            .iter()
            .position(|column| column == "id")
            .expect("id column");
        let name_idx = result
            .columns
            .iter()
            .position(|column| column == "name")
            .expect("name column");
        let profile_idx = result
            .columns
            .iter()
            .position(|column| column == "profile")
            .expect("profile column");
        assert!(result.rows.iter().any(|row| {
            row[id_idx] == serde_json::json!(1)
                && row[name_idx] == JsonValue::String("Alicia".to_string())
        }));
        assert!(result.rows.iter().any(|row| {
            row[id_idx] == serde_json::json!(3)
                && row[name_idx] == JsonValue::String("Cora".to_string())
                && row[profile_idx] == JsonValue::String("{\"role\":\"admin\"}".to_string())
        }));

        assert_eq!(
            delete_rows(
                &pool,
                "main",
                "users",
                vec![HashMap::from([("id".to_string(), serde_json::json!(2))])],
            )
            .await
            .expect("delete rows"),
            1
        );
        let remaining = query_table_count(
            &pool,
            "main",
            "users",
            None,
            &TableQueryCancellation::default(),
        )
        .await
        .expect("remaining count");
        assert_eq!(remaining, 2);

        let _ = fs::remove_file(path);
    }

    fn sqlite_batch_test_update(
        primary_keys: &[(&str, JsonValue)],
        updates: &[(&str, JsonValue)],
    ) -> SqliteRowUpdate {
        SqliteRowUpdate {
            primary_keys: primary_keys
                .iter()
                .map(|(column, value)| ((*column).to_string(), value.clone()))
                .collect(),
            updates: updates
                .iter()
                .map(|(column, value)| ((*column).to_string(), value.clone()))
                .collect(),
        }
    }

    async fn sqlite_batch_test_seed(pool: &Pool, sql: &str) {
        let sql = sql.to_string();
        pool.get()
            .await
            .expect("get sqlite connection")
            .interact(move |conn| conn.execute_batch(&sql))
            .await
            .expect("sqlite interact")
            .expect("seed batch update fixture");
    }

    async fn sqlite_batch_test_rows(pool: &Pool, sql: &str) -> Vec<Vec<JsonValue>> {
        run_sql_on_pool(pool, sql, true, Instant::now())
            .await
            .expect("query batch update result")
            .rows
            .expect("select rows")
    }

    #[tokio::test]
    async fn sqlite_batch_update_rejects_duplicate_locators_without_writes() {
        let (pool, path) = test_pool_with_schema().await;
        let rows = vec![
            sqlite_batch_test_update(
                &[("id", serde_json::json!(1))],
                &[("name", serde_json::json!("changed"))],
            ),
            sqlite_batch_test_update(
                &[("id", serde_json::json!(1))],
                &[("age", serde_json::json!(99))],
            ),
        ];

        let result = batch_update_rows(&pool, "main", "users", rows).await;
        assert!(result.is_err(), "duplicate locators must be rejected");
        assert_eq!(
            sqlite_batch_test_rows(&pool, "SELECT name, age FROM users WHERE id = 1").await,
            vec![vec![serde_json::json!("Alice"), serde_json::json!(30)]]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_distinguishes_integer_and_text_keys_without_affinity() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "CREATE TABLE flexible_keys (id BLOB PRIMARY KEY, value TEXT);
             INSERT INTO flexible_keys VALUES (1, 'integer'), ('1', 'text');",
        )
        .await;
        let rows = vec![
            sqlite_batch_test_update(
                &[("id", serde_json::json!(1))],
                &[("value", serde_json::json!("updated integer"))],
            ),
            sqlite_batch_test_update(
                &[("id", serde_json::json!("1"))],
                &[("value", serde_json::json!("updated text"))],
            ),
        ];

        assert_eq!(
            batch_update_rows(&pool, "main", "flexible_keys", rows)
                .await
                .expect("different stored key types identify different rows"),
            2
        );
        assert_eq!(
            sqlite_batch_test_rows(
                &pool,
                "SELECT typeof(id), value FROM flexible_keys ORDER BY typeof(id)",
            )
            .await,
            vec![
                vec![
                    serde_json::json!("integer"),
                    serde_json::json!("updated integer")
                ],
                vec![serde_json::json!("text"), serde_json::json!("updated text")],
            ]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_distinguishes_text_keys_after_embedded_nul() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "CREATE TABLE nul_keys (id TEXT PRIMARY KEY, value INTEGER);
             INSERT INTO nul_keys VALUES (CAST(X'610078' AS TEXT), 0), (CAST(X'610079' AS TEXT), 0);",
        )
        .await;
        let rows = vec![
            sqlite_batch_test_update(
                &[("id", serde_json::json!("a\u{0000}x"))],
                &[("value", serde_json::json!(1))],
            ),
            sqlite_batch_test_update(
                &[("id", serde_json::json!("a\u{0000}y"))],
                &[("value", serde_json::json!(2))],
            ),
        ];

        assert_eq!(
            batch_update_rows(&pool, "main", "nul_keys", rows)
                .await
                .expect("text key identities retain bytes after NUL"),
            2
        );
        assert_eq!(
            sqlite_batch_test_rows(&pool, "SELECT hex(id), value FROM nul_keys ORDER BY id").await,
            vec![
                vec![serde_json::json!("610078"), serde_json::json!(1)],
                vec![serde_json::json!("610079"), serde_json::json!(2)],
            ]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_rejects_affinity_equivalent_locators() {
        let (pool, path) = test_pool_with_schema().await;
        let rows = vec![
            sqlite_batch_test_update(
                &[("id", serde_json::json!(1))],
                &[("age", serde_json::json!(90))],
            ),
            sqlite_batch_test_update(
                &[("id", serde_json::json!("01"))],
                &[("age", serde_json::json!(99))],
            ),
        ];

        assert!(batch_update_rows(&pool, "main", "users", rows)
            .await
            .is_err());
        assert_eq!(
            sqlite_batch_test_rows(&pool, "SELECT age FROM users ORDER BY id").await,
            vec![vec![serde_json::json!(30)], vec![serde_json::json!(20)]]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_rejects_collation_equivalent_locators() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "CREATE TABLE case_keys (code TEXT PRIMARY KEY COLLATE NOCASE, value INTEGER);
             INSERT INTO case_keys VALUES ('Alpha', 0);",
        )
        .await;
        let rows = vec![
            sqlite_batch_test_update(
                &[("code", serde_json::json!("alpha"))],
                &[("value", serde_json::json!(1))],
            ),
            sqlite_batch_test_update(
                &[("code", serde_json::json!("ALPHA"))],
                &[("value", serde_json::json!(2))],
            ),
        ];

        assert!(batch_update_rows(&pool, "main", "case_keys", rows)
            .await
            .is_err());
        assert_eq!(
            sqlite_batch_test_rows(&pool, "SELECT code, value FROM case_keys").await,
            vec![vec![serde_json::json!("Alpha"), serde_json::json!(0)]]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_rejects_equivalent_locators_across_column_groups() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "CREATE TABLE case_keys (code TEXT PRIMARY KEY COLLATE NOCASE, value INTEGER, note TEXT);
             INSERT INTO case_keys VALUES ('Alpha', 0, 'original');",
        )
        .await;
        let rows = vec![
            sqlite_batch_test_update(
                &[("code", serde_json::json!("alpha"))],
                &[("value", serde_json::json!(1))],
            ),
            sqlite_batch_test_update(
                &[("code", serde_json::json!("ALPHA"))],
                &[("note", serde_json::json!("changed"))],
            ),
        ];

        assert!(batch_update_rows(&pool, "main", "case_keys", rows)
            .await
            .is_err());
        assert_eq!(
            sqlite_batch_test_rows(&pool, "SELECT value, note FROM case_keys").await,
            vec![vec![serde_json::json!(0), serde_json::json!("original")]]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_rejects_equivalent_locators_across_chunks() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "CREATE TABLE case_keys (code TEXT PRIMARY KEY COLLATE NOCASE, value INTEGER);
             WITH RECURSIVE ids(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM ids WHERE id < 130)
             INSERT INTO case_keys SELECT printf('key-%04d', id), 0 FROM ids;",
        )
        .await;
        let mut rows = (1..=130)
            .map(|id| {
                sqlite_batch_test_update(
                    &[("code", serde_json::json!(format!("key-{id:04}")))],
                    &[("value", serde_json::json!(id))],
                )
            })
            .collect::<Vec<_>>();
        rows.push(sqlite_batch_test_update(
            &[("code", serde_json::json!("KEY-0001"))],
            &[("value", serde_json::json!(999))],
        ));

        assert!(batch_update_rows(&pool, "main", "case_keys", rows)
            .await
            .is_err());
        assert_eq!(
            sqlite_batch_test_rows(&pool, "SELECT COUNT(*), SUM(value) FROM case_keys").await,
            vec![vec![serde_json::json!(130), serde_json::json!(0)]]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_rejects_missing_original_target_when_primary_keys_change() {
        let (pool, path) = test_pool_with_schema().await;
        let rows = vec![
            sqlite_batch_test_update(
                &[("id", serde_json::json!(1))],
                &[("id", serde_json::json!("09"))],
            ),
            sqlite_batch_test_update(
                &[("id", serde_json::json!(9))],
                &[("name", serde_json::json!("wrong target"))],
            ),
        ];

        assert!(batch_update_rows(&pool, "main", "users", rows)
            .await
            .is_err());
        assert_eq!(
            sqlite_batch_test_rows(&pool, "SELECT id, name FROM users ORDER BY id").await,
            vec![
                vec![serde_json::json!(1), serde_json::json!("Alice")],
                vec![serde_json::json!(2), serde_json::json!("Bob")],
            ]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_allows_unmatched_locators_without_primary_key_edits() {
        let (pool, path) = test_pool_with_schema().await;
        let rows = vec![sqlite_batch_test_update(
            &[("id", serde_json::json!(99))],
            &[("age", serde_json::json!(80))],
        )];

        assert_eq!(
            batch_update_rows(&pool, "main", "users", rows)
                .await
                .expect("missing rows are allowed without primary key edits"),
            0
        );
        assert_eq!(
            sqlite_batch_test_rows(&pool, "SELECT age FROM users ORDER BY id").await,
            vec![vec![serde_json::json!(30)], vec![serde_json::json!(20)]]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_matches_nullable_composite_primary_keys() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "CREATE TABLE nullable_keys (tenant INTEGER, code TEXT, value TEXT,
                PRIMARY KEY (tenant, code));
             INSERT INTO nullable_keys VALUES
                (NULL, 'a', 'first'), (NULL, 'b', 'second'), (7, 'a', 'untouched');",
        )
        .await;
        let rows = vec![
            sqlite_batch_test_update(
                &[
                    ("tenant", JsonValue::Null),
                    ("code", serde_json::json!("a")),
                ],
                &[("value", JsonValue::Null)],
            ),
            sqlite_batch_test_update(
                &[
                    ("tenant", JsonValue::Null),
                    ("code", serde_json::json!("b")),
                ],
                &[("value", serde_json::json!("updated"))],
            ),
        ];

        assert_eq!(
            batch_update_rows(&pool, "main", "nullable_keys", rows)
                .await
                .expect("update nullable composite keys"),
            2
        );
        assert_eq!(
            sqlite_batch_test_rows(
                &pool,
                "SELECT tenant, code, value FROM nullable_keys ORDER BY tenant, code",
            )
            .await,
            vec![
                vec![JsonValue::Null, serde_json::json!("a"), JsonValue::Null],
                vec![
                    JsonValue::Null,
                    serde_json::json!("b"),
                    serde_json::json!("updated")
                ],
                vec![
                    serde_json::json!(7),
                    serde_json::json!("a"),
                    serde_json::json!("untouched")
                ],
            ]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_rejects_equivalent_nullable_key_migration_without_writes() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "CREATE TABLE nullable_moves (tenant INTEGER, id INTEGER, value TEXT,
                PRIMARY KEY (tenant, id));
             INSERT INTO nullable_moves VALUES (NULL, 1, 'first'), (NULL, 2, 'second');",
        )
        .await;
        let rows = vec![
            sqlite_batch_test_update(
                &[("tenant", JsonValue::Null), ("id", serde_json::json!(1))],
                &[("id", serde_json::json!("02"))],
            ),
            sqlite_batch_test_update(
                &[("tenant", JsonValue::Null), ("id", serde_json::json!(2))],
                &[("value", serde_json::json!("changed second"))],
            ),
        ];

        assert!(batch_update_rows(&pool, "main", "nullable_moves", rows)
            .await
            .is_err());
        assert_eq!(
            sqlite_batch_test_rows(
                &pool,
                "SELECT tenant, id, value FROM nullable_moves ORDER BY id"
            )
            .await,
            vec![
                vec![
                    JsonValue::Null,
                    serde_json::json!(1),
                    serde_json::json!("first")
                ],
                vec![
                    JsonValue::Null,
                    serde_json::json!(2),
                    serde_json::json!("second")
                ],
            ]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_allows_independent_nullable_key_migrations() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "CREATE TABLE nullable_moves (tenant INTEGER, id INTEGER, value TEXT,
                PRIMARY KEY (tenant, id));
             INSERT INTO nullable_moves VALUES (NULL, 1, 'first'), (NULL, 2, 'second');",
        )
        .await;
        let rows = vec![
            sqlite_batch_test_update(
                &[("tenant", JsonValue::Null), ("id", serde_json::json!(1))],
                &[
                    ("id", serde_json::json!("03")),
                    ("value", serde_json::json!("changed first")),
                ],
            ),
            sqlite_batch_test_update(
                &[("tenant", JsonValue::Null), ("id", serde_json::json!(2))],
                &[
                    ("id", serde_json::json!("04")),
                    ("value", serde_json::json!("changed second")),
                ],
            ),
        ];

        assert_eq!(
            batch_update_rows(&pool, "main", "nullable_moves", rows)
                .await
                .expect("unoccupied destinations allow independent nullable key changes"),
            2
        );
        assert_eq!(
            sqlite_batch_test_rows(
                &pool,
                "SELECT tenant, id, value FROM nullable_moves ORDER BY id"
            )
            .await,
            vec![
                vec![
                    JsonValue::Null,
                    serde_json::json!(3),
                    serde_json::json!("changed first")
                ],
                vec![
                    JsonValue::Null,
                    serde_json::json!(4),
                    serde_json::json!("changed second")
                ],
            ]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_preserves_heterogeneous_columns_and_null_values() {
        let (pool, path) = test_pool_with_schema().await;
        let rows = vec![
            sqlite_batch_test_update(
                &[("id", serde_json::json!(1))],
                &[
                    ("name", serde_json::json!("O'Reilly")),
                    ("age", JsonValue::Null),
                ],
            ),
            sqlite_batch_test_update(
                &[("id", serde_json::json!(2))],
                &[("age", serde_json::json!(21))],
            ),
        ];

        assert_eq!(
            batch_update_rows(&pool, "main", "users", rows)
                .await
                .expect("update heterogeneous columns"),
            2
        );
        assert_eq!(
            sqlite_batch_test_rows(&pool, "SELECT id, name, age FROM users ORDER BY id").await,
            vec![
                vec![
                    serde_json::json!(1),
                    serde_json::json!("O'Reilly"),
                    JsonValue::Null
                ],
                vec![
                    serde_json::json!(2),
                    serde_json::json!("Bob"),
                    serde_json::json!(21)
                ],
            ]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_matches_complete_composite_primary_keys() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "INSERT INTO order_items VALUES (10, 1, 2), (10, 2, 5), (11, 1, 8);",
        )
        .await;
        let rows = vec![
            sqlite_batch_test_update(
                &[
                    ("order_id", serde_json::json!(10)),
                    ("item_id", serde_json::json!(1)),
                ],
                &[("qty", serde_json::json!(20))],
            ),
            sqlite_batch_test_update(
                &[
                    ("order_id", serde_json::json!(10)),
                    ("item_id", serde_json::json!(2)),
                ],
                &[("qty", serde_json::json!(50))],
            ),
        ];

        assert_eq!(
            batch_update_rows(&pool, "main", "order_items", rows)
                .await
                .expect("update composite primary keys"),
            2
        );
        assert_eq!(
            sqlite_batch_test_rows(
                &pool,
                "SELECT qty FROM order_items ORDER BY order_id, item_id"
            )
            .await,
            vec![
                vec![serde_json::json!(20)],
                vec![serde_json::json!(50)],
                vec![serde_json::json!(8)]
            ]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_handles_more_than_one_thousand_rows() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "CREATE TABLE batch_items (id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
             WITH RECURSIVE ids(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM ids WHERE id < 1100)
             INSERT INTO batch_items SELECT id, 0 FROM ids;",
        )
        .await;
        let rows = (1..=1100)
            .map(|id| {
                sqlite_batch_test_update(
                    &[("id", serde_json::json!(id))],
                    &[("value", serde_json::json!(id * 2))],
                )
            })
            .collect();

        assert_eq!(
            batch_update_rows(&pool, "main", "batch_items", rows)
                .await
                .expect("update across statement parameter and row limits"),
            1100
        );
        assert_eq!(
            sqlite_batch_test_rows(
                &pool,
                "SELECT COUNT(*), SUM(value), SUM(value != id * 2) FROM batch_items"
            )
            .await,
            vec![vec![
                serde_json::json!(1100),
                serde_json::json!(1211100),
                serde_json::json!(0)
            ]]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_rolls_back_prior_chunks_when_later_chunk_fails() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "CREATE TABLE batch_items (id INTEGER PRIMARY KEY, value INTEGER CHECK (value >= 0));
             WITH RECURSIVE ids(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM ids WHERE id < 300)
             INSERT INTO batch_items SELECT id, 0 FROM ids;",
        )
        .await;
        let rows = (1..=300)
            .map(|id| {
                sqlite_batch_test_update(
                    &[("id", serde_json::json!(id))],
                    &[("value", serde_json::json!(if id == 300 { -1 } else { id }))],
                )
            })
            .collect();

        let error = batch_update_rows(&pool, "main", "batch_items", rows)
            .await
            .expect_err("last chunk must fail its check constraint");
        assert!(error.contains("CHECK constraint failed"), "{error}");
        assert_eq!(
            sqlite_batch_test_rows(&pool, "SELECT COUNT(*), SUM(value != 0) FROM batch_items")
                .await,
            vec![vec![serde_json::json!(300), serde_json::json!(0)]]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_batch_update_changes_both_primary_key_columns_using_original_locator() {
        let (pool, path) = test_pool_with_schema().await;
        sqlite_batch_test_seed(
            &pool,
            "INSERT INTO order_items VALUES (10, 1, 2), (20, 2, 5), (30, 3, 8);",
        )
        .await;
        let rows = vec![
            sqlite_batch_test_update(
                &[
                    ("order_id", serde_json::json!(10)),
                    ("item_id", serde_json::json!(1)),
                ],
                &[
                    ("order_id", serde_json::json!(11)),
                    ("item_id", serde_json::json!(4)),
                    ("qty", serde_json::json!(20)),
                ],
            ),
            sqlite_batch_test_update(
                &[
                    ("order_id", serde_json::json!(20)),
                    ("item_id", serde_json::json!(2)),
                ],
                &[
                    ("order_id", serde_json::json!(21)),
                    ("item_id", serde_json::json!(5)),
                    ("qty", serde_json::json!(50)),
                ],
            ),
        ];

        assert_eq!(
            batch_update_rows(&pool, "main", "order_items", rows)
                .await
                .expect("update both primary key columns"),
            2
        );
        assert_eq!(
            sqlite_batch_test_rows(
                &pool,
                "SELECT order_id, item_id, qty FROM order_items ORDER BY order_id"
            )
            .await,
            vec![
                vec![
                    serde_json::json!(11),
                    serde_json::json!(4),
                    serde_json::json!(20)
                ],
                vec![
                    serde_json::json!(21),
                    serde_json::json!(5),
                    serde_json::json!(50)
                ],
                vec![
                    serde_json::json!(30),
                    serde_json::json!(3),
                    serde_json::json!(8)
                ],
            ]
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_table_and_column_ddl_supports_safe_subset() {
        let (pool, path) = test_pool_with_schema().await;

        let request = CreateTableRequest {
            table_name: "ddl_users".to_string(),
            columns: vec![
                CreateTableColumnDef {
                    name: "id".to_string(),
                    column_type: "INTEGER".to_string(),
                    nullable: false,
                    default_value: None,
                    extra: "auto_increment".to_string(),
                    comment: "ignored".to_string(),
                },
                CreateTableColumnDef {
                    name: "name".to_string(),
                    column_type: "TEXT".to_string(),
                    nullable: false,
                    default_value: Some("anon".to_string()),
                    extra: "".to_string(),
                    comment: "".to_string(),
                },
                CreateTableColumnDef {
                    name: "age".to_string(),
                    column_type: "INTEGER".to_string(),
                    nullable: true,
                    default_value: None,
                    extra: "".to_string(),
                    comment: "".to_string(),
                },
            ],
            primary_keys: vec!["id".to_string()],
            engine: "InnoDB".to_string(),
            order_by: None,
            comment: "ignored".to_string(),
        };
        create_table(&pool, "main", &request)
            .await
            .expect("create table");
        assert_eq!(
            get_primary_keys(&pool, "main", "ddl_users")
                .await
                .expect("created table pk"),
            vec!["id".to_string()]
        );

        add_column(
            &pool,
            "main",
            "ddl_users",
            &AddColumnRequest {
                name: "email".to_string(),
                column_type: "TEXT".to_string(),
                nullable: true,
                default_value: None,
                extra: "ON UPDATE CURRENT_TIMESTAMP".to_string(),
                comment: "ignored".to_string(),
                after_column: Some("name".to_string()),
            },
        )
        .await
        .expect("add column");
        let cols = get_table_structure(&pool, "main", "ddl_users")
            .await
            .expect("columns after add");
        assert!(cols.iter().any(|column| column.name == "email"));

        drop_column(&pool, "main", "ddl_users", "age")
            .await
            .expect("drop column");
        let cols = get_table_structure(&pool, "main", "ddl_users")
            .await
            .expect("columns after drop");
        assert!(!cols.iter().any(|column| column.name == "age"));

        rename_table(&pool, "main", "ddl_users", "ddl_people")
            .await
            .expect("rename table");
        truncate_table(&pool, "main", "ddl_people")
            .await
            .expect("truncate table");
        drop_table(&pool, "main", "ddl_people")
            .await
            .expect("drop table");

        let mut bad_request = request.clone();
        bad_request.table_name = "bad_defaults".to_string();
        bad_request.columns[1].default_value = Some("1; DROP TABLE users".to_string());
        let err = create_table(&pool, "main", &bad_request)
            .await
            .expect_err("unsafe default rejected");
        assert_eq!(err, "SQLite 默认值包含非法字符");

        let err = drop_table(&pool, "main", "adult_users")
            .await
            .expect_err("table operation on view rejected");
        assert_eq!(err, "SQLite 视图不支持该表操作");

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_run_sql_returns_select_rows_and_columns() {
        let (pool, path) = test_pool_with_schema().await;

        let result = run_sql_on_pool(
            &pool,
            "SELECT id, name FROM users ORDER BY id",
            false,
            Instant::now(),
        )
        .await
        .expect("run select");

        assert_eq!(result.result_type, "select");
        assert_eq!(
            result.columns.as_deref(),
            Some(&["id".to_string(), "name".to_string()][..])
        );
        assert_eq!(result.rows.as_ref().expect("rows").len(), 2);
        assert_eq!(result.affected_rows, None);

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_run_sql_returns_affected_rows_for_modify_statement() {
        let (pool, path) = test_pool_with_schema().await;

        let result = run_sql_on_pool(
            &pool,
            "INSERT INTO users (id, name) VALUES (3, 'Cara')",
            false,
            Instant::now(),
        )
        .await
        .expect("run insert");

        assert_eq!(result.result_type, "modify");
        assert_eq!(result.columns, None);
        assert_eq!(result.rows, None);
        assert_eq!(result.affected_rows, Some(1));

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_run_sql_enforces_read_only_sql_allowlist() {
        let (pool, path) = test_pool_with_schema().await;

        let pragma = run_sql_on_pool(&pool, "PRAGMA table_info(users)", true, Instant::now())
            .await
            .expect("readonly pragma");
        assert_eq!(pragma.result_type, "select");

        let err = run_sql_on_pool(
            &pool,
            "INSERT INTO users (id, name) VALUES (4, 'Dora')",
            true,
            Instant::now(),
        )
        .await
        .expect_err("readonly insert rejected");
        assert!(err.contains("只读模式"));

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_run_sql_rejects_select_results_over_row_limit() {
        let (pool, path) = test_pool_with_schema().await;

        let err = run_sql_on_pool(
            &pool,
            "WITH RECURSIVE cnt(x) AS (
                SELECT 1
                UNION ALL
                SELECT x + 1 FROM cnt WHERE x < 100001
            )
            SELECT x FROM cnt",
            false,
            Instant::now(),
        )
        .await
        .expect_err("row limit exceeded");

        assert_eq!(
            err,
            "查询结果超过最大行数 100000，请限制返回行数或缩小范围后重试"
        );

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_run_sql_rejects_select_results_over_byte_limit() {
        let (pool, path) = test_pool_with_schema().await;

        let err = run_sql_on_pool(
            &pool,
            "SELECT hex(zeroblob(16777217)) AS payload",
            false,
            Instant::now(),
        )
        .await
        .expect_err("byte limit exceeded");

        assert_eq!(err, crate::db::result_budget::result_bytes_exceeded());

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_completion_metadata_lists_databases_only_without_selection() {
        let (pool, path) = test_pool_with_schema().await;

        let metadata = get_sql_completion_metadata(&pool, None)
            .await
            .expect("completion metadata");

        assert_eq!(metadata.databases, vec!["main"]);
        assert!(metadata.tables.is_empty());
        assert!(metadata.columns.is_empty());

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_completion_metadata_uses_batch_schema_query_for_tables_and_columns() {
        let (pool, path) = test_pool_with_schema().await;

        let metadata = get_sql_completion_metadata(&pool, Some("main".to_string()))
            .await
            .expect("completion metadata");

        assert_eq!(metadata.databases, vec!["main"]);
        assert!(metadata.tables.iter().any(|table| table.name == "users"));
        assert!(metadata
            .tables
            .iter()
            .any(|table| table.name == "adult_users"));
        assert!(metadata.columns.iter().any(|column| {
            column.table == "users"
                && column.name == "name"
                && column.data_type.as_deref() == Some("TEXT")
        }));

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_session_info_maps_local_connection_fields() {
        let (pool, path) = test_pool_with_schema().await;

        let info = get_session_info(&pool, None, None, true)
            .await
            .expect("session info");

        assert!(!info.version.is_empty());
        assert_eq!(info.hostname, "local");
        assert!(info.server_read_only);
        assert_eq!(info.max_execution_time_ms, 0);
        assert_eq!(info.time_zone, "local");
        assert_eq!(info.database.as_deref(), Some("main"));
        assert_eq!(info.connection_id, 0);
        assert!(!info.grant_write_capable);

        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn sqlite_explain_uses_query_plan_and_rejects_analyze() {
        let (pool, path) = test_pool_with_schema().await;

        let result = explain_sql_on_pool(
            &pool,
            "SELECT * FROM users WHERE id = 1",
            false,
            Instant::now(),
        )
        .await
        .expect("explain query plan");

        assert_eq!(result.result_type, "select");
        assert_eq!(
            result.columns.as_deref(),
            Some(
                &[
                    "id".to_string(),
                    "parent".to_string(),
                    "notused".to_string(),
                    "detail".to_string(),
                ][..]
            )
        );
        assert!(result.rows.as_ref().is_some_and(|rows| !rows.is_empty()));

        let err = explain_sql_on_pool(
            &pool,
            "SELECT * FROM users WHERE id = 1",
            true,
            Instant::now(),
        )
        .await
        .expect_err("analyze rejected");
        assert_eq!(err, "SQLite 暂不支持 EXPLAIN ANALYZE");

        let _ = fs::remove_file(path);
    }

    #[test]
    fn sqlite_value_to_json_preserves_large_integers_and_binary_display() {
        assert_eq!(
            sqlite_value_to_json(&SqliteValue::Integer(9_007_199_254_740_992)),
            JsonValue::String("9007199254740992".to_string())
        );
        assert_eq!(
            sqlite_value_to_json(&SqliteValue::Blob(vec![1, 2, 3, 4])),
            JsonValue::String("[binary 4 bytes]".to_string())
        );
    }
}
