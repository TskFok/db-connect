import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import App from "../App";
import { useConnectionStore } from "../stores/connectionStore";
import { emptyConnState, useDatabaseStore } from "../stores/databaseStore";
import { useSettingsStore } from "../stores/settingsStore";
import * as api from "../services/tauriCommands";
import type { TableInfo } from "../types";

vi.mock("../services/tauriCommands", () => ({
  listSavedConnections: vi.fn(),
  listTables: vi.fn(),
  executeSql: vi.fn(),
  getSessionInfoCached: vi.fn(),
  exportDatabaseToFile: vi.fn(),
}));

vi.mock("../components/connection/ConnectionList", () => ({
  ConnectionList: () => null,
}));
vi.mock("../components/connection/ConnectionForm", () => ({
  ConnectionForm: () => null,
}));
vi.mock("../components/database/DatabaseTree", () => ({
  DatabaseTree: () => null,
}));
vi.mock("../components/table/TableContent", () => ({
  TableContent: () => <div data-testid="table-content">表内容页</div>,
}));
vi.mock("../components/sql/SqlEditorLazy", () => ({
  SqlEditor: () => <div data-testid="sql-editor">SQL 编辑器</div>,
}));
vi.mock("../components/common/ProjectIntroTrigger", () => ({
  ProjectIntroTrigger: () => null,
}));
vi.mock("../components/common/ThemeToggle", () => ({
  ThemeToggle: () => null,
}));
vi.mock("../components/common/IdleTimeoutSetting", () => ({
  IdleTimeoutSetting: () => null,
}));
vi.mock("../components/common/WindowLaunchSetting", () => ({
  WindowLaunchSetting: () => null,
}));

const sampleTables: TableInfo[] = [
  {
    name: "users",
    table_type: "BASE TABLE",
    engine: "InnoDB",
    rows: 100,
    data_length: 16384,
    index_length: 4096,
    comment: "用户表",
  },
  {
    name: "orders",
    table_type: "BASE TABLE",
    engine: "InnoDB",
    rows: 50,
    data_length: 8192,
    index_length: 2048,
    comment: "订单表",
  },
];

describe("关闭最后一个标签页展示数据表列表", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (!window.matchMedia) {
      vi.stubGlobal("matchMedia", () => ({
        matches: false,
        media: "",
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    }
    vi.mocked(api.listSavedConnections).mockResolvedValue([]);
    vi.mocked(api.listTables).mockResolvedValue(sampleTables);
    vi.mocked(api.executeSql).mockResolvedValue({
      result_type: "select",
      columns: ["ro", "sro"],
      rows: [[0, 0]],
      affected_rows: null,
      message: "",
      execution_time_ms: 0,
    });

    useSettingsStore.setState({
      listTableSettings: {},
      sidebarWidth: 280,
      idleTimeoutMinutes: 15,
    });
    const connection = {
      connId: "conn-1",
      config: {
        id: "conn-1",
        name: "本地开发库",
        host: "localhost",
        port: 3306,
        username: "root",
        database_type: "mysql" as const,
      },
    };
    useConnectionStore.setState({
      activeConnection: connection,
      activeConnId: "conn-1",
      activeConnections: { "conn-1": connection },
      showConnectionForm: false,
      loading: false,
      error: null,
    });
    useDatabaseStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("关闭最后一个数据表标签页后，页面直接展示该数据库的数据表列表", async () => {
    const connState = {
      ...emptyConnState(),
      databases: ["app_db"],
      tables: { app_db: sampleTables },
      openTabs: [
        { type: "table" as const, database: "app_db", table: "users" },
      ],
      openTables: [{ database: "app_db", table: "users" }],
      activeTabIndex: 0,
      activeTableTabIndex: 0,
      tableInfos: { "app_db|users": sampleTables[0] },
      selectedDatabase: "app_db",
      selectedTable: "users",
      viewMode: "tab" as const,
    };
    useDatabaseStore.setState({
      activeConnId: "conn-1",
      connectionStates: { "conn-1": connState },
      databases: connState.databases,
      tables: connState.tables,
      openTabs: connState.openTabs,
      openTables: connState.openTables,
      activeTabIndex: 0,
      tableInfos: connState.tableInfos,
      selectedDatabase: "app_db",
      selectedTable: "users",
      viewMode: "tab",
    });

    render(<App />);
    expect(screen.getByTestId("table-content")).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("关闭"));

    expect(screen.queryByTestId("table-content")).not.toBeInTheDocument();
    expect(await screen.findByText("orders")).toBeInTheDocument();
    expect(screen.getByText("users")).toBeInTheDocument();
    expect(screen.queryByText(/已连接到 本地开发库/)).not.toBeInTheDocument();
  });

  it("关闭最后一个 SQL 标签页且目标库表列表尚未缓存时，自动加载并展示数据表列表", async () => {
    const connState = {
      ...emptyConnState(),
      databases: ["information_schema", "app_db"],
      tables: {},
      openTabs: [{ type: "sql" as const, id: "sql-1" }],
      activeTabIndex: 0,
      selectedDatabase: null,
      selectedTable: null,
      viewMode: "tab" as const,
    };
    useDatabaseStore.setState({
      activeConnId: "conn-1",
      connectionStates: { "conn-1": connState },
      databases: connState.databases,
      tables: connState.tables,
      openTabs: connState.openTabs,
      activeTabIndex: 0,
      selectedDatabase: null,
      selectedTable: null,
      viewMode: "tab",
    });

    render(<App />);
    expect(screen.getByTestId("sql-editor")).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("关闭"));

    expect(screen.queryByTestId("sql-editor")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(api.listTables).toHaveBeenCalledWith("conn-1", "app_db");
    });
    expect(await screen.findByText("users")).toBeInTheDocument();
    expect(screen.getByText("orders")).toBeInTheDocument();
  });
});
