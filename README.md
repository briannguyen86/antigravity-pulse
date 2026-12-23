# Antigravity Pulse

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%E2%89%A520%20ESM-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero%20npm-brightgreen.svg)](#privacy--security-guarantee)
[![Languages](https://img.shields.io/badge/Languages-vi%20%7C%20en%20%7C%20zh%20%7C%20ja%20%7C%20ko%20%7C%20es-orange.svg)](#6-language-support)

**100% Free & Open-Source (MIT)** real-time token telemetry, multi-currency cost analytics (`USD` + `EUR`, `GBP`, `JPY`, `KRW`, `CNY`, `VND`), Quota Burn-Rate Forecast & Budget Alerts, context bloat diagnostics, 1-click MCP/Plugin optimizer, and `tok/s` / `TTFT` profiler for **Google Antigravity** and **Antigravity IDE / VS Code** — written in pure **Node.js ESM with zero external dependencies**.

![Antigravity Pulse Dashboard Preview](./assets/preview-en.svg)

---

## Quick Start (International)

### 1. Antigravity 2.0 (Sidecar Plugin)
Copy or clone this repository into `~/.gemini/config/plugins/antigravity-pulse`, enable **Antigravity Pulse** under **Customizations → Installed**, then open `+` in the right pane (`AUX_PANE`) → **Antigravity Pulse**.

### 2. Antigravity IDE / VS Code (`.vsix`)
Download the prebuilt zero-dependency `.vsix` from **[GitHub Releases](https://github.com/briannguyen86/antigravity-pulse/releases/latest)** (or directly: [`antigravity-pulse-ide-1.2.0.vsix`](https://github.com/briannguyen86/antigravity-pulse/raw/main/dist/antigravity-pulse-ide-1.2.0.vsix)):
- **GUI**: Extensions (`Ctrl+Shift+X`) → `...` → **Install from VSIX...** → choose the downloaded `antigravity-pulse-ide-1.2.0.vsix`
- **CLI**:
  ```bash
  antigravity-ide --install-extension antigravity-pulse-ide-1.2.0.vsix
  ```

### 3. Standalone Web Dashboard
```bash
node sidecars/pulse/standalone.mjs --port 8787
```

### 4. Token-Lean Agent CLI Digest & Budget Check
```bash
node sidecars/pulse/scripts/pulse-cli.mjs digest --lang en
node sidecars/pulse/scripts/pulse-cli.mjs quota --lang en
node sidecars/pulse/scripts/pulse-cli.mjs budget --lang en
```

## Key Features
- **Custom Model Pricing & Billing Reconciliation (`Settings` + `CSV Model`)**: Override per-1M rates separately for **Uncached Input**, **Cache Read**, and **Output** by `ModelId` via UI form or JSON import/export (ideal for third-party/proxy APIs), and export per-step or per-model CSVs with exact `ModelId`, applied rates, and split costs even when switching models mid-session.
- **Auto Locale & Multi-Currency**: Automatically detects OS/IDE/Browser language (`en`, `vi`, `zh`, `ja`, `ko`, `es`) and defaults to clean `USD` globally (`USD + VND` in Vietnam), with built-in conversion for **`EUR (€)`**, **`GBP (£)`**, **`JPY (¥)`**, **`KRW (₩)`**, **`CNY (CN¥)`**, and **`VND (₫)`**.
- **Quota Burn-Rate Forecast & Budgets**: Tracks EMA quota burn-rate (`%/h`), estimates depletion time before reset with model-switch tips, monitors daily/monthly USD budgets, and fires proactive alerts in the Web UI, CLI Digest (`⚠`), and IDE Status Bar.
- **1-Click Config Shortcuts & Plugin/MCP Toggles**: Open `config.json`, `mcp_config.json`, `skills/`, or `GEMINI.md` directly in the IDE editor or OS Explorer, and toggle Plugins/MCP servers safely from the **Optimize** tab.
- **5 Token-Saving Modules & Smart Handoff**: 8-group context breakdown, `<500`-token 1-click session handoff, secret-safe Static Overhead Auditor, 30-day model cost efficiency table, and `/token-saver` + `pulse-lean-workflow` skills.

## 6-Language Support
All UI controls, backend optimum/trend/forecast diagnostics, Smart Handoff prompts, CLI digests, Markdown exports, token auth login, and IDE Status Bar tooltips natively support:
`en` (English) · `vi` (Tiếng Việt) · `zh` (简体中文) · `ja` (日本語) · `ko` (한국어) · `es` (Español)

## Contributing
- Zero `npm install` needed — run `node --test "test/*.test.mjs"` inside `sidecars/pulse/` before opening a Pull Request for pricing updates (`pricing-catalog.json`), bug fixes, or new translations.

## Privacy & Security Guarantee
- **Zero external packages**: 100% pure Node.js built-ins; no third-party telemetry or network calls outside loopback Language Server hubs.
- **Secret-safe by design**: Email addresses are masked (`de****@example.com`), CSRF tokens are never serialized to the browser or disk, and the Static Overhead Auditor reads MCP server names only without ever inspecting `env`, headers, or credentials.

## Support
Antigravity Pulse is 100% free and MIT-licensed. If it saves you tokens or helps control your AI spend:
- Give the repository a ⭐ **Star** on GitHub or share feedback via [Issues](https://github.com/briannguyen86/antigravity-pulse/issues).
- 🌍 **International:** [Buy me a coffee on Ko-fi](https://ko-fi.com/briannguyen86/tip) (PayPal / Visa / Mastercard)
- 🇻🇳 **Việt Nam (VietQR — BIDV / Napas 247):**

<img src="assets/vietqr.png" alt="VietQR BIDV Support" width="220" />

---

## Tài liệu chi tiết (Tiếng Việt)

Plugin giám sát và phân tích hiệu suất **Google Antigravity** thuần **Node.js ESM (0 thư viện ngoài, không cần Python)**, kết hợp kiến trúc sidecar gọn nhẹ (`transcript.jsonl`) và dữ liệu thời gian thực từ Language Server Connect RPC.

### Tính năng theo 3 Giai đoạn

- **Giai đoạn 1 — Phân tích Phiên Trực tiếp (`Phiên hiện tại`)**
  - Đọc trực tiếp `transcript.jsonl` (hỗ trợ `antigravity/brain`, `antigravity-cli/brain`, `antigravity-ide/brain`), cache thông minh theo `mtimeMs:size`.
  - **Điểm tối ưu phiên (0–100)** đánh giá 5 yếu tố: độ phình ngữ cảnh (38%), tỷ lệ trúng cache & token nạp mới (22%), chi phí biên so với trung bình (15%), độ sâu số bước (13%), và cảnh báo mất cache (12%).
  - **Xu hướng chi phí (Cost Trend)** dùng hồi quy tuyến tính (`slope/bước`), hệ số biến động (`CV%`) và so sánh nửa sau vs nửa đầu.
  - **Biểu đồ cột chồng 3 màu + đường tăng trưởng ngữ cảnh (SVG)** có tooltip tương tác và click nhảy thẳng tới hóa đơn từng bước.
  - Bóc tách chi phí **Đa tiền tệ (`USD` + `EUR`, `GBP`, `JPY`, `KRW`, `CNY`, `VND`)** tự động theo ngôn ngữ hệ thống, hỗ trợ **Nhập / Import JSON Bảng giá riêng theo mã model** (tách riêng đơn giá `Input mới`, `Đọc Cache`, `Output`), thống kê theo `Từng bước`, `Lượt hỏi`, `Model & Tool`, xuất báo cáo **CSV từng bước**, **CSV theo Model (đối chiếu hóa đơn API)** và **Markdown**.

- **Giai đoạn 2 — Thống kê Lịch sử Đa phiên & Web Độc lập (`Lịch sử`)**
  - Quét tăng dần (incremental) toàn bộ phiên trong `brain/`, lưu chỉ mục gọn nhẹ tại `~/.gemini/antigravity/sidecar_data/antigravity-pulse/history-index.json`.
  - Bộ lọc thời gian `Hôm nay` / `7 ngày` / `30 ngày` / `Tất cả`, biểu đồ chi phí theo ngày, bảng xếp hạng theo Model, và bấm vào bất kỳ phiên cũ nào để xem lại chi tiết.
  - Chế độ **Standalone Web** (`node sidecars/pulse/standalone.mjs --port 8787`) bảo vệ loopback mặc định và hỗ trợ `--token` khi mở trên non-loopback host.

- **Giai đoạn 3 — Quota Pools & Tốc độ trực tiếp (`Quota & Tốc độ`)**
  - Tự động phát hiện Language Server Hub (`ANTIGRAVITY_LS_ADDRESS` hoặc `daemon/hub_*.json` còn sống) để gọi Connect RPC (`GetUserStatus`, `RetrieveUserQuotaSummary`, `GetCascadeTrajectory`).
  - Hiển thị **Quota Pools (5h & Tuần)** kèm **Dự báo cạn Quota (EMA burn-rate)**, gợi ý chuyển model nhẹ, **Ngân sách ngày/tháng** với cảnh báo chủ động trên Web UI / CLI / Status Bar IDE, tốc độ **`tok/s`**, **`TTFT`**, và tự động hạ cấp về ngoại tuyến khi không có Hub.

- **Đa ngôn ngữ (6 thứ tiếng), Nút Ủng hộ & Responsive Container Queries**
  - Hỗ trợ đầy đủ **Tiếng Việt (`vi`)**, **English (`en`)**, **简体中文 (`zh`)**, **日本語 (`ja`)**, **한국어 (`ko`)**, **Español (`es`)** đồng bộ trên Web UI, Backend, CLI (`--lang`) và nút **Ủng hộ / Buy me a coffee**.
  - Bố cục `@container` co giãn mượt từ thanh bên hẹp ~`280px` tới web toàn màn hình.

- **5 Module Tiết kiệm Input / Output Token (`Phiên hiện tại` + tab `Tối ưu`)**
  1. Phân rã ngữ cảnh 8 nhóm & Top bước làm phình ngữ cảnh / rớt cache.
  2. **Smart Handoff 1-Click** (`/api/handoff`) tóm tắt ngữ cảnh `<500` tokens.
  3. **Static Overhead Auditor** (`/api/audit`) kiểm toán plugin, skill, rules và MCP (chỉ lấy tên, không đọc secret), kèm **4 nút shortcut mở cấu hình** và **công tắc bật/tắt 1-Click Plugin & MCP**.
  4. Chẩn đoán Thinking/Output & bảng hiệu suất chi phí theo Model 30 ngày.
  5. Skill `/token-saver` và `pulse-lean-workflow` (`pulse-cli.mjs digest`).

### Cấu trúc thư mục

```text
antigravity-pulse/
├── LICENSE                              # MIT License
├── CHANGELOG.md
├── README.md
├── plugin.json
├── pricing-catalog.json
├── assets/logo.svg
├── dist/
│   └── antigravity-pulse-ide-1.2.0.vsix # Gói cài trực tiếp vào Antigravity IDE
├── skills/
│   ├── token-saver/SKILL.md             # Module 5: Skill /token-saver on-demand
│   └── pulse-lean-workflow/SKILL.md     # Workflow digest: chỉ đọc khối ngắn
├── vscode-extension/                    # Nguồn extension Antigravity IDE / VS Code
│   ├── LICENSE
│   ├── package.json
│   ├── extension.js
│   ├── README.md
│   └── media/
└── sidecars/pulse/
    ├── sidecar.json
    ├── package.json
    ├── main.mjs                         # Entry SidecarApp (AUX_PANE)
    ├── standalone.mjs                   # Entry Web độc lập (--port, --host, --token)
    ├── scripts/
    │   ├── build-web.mjs                # Đóng gói web/ -> web/index.html
    │   ├── build-vsix.mjs               # Đóng gói dist/*.vsix (0 deps)
    │   ├── build-release.mjs            # Đóng gói VSIX + Plugin ZIP + SHA256SUMS.txt
    │   └── pulse-cli.mjs                # CLI Digest gọn nhẹ cho agent
    ├── backend/
    │   ├── config.mjs
    │   ├── i18n-backend.mjs             # Chuỗi bản địa hóa 6 ngôn ngữ
    │   ├── pricing.mjs
    │   ├── transcript-parser.mjs
    │   ├── session-analytics.mjs
    │   ├── handoff-builder.mjs
    │   ├── overhead-auditor.mjs
    │   ├── ls-client.mjs
    │   ├── quota-pools.mjs
    │   ├── history-scanner.mjs
    │   ├── exporter.mjs
    │   ├── digest.mjs
    │   └── router.mjs
    ├── web/
    │   ├── index.template.html
    │   ├── index.html                   # Tệp tự chứa cho Webview gateway
    │   ├── styles.css
    │   ├── i18n.js
    │   └── app.js
    └── test/*.test.mjs
```

### Đóng gói & Kiểm thử

```powershell
# Đóng gói web + VSIX + Plugin ZIP + SHA256SUMS.txt
cd sidecars/pulse
node scripts/build-release.mjs

# Chạy toàn bộ test tự động
node --test test/*.test.mjs
```
