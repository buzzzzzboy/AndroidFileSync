# AndroidFileSync MCP Server

讓本機的 AI agent（Claude Code、Antigravity 或任何支援 MCP 的客戶端）操控 AndroidFileSync 桌面 App。
第一個工具是 **重新命名**（`rename_file`）手機上的檔案或資料夾。

## 架構

```
Claude Code / Antigravity
        │  MCP (stdio)
        ▼
mcp-server (Node)  ──HTTP + Bearer token──►  AndroidFileSync.app 內建控制端點 (127.0.0.1)
                                                    │  與 UI 共用同一套 FileActionManager
                                                    ▼
                                                 adb → Android 手機
```

- 動作經過 App 自己的 `FileActionManager`，和在 UI 按「Rename」是同一條路：同樣的檢查（名稱衝突、空名稱），完成後 App 的檔案列表會自動刷新。
- 控制端點只聽 `127.0.0.1`，每次啟動 App 都會產生新的隨機 token，寫在只有目前使用者能讀的檔案（權限 0600）：
  `~/Library/Application Support/AndroidFileSync/mcp-control.json`
- 帶 `Origin` header 的請求（瀏覽器）一律拒絕。
- **預設關閉**，要手動開啟。

## 工具

| 工具 | 說明 |
| --- | --- |
| `get_status` | App 是否在線、連線中的裝置（名稱、序號、USB/WiFi）、App 目前顯示的資料夾 |
| `rename_file` | `path`：手機上的絕對路徑（如 `/sdcard/Download/a.pdf`）；`new_name`：新名稱（不能含 `/`，不會移動位置）。目標名稱已存在時直接失敗，不覆蓋。 |

## 安裝

需要 Node.js 18 以上。

```bash
cd AndroidFileSync/mcp-server
npm install
```

### 1. 在 App 裡開啟控制

打開 AndroidFileSync，選單列 **AndroidFileSync → Allow MCP Control** 打勾。
（或用指令：`defaults write com.santosh.AndroidFileSync1 mcpControlEnabled -bool true`，再重開 App。）

### 2a. 接到 Claude Code

```bash
claude mcp add --scope user androidfilesync -- node /絕對路徑/AndroidFileSync/mcp-server/src/index.js
```

接著在 Claude Code 裡用 `/mcp` 確認 `androidfilesync` 已連上，就可以直接說：「把手機 Download 裡的 report.pdf 改名成 report-2026.pdf」。

### 2b. 接到 Antigravity

在 Agent 面板的 `…` 選單 → **MCP Servers** → **Manage MCP Servers** → **View raw config**，在 `mcp_config.json` 加入：

```json
{
  "mcpServers": {
    "androidfilesync": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/絕對路徑/AndroidFileSync/mcp-server/src/index.js"]
    }
  }
}
```

GUI 程式不一定讀得到 shell 的 `PATH`，所以 `command` 建議填 `which node` 印出的絕對路徑。

### 其他 MCP 客戶端

任何支援 stdio 的客戶端都一樣：指令是 `node`，參數是 `src/index.js` 的絕對路徑。

## 環境變數（選用）

| 變數 | 用途 |
| --- | --- |
| `AFS_CONTROL_FILE` | 改用別的 discovery 檔案路徑 |
| `AFS_CONTROL_URL` + `AFS_CONTROL_TOKEN` | 直接指定端點與 token（測試用，會略過 discovery 檔） |

App 可以用 `defaults write com.santosh.AndroidFileSync1 mcpControlPort -int 47321` 固定 port；預設由系統挑選空閒 port。

## 常見錯誤

- **"AndroidFileSync control is not available"**：App 沒開，或沒有勾選 Allow MCP Control。
- **"Cannot reach AndroidFileSync"**：App 已關閉但留下舊的 discovery 檔（例如當掉）。重開 App 即可。
- **"No Android device is connected"**：App 在跑，但手機沒連上。
- **"... already exists in this folder"**：同資料夾已有同名項目，換個名稱。

## 開發

```bash
npm test
```

測試會啟動一個模擬 App 控制端點的 HTTP server，用真正的 MCP client 走完整流程（含 stdio 啟動）。

## 新增工具

1. 在 `AndroidFileSync/AndroidFileSync/Managers/ControlServer.swift` 加路由，並在 `AppControlBridge` 加 handler。
2. 在 `ContentView.registerControlHandlers()` 把 handler 接到既有的 manager。
3. 在 `src/appClient.js` 加對應的請求，在 `src/server.js` 用 `registerTool` 註冊。
