import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  render,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import * as api from "../services/tauriCommands";
import { formatBytes } from "../utils/formatBytes";
import { DatabaseOverview } from "../components/database/DatabaseOverview";
import {
  DEFAULT_TABLE_LIST_COLUMN_WIDTHS,
  getTableListCellText,
  resolveTableListColumnWidth,
} from "../utils/databaseOverviewUtils";
import type { SessionInfo, TableInfo } from "../types";
import { useDatabaseStore } from "../stores/databaseStore";
import { useConnectionStore } from "../stores/connectionStore";
import { useFavoriteStore } from "../stores/favoriteStore";
import { useSettingsStore } from "../stores/settingsStore";
import { LIST_TABLE_IDS } from "../utils/listTableColumns";
import { save } from "@tauri-apps/plugin-dialog";

vi.mock("../services/tauriCommands", () => ({
  executeSql: vi.fn(),
  getSessionInfoCached: vi.fn(),
  exportDatabaseToFile: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));

const mockTables: TableInfo[] = [
  {
    name: "users",
    table_type: "BASE TABLE",
    engine: "InnoDB",
    rows: 100,
    data_length: 65536,
    index_length: 16384,
    comment: "用户表",
  },
];

describe("TableInfo.index_length", () => {
  it("应包含索引容量字段", () => {
    const table: TableInfo = {
      name: "users",
      table_type: "TABLE",
      engine: "InnoDB",
      rows: 100,
      data_length: 65536,
      index_length: 16384,
      comment: "",
    };
    expect(table.index_length).toBe(16384);
  });
});

describe("formatBytes re-export", () => {
  it("表列表尺寸文本与 formatBytes 使用同一实现", () => {
    const record = {
      name: "users",
      table_type: "TABLE",
      data_length: 1024,
    } as TableInfo;
    expect(getTableListCellText(record, "data_length")).toBe(formatBytes(1024));
  });
});

describe("resolveTableListColumnWidth", () => {
  it("无持久化值时使用默认列宽", () => {
    expect(resolveTableListColumnWidth("name", {})).toBe(
      DEFAULT_TABLE_LIST_COLUMN_WIDTHS.name
    );
  });

  it("持久化值优先于默认列宽", () => {
    expect(resolveTableListColumnWidth("name", { name: 320 })).toBe(320);
  });
});

describe("DatabaseOverview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useFavoriteStore.setState({ favorites: [] });
    vi.mocked(api.executeSql).mockResolvedValue({
      result_type: "select",
      columns: ["ro", "sro"],
      rows: [[0, 0]],
      affected_rows: null,
      message: "",
      execution_time_ms: 0,
    });
    vi.mocked(api.getSessionInfoCached).mockResolvedValue({
      version: "8.0.30",
      hostname: "db-host",
      server_read_only: false,
      grant_write_capable: true,
      max_execution_time_ms: 1000,
      time_zone: "SYSTEM",
      database: "app_db",
      connection_id: 42,
    });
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

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (): CSSStyleDeclaration =>
        ({
          getPropertyValue: () => "",
        }) as unknown as CSSStyleDeclaration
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
          name: "测试",
          host: "localhost",
          port: 3306,
          username: "root",
        },
      },
    });
    useDatabaseStore.setState({
      selectedDatabase: "app_db",
      tables: { app_db: mockTables },
      treeLoading: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function useSqliteConnection(readOnly = false) {
    useConnectionStore.setState({
      activeConnection: {
        connId: "sqlite-1",
        config: {
          id: "sqlite-1",
          name: "SQLite 测试",
          database_type: "sqlite",
          sqlite_path: "/tmp/test.sqlite",
          host: "",
          port: 0,
          username: "",
          read_only: readOnly,
        },
      },
    });
    useDatabaseStore.setState({
      selectedDatabase: "main",
      tables: {
        main: [{ ...mockTables[0], engine: "SQLite", table_type: "TABLE" }],
      },
    });
  }

  it("表列表可打开会话信息，按当前连接和数据库加载最新数据", async () => {
    render(<DatabaseOverview />);
    expect(api.getSessionInfoCached).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "会话信息" }));

    expect(api.getSessionInfoCached).toHaveBeenCalledWith("conn-1", "app_db", {
      force: true,
    });
    expect(await screen.findByText("8.0.30")).toBeInTheDocument();
    expect(screen.getByText("db-host")).toBeInTheDocument();
    expect(screen.getByText("CONNECTION_ID()")).toBeInTheDocument();
    expect(screen.getByText("42")).toBeInTheDocument();
  });

  it("切换连接后加载新会话，并忽略旧连接尚未完成的响应", async () => {
    let resolvePrevious!: (info: SessionInfo) => void;
    vi.mocked(api.getSessionInfoCached).mockImplementationOnce(
      () => new Promise((resolve) => (resolvePrevious = resolve))
    );
    render(<DatabaseOverview />);
    fireEvent.click(screen.getByRole("button", { name: "会话信息" }));

    vi.mocked(api.getSessionInfoCached).mockResolvedValue({
      version: "3.45.0",
      hostname: "local",
      server_read_only: true,
      grant_write_capable: false,
      max_execution_time_ms: 0,
      time_zone: "local",
      database: "main",
      connection_id: 0,
    });
    act(() => useSqliteConnection(true));

    expect(api.getSessionInfoCached).toHaveBeenLastCalledWith(
      "sqlite-1",
      "main",
      { force: true }
    );
    expect(await screen.findByText("3.45.0")).toBeInTheDocument();
    expect(screen.getByText("sqlite_version()")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "会话信息" })).toBeEnabled();

    await act(async () => {
      resolvePrevious({
        version: "8.0.30",
        hostname: "old-host",
        server_read_only: false,
        grant_write_capable: true,
        max_execution_time_ms: 0,
        time_zone: "SYSTEM",
        database: "app_db",
        connection_id: 42,
      });
    });
    expect(screen.getByText("3.45.0")).toBeInTheDocument();
    expect(screen.queryByText("8.0.30")).not.toBeInTheDocument();
  });

  it("PostgreSQL 可在 schema 概览添加和取消收藏，保留其它 schema 同名表", () => {
    useConnectionStore.setState({
      activeConnection: {
        connId: "pg-1",
        config: {
          id: "pg-profile",
          name: "PG",
          host: "localhost",
          port: 5432,
          username: "postgres",
          database_type: "postgres",
          database: "appdb",
        },
      },
    });
    useDatabaseStore.setState({
      selectedDatabase: "public",
      tables: { public: [{ ...mockTables[0], engine: "PostgreSQL" }] },
    });
    useFavoriteStore.setState({
      favorites: [
        { connectionId: "pg-profile", database: "audit", table: "users" },
      ],
    });
    render(<DatabaseOverview />);
    fireEvent.click(screen.getByRole("button", { name: "收藏 public.users" }));
    expect(useFavoriteStore.getState().favorites).toEqual([
      { connectionId: "pg-profile", database: "audit", table: "users" },
      { connectionId: "pg-profile", database: "public", table: "users" },
    ]);
    fireEvent.click(
      screen.getByRole("button", { name: "取消收藏 public.users" })
    );
    expect(useFavoriteStore.getState().favorites).toEqual([
      { connectionId: "pg-profile", database: "audit", table: "users" },
    ]);
  });

  it("SQLite 概览确认清空后执行清空操作，不发送实例探测 SQL", async () => {
    useSqliteConnection();
    vi.mocked(api.executeSql).mockRejectedValue(
      new Error('unrecognized token: "@"')
    );
    const truncateSpy = vi
      .spyOn(useDatabaseStore.getState(), "truncateTable")
      .mockResolvedValue();
    render(<DatabaseOverview />);

    fireEvent.click(screen.getByRole("button", { name: "清空表 users" }));
    fireEvent.click(await screen.findByRole("button", { name: "清 空" }));

    await waitFor(() => {
      expect(truncateSpy).toHaveBeenCalledWith("sqlite-1", "main", "users");
    });
    expect(api.executeSql).not.toHaveBeenCalled();
    expect(await screen.findByText('表 "users" 已清空')).toBeInTheDocument();
  });

  it("清空前探测失败时显示错误且不执行清空", async () => {
    const truncateSpy = vi
      .spyOn(useDatabaseStore.getState(), "truncateTable")
      .mockResolvedValue();
    render(<DatabaseOverview />);
    await waitFor(() => expect(api.executeSql).toHaveBeenCalledTimes(1));
    vi.mocked(api.executeSql).mockRejectedValue(new Error("连接已断开"));

    fireEvent.click(screen.getByRole("button", { name: "清空表 users" }));
    fireEvent.click(await screen.findByRole("button", { name: "清 空" }));

    expect(await screen.findByText(/连接已断开/)).toBeInTheDocument();
    expect(truncateSpy).not.toHaveBeenCalled();
  });

  it("SQLite 只读连接禁用清空和导入入口", () => {
    useSqliteConnection(true);
    render(<DatabaseOverview />);

    expect(screen.getByRole("button", { name: "清空表 users" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "导入 SQL 文件" })
    ).toBeDisabled();
  });

  it("从只读连接的表操作导出所选表，保存取消时不发起导出", async () => {
    useSqliteConnection(true);
    useDatabaseStore.setState({
      tables: {
        main: [
          ...mockTables,
          { ...mockTables[0], name: "users_view", table_type: "VIEW" },
        ],
      },
    });
    vi.mocked(save)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("/tmp/users.sql");
    vi.mocked(api.exportDatabaseToFile).mockResolvedValue({
      tables_exported: 1,
      views_exported: 0,
      triggers_exported: 0,
      events_exported: 0,
      insert_rows: 2,
      elapsed_ms: 10,
      file_path: "/tmp/users.sql",
    });

    render(<DatabaseOverview />);
    expect(
      screen.queryByRole("button", { name: "导出表 users_view 为 SQL" })
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "导出表 users 为 SQL" })
    );
    expect(screen.getByRole("dialog")).toHaveTextContent("导出表「users」");
    const includeData = screen.getByRole("checkbox", {
      name: /同时导出表数据/,
    });
    expect(includeData).not.toBeChecked();
    fireEvent.click(includeData);
    const limit = screen.getByRole("spinbutton", { name: "最多导出行数" });
    fireEvent.change(limit, { target: { value: "25" } });
    fireEvent.blur(limit);
    const saveButton = screen.getByRole("button", { name: "选择保存路径" });
    await act(async () => fireEvent.click(saveButton));
    expect(api.exportDatabaseToFile).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith({
      defaultPath: "users.sql",
      filters: [{ name: "SQL", extensions: ["sql"] }],
    });
    fireEvent.click(saveButton);
    await waitFor(() => {
      expect(api.exportDatabaseToFile).toHaveBeenCalledWith(
        "sqlite-1",
        "main",
        "/tmp/users.sql",
        true,
        25,
        undefined,
        "users"
      );
    });
  });

  it("拖动表头手柄应更新持久化列宽", () => {
    const { container } = render(<DatabaseOverview />);
    const handle = container.querySelector(
      ".database-table-list .resizable-table-header-handle"
    ) as HTMLElement;
    expect(handle).toBeTruthy();

    fireEvent.mouseDown(handle, { clientX: 100 });
    fireEvent.mouseMove(document, { clientX: 160 });
    fireEvent.mouseUp(document);

    const stored =
      useSettingsStore.getState().listTableSettings[
        LIST_TABLE_IDS.DATABASE_TABLE_LIST
      ]?.columnWidths ?? {};
    const resizedKey = Object.keys(stored)[0];
    expect(resizedKey).toBeTruthy();
    expect(stored[resizedKey!]).toBeGreaterThan(
      DEFAULT_TABLE_LIST_COLUMN_WIDTHS[resizedKey!] ?? 0
    );
  });

  it("表头列顺序拖拽手柄应存在", () => {
    const { container } = render(<DatabaseOverview />);
    const dragHandles = container.querySelectorAll(
      ".database-table-list .resizable-table-header-drag"
    );
    expect(dragHandles.length).toBeGreaterThan(0);
  });

  it("表名列应启用省略显示", () => {
    render(<DatabaseOverview />);

    const nameCell = screen.getByText("users").closest(".ant-table-cell");
    expect(nameCell).not.toBeNull();
    expect(nameCell).toHaveClass("ant-table-cell-ellipsis");
  });

  it("双击表头边缘应触发自适应列宽", () => {
    const { container } = render(<DatabaseOverview />);
    const handle = container.querySelector(
      ".database-table-list .resizable-table-header-handle"
    ) as HTMLElement;
    expect(handle).toBeTruthy();

    fireEvent.doubleClick(handle);

    const stored =
      useSettingsStore.getState().listTableSettings[
        LIST_TABLE_IDS.DATABASE_TABLE_LIST
      ]?.columnWidths ?? {};
    expect(Object.keys(stored).length).toBeGreaterThan(0);
  });

  it("PostgreSQL（阶段五）schema 概览展示例程 tab，但不展示 MySQL 独有的事件 tab", () => {
    useConnectionStore.setState({
      activeConnection: {
        connId: "pg-1",
        config: {
          id: "pg-1",
          name: "PostgreSQL",
          host: "localhost",
          port: 5432,
          username: "postgres",
          database_type: "postgres",
        },
      },
    });
    useDatabaseStore.setState({
      selectedDatabase: "public",
      tables: {
        public: [
          {
            ...mockTables[0],
            engine: "PostgreSQL",
            table_type: "TABLE",
          },
        ],
      },
      treeLoading: false,
    });

    render(<DatabaseOverview />);

    expect(screen.getByRole("tab", { name: /表/ })).toBeInTheDocument();
    // 阶段五：PostgreSQL 展示例程，但无定时事件等价物
    expect(screen.getByRole("tab", { name: /例程/ })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /事件/ })).not.toBeInTheDocument();
    // PostgreSQL 已支持新建表与 TRUNCATE
    expect(screen.getByText("新建表")).toBeInTheDocument();
    expect(screen.getByLabelText("清空表 users")).toBeInTheDocument();
  });
});
