import { describe, it, expect, beforeEach } from "vitest";
import {
  deriveSelectedFromOpenTabs,
  emptyConnState,
} from "../stores/databaseStoreState";
import { syncCurrentView } from "../stores/databaseStoreView";
import { useDatabaseStore } from "../stores/databaseStore";

describe("deriveSelectedFromOpenTabs / viewMode", () => {
  it("overview 模式保留树上选中的数据库，不因激活表标签覆盖 selectedTable", () => {
    const state = {
      ...emptyConnState(),
      viewMode: "overview" as const,
      selectedDatabase: "myapp",
      selectedTable: null,
      openTabs: [{ type: "table" as const, database: "myapp", table: "users" }],
      activeTabIndex: 0,
      tableInfos: {
        "myapp|users": {
          name: "users",
          table_type: "TABLE",
          engine: "InnoDB",
          rows: 1,
          data_length: 1,
          index_length: null,
          comment: "",
        },
      },
    };

    const derived = deriveSelectedFromOpenTabs(state);
    expect(derived.viewMode).toBe("overview");
    expect(derived.selectedDatabase).toBe("myapp");
    expect(derived.selectedTable).toBeNull();
    expect(derived.tableStructure).toBeNull();
  });

  it("tab 模式从表标签推导选中状态", () => {
    const structure = [
      {
        name: "id",
        column_type: "int",
        nullable: false,
        key: "PRI",
        default_value: null,
        extra: "",
        comment: "",
      },
    ];
    const state = {
      ...emptyConnState(),
      viewMode: "tab" as const,
      openTabs: [{ type: "table" as const, database: "myapp", table: "users" }],
      activeTabIndex: 0,
      tableStructures: { "myapp|users": structure },
      tableInfos: {
        "myapp|users": {
          name: "users",
          table_type: "TABLE",
          engine: "InnoDB",
          rows: 1,
          data_length: 1,
          index_length: null,
          comment: "",
        },
      },
    };

    const derived = deriveSelectedFromOpenTabs(state);
    expect(derived.viewMode).toBe("tab");
    expect(derived.selectedDatabase).toBe("myapp");
    expect(derived.selectedTable).toBe("users");
    expect(derived.tableStructure).toEqual(structure);
  });

  it("syncCurrentView 在 overview 下不会把 selectedTable 的 null 回退成旧值", () => {
    const state = {
      ...emptyConnState(),
      viewMode: "overview" as const,
      selectedDatabase: "myapp",
      selectedTable: null,
      openTabs: [{ type: "table" as const, database: "myapp", table: "users" }],
      activeTabIndex: 0,
    };

    const view = syncCurrentView(state);
    expect(view.viewMode).toBe("overview");
    expect(view.selectedDatabase).toBe("myapp");
    expect(view.selectedTable).toBeNull();
  });
});

