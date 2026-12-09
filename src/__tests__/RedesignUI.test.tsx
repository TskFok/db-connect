import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { CommandPalette } from "../components/common/CommandPalette";
import { DatabaseOverview } from "../components/database/DatabaseOverview";
import { useConnectionStore } from "../stores/connectionStore";
import { emptyConnState, useDatabaseStore } from "../stores/databaseStore";
import { useSettingsStore } from "../stores/settingsStore";
import * as api from "../services/tauriCommands";
import type { TableInfo } from "../types";

vi.mock("../services/tauriCommands", () => ({
  executeSql: vi.fn(),
  getSessionInfoCached: vi.fn(),
  exportDatabaseToFile: vi.fn(),
  getTableStructure: vi.fn(),
  listIndexes: vi.fn(),
  getTableDefinition: vi.fn(),
  listDatabases: vi.fn(),
  listTables: vi.fn(),
}));

const sampleTables: TableInfo[] = [
  {
    name: "accounts",
    table_type: "BASE TABLE",
    engine: "InnoDB",
    rows: 128,
    data_length: 16384,
    index_length: 8192,
    comment: "账户表",
  },
  {
    name: "active_users_view",
    table_type: "VIEW",
    engine: null,
    rows: null,
    data_length: null,
    index_length: null,
    comment: "活跃用户视图",
  },
];

describe("UI 重设计核心交互", () => {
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
    vi.mocked(api.executeSql).mockResolvedValue({
      result_type: "select",
      columns: ["ro", "sro"],
      rows: [[0, 0]],
      affected_rows: null,
      message: "",
      execution_time_ms: 0,
    });
    vi.mocked(api.getTableStructure).mockResolvedValue([
      {
        name: "id",
        column_type: "bigint unsigned",
        nullable: false,
        key: "PRI",
        default_value: null,
        extra: "auto_increment",
        comment: "主键",
      },
      {
        name: "email",
        column_type: "varchar(128)",
        nullable: true,
        key: "UNI",
        default_value: null,
        extra: "",
        comment: "邮箱",
      },
    ]);
    vi.mocked(api.listIndexes).mockResolvedValue([
      {
        name: "PRIMARY",
        unique: true,
        index_type: "BTREE",
        columns: [
          { column_name: "id", seq_in_index: 1, collation: "A", sub_part: null },
        ],
        is_primary: true,
        comment: "",
      },
    ]);
    vi.mocked(api.getTableDefinition).mockResolvedValue(
      "CREATE TABLE `accounts` (`id` bigint unsigned NOT NULL, PRIMARY KEY (`id`));"
    );

    useSettingsStore.setState({
      listTableSettings: {},
      sidebarWidth: 280,
      idleTimeoutMinutes: 15,
    });
    useConnectionStore.setState({
      activeConnection: {
        connId: "conn-1",
        config: {
          id: "conn-1",
          name: "localhost",
          host: "localhost",
          port: 3306,
          username: "root",
          database_type: "mysql",
        },
      },
      activeConnId: "conn-1",
      savedConnections: [],
    });
    useDatabaseStore.getState().reset();
    const state = {
      ...emptyConnState(),
      databases: ["app_db", "analytics"],
      tables: { app_db: sampleTables },
      selectedDatabase: "app_db",
      viewMode: "overview" as const,
    };
    useDatabaseStore.setState({
      activeConnId: "conn-1",
      connectionStates: { "conn-1": state },
      databases: state.databases,
      tables: state.tables,
      selectedDatabase: "app_db",
      viewMode: "overview",
      treeLoading: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("DatabaseOverview 支持类型筛选 chips（全部 / 表 / 视图）与行高密度切换", () => {
    const { container } = render(<DatabaseOverview />);

    expect(screen.getByText("accounts")).toBeInTheDocument();
    expect(screen.getByText("active_users_view")).toBeInTheDocument();

    // 仅筛选视图
    fireEvent.click(screen.getByRole("button", { name: "类型 视图" }));
    expect(screen.queryByText("accounts")).not.toBeInTheDocument();
    expect(screen.getByText("active_users_view")).toBeInTheDocument();

    // 仅筛选表
    fireEvent.click(screen.getByRole("button", { name: "类型 表" }));
    expect(screen.getByText("accounts")).toBeInTheDocument();
    expect(screen.queryByText("active_users_view")).not.toBeInTheDocument();

    // 切换紧凑密度
    fireEvent.click(screen.getByRole("button", { name: "紧凑行高" }));
    expect(container.querySelector(".density-compact")).not.toBeNull();
  });

  it("DatabaseOverview 右侧快速检查抽屉可加载字段、索引、DDL 与基本信息", async () => {
    render(<DatabaseOverview />);

    fireEvent.click(screen.getByRole("button", { name: "预览表 accounts 详情" }));

    expect(
      await screen.findByLabelText("对象详情预览")
    ).toBeInTheDocument();
    expect(await screen.findByText("bigint unsigned")).toBeInTheDocument();
    expect(screen.getByText("PRI")).toBeInTheDocument();

    // 切换到索引 tab
    fireEvent.click(screen.getByRole("button", { name: "索引" }));
    expect(await screen.findByText("PRIMARY")).toBeInTheDocument();
    expect(screen.getByText("BTREE")).toBeInTheDocument();

    // 切换到 DDL tab
    fireEvent.click(screen.getByRole("button", { name: "DDL" }));
    expect(
      await screen.findByText(/CREATE TABLE `accounts`/)
    ).toBeInTheDocument();

    // 切换到信息 tab
    fireEvent.click(screen.getByRole("button", { name: "信息" }));
    expect(screen.getByText("所属库")).toBeInTheDocument();

    // 关闭预览
    fireEvent.click(screen.getByRole("button", { name: "关闭对象预览" }));
    expect(screen.queryByLabelText("对象详情预览")).not.toBeInTheDocument();
  });

  it("CommandPalette 支持搜索表名跳转以及输入 SQL 直接执行", async () => {
    const onClose = vi.fn();
    const onOpenCompare = vi.fn();
    const onOpenDataSync = vi.fn();
    const onOpenDataTransfer = vi.fn();
    const onOpenShortcuts = vi.fn();
    const onSelectExplorer = vi.fn();

    render(
      <CommandPalette
        open
        onClose={onClose}
        onOpenCompare={onOpenCompare}
        onOpenDataSync={onOpenDataSync}
        onOpenDataTransfer={onOpenDataTransfer}
        onOpenShortcuts={onOpenShortcuts}
        onSelectExplorer={onSelectExplorer}
      />
    );

    const input = screen.getByLabelText("命令面板搜索");
    fireEvent.change(input, { target: { value: "accounts" } });
    expect(screen.getByText("accounts")).toBeInTheDocument();

    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useDatabaseStore.getState().selectedTable).toBe("accounts");

    // 测试直接输入 SQL 回车运行
    onClose.mockClear();
    fireEvent.change(input, { target: { value: "SELECT * FROM accounts" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    await waitFor(() => {
      const tabs = useDatabaseStore.getState().openTabs;
      expect(tabs.some((t) => t.type === "sql")).toBe(true);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
