# AndroidFileSync MCP Server

讓本機的 AI agent（Claude Code、Antigravity 或任何支援 MCP 的客戶端）操控 AndroidFileSync 桌面 App：
瀏覽、改名（含批次）、建立資料夾、丟到垃圾桶／還原、複製、搬移，以及 Mac ↔ 手機傳檔。

另附一個 **skill**（`../skills/androidfilesync/`），教 agent 怎麼安全地用這些工具，見下方「安裝 skill」。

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

路徑都是手機上的絕對路徑（如 `/sdcard/Download/a.pdf`）。完整參數見 [`skills/androidfilesync/references/tools.md`](../skills/androidfilesync/references/tools.md)。

| 分類 | 工具 | 說明 |
| --- | --- | --- |
| 瀏覽 | `get_status` | App 是否在線、連線裝置、App 目前顯示的資料夾、選取數量 |
| | `list_files` | 列出資料夾內容（大小、日期），可用 glob 篩選、分頁 |
| | `open_folder` | 讓 App 視窗切到某個資料夾 |
| | `get_selection` | 取得使用者在 App 裡選取的項目 |
| 改名 | `rename_file` | 改一個檔案／資料夾的名稱（不移動位置） |
| | `batch_rename` | 依規則批次改名：find/replace（可用 regex）、副檔名、範本 `{name}{ext}{n}{date}{parent}`、大小寫。**預設只預覽**（`dry_run: true`） |
| 檔案操作 | `create_folder` | 建立資料夾 |
| | `move_to_trash` | 丟到 App 的垃圾桶（可還原；沒有永久刪除工具） |
| | `list_trash` / `restore_from_trash` | 列出垃圾桶、依 id 還原 |
| | `copy_items` / `move_items` | 在手機上複製／搬移 |
| 傳輸 | `download_to_mac` | 手機 → Mac（資料夾保留結構），進 App 的傳輸佇列 |
| | `upload_from_mac` | Mac → 手機，會先檢查空間 |
| | `get_transfer_status` | 傳輸進度 |

**安全設計**
- 不會覆蓋既有檔案。名稱衝突時 `on_conflict` 可選 `fail`（預設，什麼都不做）、`skip`、`keep_both`（存成 `name_copy`，僅複製／搬移）。
- 刪除只會進 App 的垃圾桶，可用 `restore_from_trash` 還原。
- 儲存空間根目錄（`/sdcard`、`/storage/emulated/0`）與 App 的垃圾桶資料夾不能被改名、搬移或丟垃圾桶。
- 複製／搬移不會動到使用者的剪貼簿，也不會跳出衝突對話框；衝突一律事先依 `on_conflict` 處理。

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

### 3. 安裝 skill（建議）

skill 告訴 agent 這些工具的正確用法：先 `get_status`、動手前先 `list_files`、批次改名先預覽再套用、刪除前先確認數量、失敗要如實回報。

- **Claude Code**：把資料夾放到個人 skills 目錄（所有專案可用）：
  ```bash
  mkdir -p ~/.claude/skills && cp -R /絕對路徑/AndroidFileSync/skills/androidfilesync ~/.claude/skills/
  ```
  或只給某個專案用：放到該專案的 `.claude/skills/androidfilesync/`。
- **Antigravity**：skill 採用通用的 Agent Skills 格式（`SKILL.md` + YAML frontmatter）。若你的 Antigravity 版本支援 Skills，把 `androidfilesync` 資料夾放進它的 skills 目錄；若不支援，可把 `SKILL.md` 的內容貼進一條 Rule（Customizations → Rules）。

### 其他 MCP 客戶端

任何支援 stdio 的客戶端都一樣：指令是 `node`，參數是 `src/index.js` 的絕對路徑。

## 環境變數（選用）

| 變數 | 用途 |
| --- | --- |
| `AFS_CONTROL_FILE` | 改用別的 discovery 檔案路徑 |
| `AFS_CONTROL_URL` + `AFS_CONTROL_TOKEN` | 直接指定端點與 token（測試用，會略過 discovery 檔） |

App 可以用 `defaults write com.santosh.AndroidFileSync1 mcpControlPort -int 47321` 固定 port；預設由系統挑選空閒 port。

## 常見錯誤

- **"... already exists ..." / "Already in ..."**：目的地已有同名項目，改用 `on_conflict: "skip"` 或 `"keep_both"`，或換名字。
- **"AndroidFileSync control is not available"**：App 沒開，或沒有勾選 Allow MCP Control。
- **"Cannot reach AndroidFileSync"**：App 已關閉但留下舊的 discovery 檔（例如當掉）。重開 App 即可。
- **"No Android device is connected"**：App 在跑，但手機沒連上。
- **"Upload needs X but only Y is free"**：手機空間不足，上傳一個都沒開始。

## 開發

```bash
npm test
```

測試會啟動一個模擬 App 控制端點的 HTTP server（內含一個迷你的手機檔案系統），用真正的 MCP client 走完整流程（含 stdio 啟動）；`batch_rename` 的規劃邏輯另有單元測試。

## 新增工具

1. 在 `Managers/ControlAPI.swift` 加請求／回應型別。
2. 在 `ContentView.swift` 最下方的 `registerControlHandlers()` 用 `bridge.register("POST", "/v1/...")` 註冊 handler，接到既有的 manager。
3. 在 `src/appClient.js` 加對應的請求，在 `src/server.js` 用 `registerTool` 註冊，並在 `test/mockApp.js` 補上模擬路由與測試。
4. 更新 `skills/androidfilesync/`（SKILL.md 與 references/tools.md）。