describe("viewMode 与标签切换", () => {
  beforeEach(() => {
    useDatabaseStore.getState().reset();
    useDatabaseStore.getState().switchToConnection("conn-1");
  });

  it("从 overview 切换到表标签应进入 tab 模式并恢复表选中", () => {
    const tableInfo = {
      name: "users",
      table_type: "TABLE",
      engine: "InnoDB",
      rows: 1,
      data_length: 1,
      index_length: null,
      comment: "",
    };
    useDatabaseStore.setState({
      connectionStates: {
        "conn-1": {
          ...emptyConnState(),
          databases: ["myapp"],
          tables: { myapp: [tableInfo] },
          openTabs: [{ type: "table", database: "myapp", table: "users" }],
          activeTabIndex: 0,
          openTables: [{ database: "myapp", table: "users" }],
          tableInfos: { "myapp|users": tableInfo },
          selectedDatabase: "myapp",
          selectedTable: null,
          viewMode: "overview",
        },
      },
      selectedDatabase: "myapp",
      selectedTable: null,
      viewMode: "overview",
      openTabs: [{ type: "table", database: "myapp", table: "users" }],
      activeTabIndex: 0,
    });

    useDatabaseStore.getState().switchTab("conn-1", 0);
    const state = useDatabaseStore.getState();
    expect(state.viewMode).toBe("tab");
    expect(state.selectedDatabase).toBe("myapp");
    expect(state.selectedTable).toBe("users");
  });

  it("openSqlTab 应进入 tab 模式", () => {
    useDatabaseStore.getState().openSqlTab("conn-1", "SELECT 1");
    expect(useDatabaseStore.getState().viewMode).toBe("tab");
  });

  it("关闭最后一个表标签页时应切换至对应数据库的数据表列表（overview 模式）", () => {
    const tableInfo = {
      name: "users",
      table_type: "TABLE",
      engine: "InnoDB",
      rows: 10,
      data_length: 1024,
      index_length: null,
      comment: "",
    };
    useDatabaseStore.setState({
      connectionStates: {
        "conn-1": {
          ...emptyConnState(),
          databases: ["myapp", "other_db"],
          tables: { myapp: [tableInfo] },
          openTabs: [{ type: "table", database: "myapp", table: "users" }],
          activeTabIndex: 0,
          openTables: [{ database: "myapp", table: "users" }],
          activeTableTabIndex: 0,
          tableInfos: { "myapp|users": tableInfo },
          selectedDatabase: "myapp",
          selectedTable: "users",
          viewMode: "tab",
        },
      },
      databases: ["myapp", "other_db"],
      tables: { myapp: [tableInfo] },
      selectedDatabase: "myapp",
      selectedTable: "users",
      viewMode: "tab",
      openTabs: [{ type: "table", database: "myapp", table: "users" }],
      openTables: [{ database: "myapp", table: "users" }],
      activeTabIndex: 0,
    });

    useDatabaseStore.getState().closeTab("conn-1", 0);
    const state = useDatabaseStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.openTables).toEqual([]);
    expect(state.viewMode).toBe("overview");
    expect(state.selectedDatabase).toBe("myapp");
    expect(state.selectedTable).toBeNull();
    expect(state.tableStructure).toBeNull();
    expect(state.selectedTableInfo).toBeNull();
  });

  it("在 overview 模式下浏览其他库时关闭最后一个表标签页，应保留当前浏览的数据库", () => {
    useDatabaseStore.setState({
      connectionStates: {
        "conn-1": {
          ...emptyConnState(),
          databases: ["db_a", "db_b"],
          tables: { db_a: [], db_b: [] },
          openTabs: [{ type: "table", database: "db_a", table: "users" }],
          openTables: [{ database: "db_a", table: "users" }],
          activeTabIndex: 0,
          selectedDatabase: "db_b",
          selectedTable: null,
          viewMode: "overview",
        },
      },
      databases: ["db_a", "db_b"],
      tables: { db_a: [], db_b: [] },
      selectedDatabase: "db_b",
      selectedTable: null,
      viewMode: "overview",
      openTabs: [{ type: "table", database: "db_a", table: "users" }],
      openTables: [{ database: "db_a", table: "users" }],
      activeTabIndex: 0,
    });

    useDatabaseStore.getState().closeTab("conn-1", 0);
    const state = useDatabaseStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.openTables).toEqual([]);
    expect(state.viewMode).toBe("overview");
    expect(state.selectedDatabase).toBe("db_b");
    expect(state.selectedTable).toBeNull();
  });

  it("关闭表标签切到 SQL 标签后，再关闭最后一个 SQL 标签仍应回到原数据库表列表", () => {
    useDatabaseStore.setState({
      connectionStates: {
        "conn-1": {
          ...emptyConnState(),
          databases: ["myapp"],
          tables: { myapp: [] },
          openTabs: [
            { type: "table", database: "myapp", table: "users" },
            { type: "sql", id: "sql-1" },
          ],
          openTables: [{ database: "myapp", table: "users" }],
          activeTabIndex: 0,
          selectedDatabase: "myapp",
          selectedTable: "users",
          viewMode: "tab",
        },
      },
      databases: ["myapp"],
      tables: { myapp: [] },
      selectedDatabase: "myapp",
      selectedTable: "users",
      viewMode: "tab",
      openTabs: [
        { type: "table", database: "myapp", table: "users" },
        { type: "sql", id: "sql-1" },
      ],
      activeTabIndex: 0,
    });

    useDatabaseStore.getState().closeTab("conn-1", 0);
    expect(useDatabaseStore.getState().selectedDatabase).toBe("myapp");
    expect(useDatabaseStore.getState().viewMode).toBe("tab");

    useDatabaseStore.getState().closeTab("conn-1", 0);
    const state = useDatabaseStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.viewMode).toBe("overview");
    expect(state.selectedDatabase).toBe("myapp");
    expect(state.selectedTable).toBeNull();
  });

  it("未选中数据库时关闭最后一个 SQL 标签应回退至首个非系统数据库的数据表列表", () => {
    useDatabaseStore.setState({
      connectionStates: {
        "conn-1": {
          ...emptyConnState(),
          databases: ["information_schema", "mysql", "app_db"],
          tables: {},
          openTabs: [{ type: "sql", id: "sql-1" }],
          activeTabIndex: 0,
          selectedDatabase: null,
          selectedTable: null,
          viewMode: "tab",
        },
      },
      databases: ["information_schema", "mysql", "app_db"],
      tables: {},
      selectedDatabase: null,
      selectedTable: null,
      viewMode: "tab",
      openTabs: [{ type: "sql", id: "sql-1" }],
      activeTabIndex: 0,
    });

    useDatabaseStore.getState().closeTab("conn-1", 0);
    const state = useDatabaseStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.viewMode).toBe("overview");
    expect(state.selectedDatabase).toBe("app_db");
    expect(state.selectedTable).toBeNull();
  });

  it("连接下无任何数据库时关闭最后一个 SQL 标签应保持未选中状态", () => {
    useDatabaseStore.getState().openSqlTab("conn-1", "SELECT 1");
    useDatabaseStore.getState().closeTab("conn-1", 0);
    const state = useDatabaseStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.selectedDatabase).toBeNull();
    expect(state.viewMode).toBe("tab");
  });
});
