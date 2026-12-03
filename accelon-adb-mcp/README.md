# accelon-adb-mcp

在 [accelon26](https://github.com/accelon/accelon26) 的 `.adb` 全文庫上做「列庫 / 目錄 / 全文檢索 / 讀原文 / 頁碼定位上下文」的 MCP（Model Context Protocol）伺服器。

本目錄是對官方 `adb-mcp.cjs` 的增強版，單檔內嵌整條只讀引擎，**只讀**、不修改 `.adb`。

## 相對官方版的改進

- **全文檢索 / 目錄不再截斷**：`limit=0`（或 `-1`）回傳全部結果，硬上限 1,000,000；引擎搜尋上限由 5000 提高到 1e9。
- **分頁**：`adb_search` / `adb_toc` 新增 `offset`，回傳 `offset / returned / nextOffset`（`adb_toc` 為 `offset / returned / truncated`）。
- **大區間讀取**：`adb_read` 單次上限由 5000 提高到 5,000,000 行。
- **新增 `adb_loc`**：以「庫?頁列」定位（如 `taisho?4p801c`），輸出該頁列的書名、卷題、行號與上下文；每行附 `loc`（如 `4p801c#6`，該列第 6 行）。目前支援到「頁列」，`#` 之後的內容會被忽略。

## 檔案

| 檔案 | 說明 |
|---|---|
| `adb-mcp.cjs` | MCP 伺服器（stdio，單檔） |
| `package.json` | 依賴 `supergateway`（僅 HTTP 模式需要） |

## 需求

- Node ≥ 18
- `.adb` 資料目錄，透過環境變數 `ADB_MCP_DIRS` 指定（多個以 `:` 分隔）

```bash
export ADB_MCP_DIRS=/path/to/adb
```

## 執行

stdio（MCP 客戶端直接啟動）：

```bash
node adb-mcp.cjs
```

HTTP（Streamable HTTP，預設 `0.0.0.0:9230/mcp`）：

```bash
npm install
node node_modules/supergateway/dist/index.js \
  --stdio "node adb-mcp.cjs" \
  --outputTransport streamableHttp \
  --host 0.0.0.0 --port 9230 --streamableHttpPath /mcp --logLevel info
```

## 工具

| 工具 | 說明 |
|---|---|
| `adb_list` | 列出所有庫 |
| `adb_info` | 單庫資訊 |
| `adb_tags` | 庫的標籤分類 |
| `adb_toc` | 目錄（支援 `offset` 分頁、`limit=0` 全部） |
| `adb_search` | 全文檢索（`limit=0` 全部、`offset` 分頁） |
| `adb_read` | 讀某行區間原文 |
| `adb_loc` | 頁碼定位→上下文，`loc` 形如 `taisho?4p801c`，可加 `before` / `after` |

### `adb_loc` 範例

```json
{"name":"adb_loc","arguments":{"loc":"taisho?4p801c"}}
```

輸出（節錄）：

```
《譬喻經》 頁碼 4p801c（列行 308399–308408）〔卷題 佛說譬喻經〕
308404: 有，深生厭離，合掌恭敬，一心瞻仰，白佛言：
```

結構化結果中每行附 `loc`，例如 `4p801c#6`。

## 授權

與本倉庫一致（見倉庫根目錄 `LICENSE`）。
