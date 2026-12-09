import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { getAppVersion } from "../appVersion";
import { ProjectIntroModal } from "../components/common/ProjectIntroModal";

describe("ProjectIntroModal", () => {
  it("open 为 true 时显示对话框标题、版本号与核心段落", () => {
    render(<ProjectIntroModal open onClose={vi.fn()} />);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("功能介绍")).toBeInTheDocument();
    expect(screen.getByText(`v${getAppVersion()}`)).toBeInTheDocument();
    expect(
      screen.getByText(
        /DB Connect 是基于 Tauri 与 React 的跨平台数据库桌面客户端，支持 MySQL、PostgreSQL、SQLite、SQL Server 与 ClickHouse/
      )
    ).toBeInTheDocument();
    expect(screen.getByText("连接管理")).toBeInTheDocument();
    expect(screen.getByText("跨连接数据库对比")).toBeInTheDocument();
    expect(screen.getByText(/同类型已保存连接/)).toBeInTheDocument();
    expect(screen.getByText("SQL 编辑器")).toBeInTheDocument();
  });

  it("点击关闭区域时调用 onClose", () => {
    const onClose = vi.fn();
    render(<ProjectIntroModal open onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
