import React from "react";
import ReactDOM from "react-dom/client";
import { ConfigProvider, theme } from "antd";
import zhCN from "antd/locale/zh_CN";
import App from "./App";
import { getRuntimeInfo } from "./services/tauriCommands";
import { useThemeStore, applyThemeToDOM } from "./stores/themeStore";
import {
  logStoredCrashBreadcrumbs,
  setRuntimeInfoBreadcrumb,
} from "./utils/crashBreadcrumbs";
import "./App.css";

// 初始化时同步 DOM 主题属性
applyThemeToDOM(useThemeStore.getState().mode);

// 全局禁用 macOS WebKit 自动大写/纠正：对所有动态创建的 input/textarea 强制设置属性
const observer = new MutationObserver((mutations) => {
  for (const m of mutations) {
    for (const node of m.addedNodes) {
      if (node instanceof HTMLElement) {
        const targets =
          node.tagName === "INPUT" || node.tagName === "TEXTAREA"
            ? [node]
            : node.querySelectorAll<HTMLElement>("input, textarea");
        for (const el of targets) {
          el.setAttribute("autocapitalize", "off");
          el.setAttribute("autocorrect", "off");
          el.setAttribute("spellcheck", "false");
        }
      }
    }
  }
});
observer.observe(document.body, { childList: true, subtree: true });

logStoredCrashBreadcrumbs();
void getRuntimeInfo()
  .then((runtimeInfo) => {
    setRuntimeInfoBreadcrumb(runtimeInfo);
  })
  .catch((error) => {
    console.warn("[crash-breadcrumbs] 获取运行时信息失败", error);
  });

function Root() {
  const mode = useThemeStore((s) => s.mode);
  const isDark = mode === "dark";

  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: isDark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: {
          colorPrimary: isDark ? "#7C89FF" : "#4B5BF5",
          colorPrimaryHover: isDark ? "#929DFF" : "#3C4CE6",
          colorSuccess: isDark ? "#3DD68C" : "#12A150",
          colorWarning: isDark ? "#E9A84C" : "#C2751A",
          colorInfo: isDark ? "#4CC3E0" : "#0E7490",
          colorBgLayout: isDark ? "#0B0E14" : "#EEF0F4",
          colorBgContainer: isDark ? "#141821" : "#FFFFFF",
          colorBgElevated: isDark ? "#1B212E" : "#FFFFFF",
          colorFillAlter: isDark ? "#171C26" : "#F7F8FA",
          colorFillTertiary: isDark ? "#1E2431" : "#F1F3F6",
          colorBorder: isDark ? "#252B38" : "#E4E7EC",
          colorBorderSecondary: isDark ? "#252B38" : "#E4E7EC",
          colorText: isDark ? "#ECEFF5" : "#10141C",
          colorTextSecondary: isDark ? "#A9B1C2" : "#4A5263",
          colorTextTertiary: isDark ? "#7A8496" : "#7C8598",
          controlItemBgActive: isDark ? "#1D2243" : "#EEF0FF",
          controlItemBgActiveHover: isDark ? "#262D57" : "#E3E7FF",
          controlItemBgHover: isDark ? "#1E2431" : "#F1F3F6",
          borderRadius: 6,
          borderRadiusLG: 8,
          borderRadiusSM: 5,
          fontSize: 13,
          fontFamily:
            '"Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, system-ui, sans-serif',
          fontFamilyCode:
            '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
        },
        components: {
          Table: {
            headerBg: isDark ? "#171C26" : "#F7F8FA",
            headerColor: isDark ? "#7A8496" : "#7C8598",
            borderColor: isDark ? "#252B38" : "#E4E7EC",
            rowHoverBg: isDark ? "#171C26" : "#F7F8FA",
            headerBorderRadius: 0,
            cellPaddingBlockSM: 8,
            cellPaddingInlineSM: 12,
          },
          Tabs: {
            cardBg: isDark ? "#171C26" : "#F7F8FA",
            itemColor: isDark ? "#A9B1C2" : "#4A5263",
            itemSelectedColor: isDark ? "#ECEFF5" : "#10141C",
            itemHoverColor: isDark ? "#ECEFF5" : "#10141C",
            inkBarColor: isDark ? "#7C89FF" : "#4B5BF5",
          },
          Tree: {
            nodeHoverBg: isDark ? "#1E2431" : "#F1F3F6",
            nodeSelectedBg: isDark ? "#1D2243" : "#EEF0FF",
            directoryNodeSelectedBg: isDark ? "#1D2243" : "#EEF0FF",
            titleHeight: 28,
          },
          Modal: {
            contentBg: isDark ? "#141821" : "#FFFFFF",
            headerBg: isDark ? "#141821" : "#FFFFFF",
          },
          Drawer: {
            colorBgElevated: isDark ? "#171C26" : "#F7F8FA",
          },
          Card: {
            colorBgContainer: isDark ? "#141821" : "#FFFFFF",
          },
        },
      }}
    >
      <App />
    </ConfigProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>
);
