# Changelog

All notable changes to **Antigravity Pulse** are documented in this file.

## [1.2.0] - 2026-12-23

### Added
- **Custom Model Pricing Editor & JSON Import/Export (`Settings` / `/api/pricing`)**: Configure custom USD/1M rates separately for **Uncached Input**, **Cache Read**, and **Output** per model ID (or `default` fallback) right inside the **Settings** tab, with model ID autocomplete, single-model add/edit/delete, JSON merge/replace/file upload/export, and 1-click reset to built-in defaults. Saving custom rates automatically recalculates live session costs and invalidates `history-index.json`.
- **Per-Model Session Reconciliation Export (`CSV Model` / `format=models-csv`)**: Added a dedicated per-model CSV export grouped by exact `ModelId` (preserving mid-session model switches) alongside separated `UncachedInputTokens`, `CachedTokens`, `OutputTokens`, applied per-1M rates (`InputRatePer1M`, `CacheRatePer1M`, `OutputRatePer1M`), `PriceSource` (`custom`/`exact`/`family_fallback`/`default_fallback`), and separated `InputCostUSD` / `CacheCostUSD` / `OutputCostUSD` columns for easy reconciliation against third-party or proxy API invoices.
- **Separated Input vs Cache Read Columns in Session Models View & Markdown Export**: Updated the **Model & Tool** subtab, step-level CSV, and Markdown export to display exact `ModelId`, `New Input` (`UncachedInputTokens`), `Cache Read` (`CachedTokens`), and a `Custom` pricing badge when overridden.

## [1.1.0] - 2026-12-07

### Added
- **System Locale Auto-Detection & Multi-Currency Support**: Automatically selects interface language and currency on first launch (`en`/`ja`/`ko`/`zh`/`es` + clean `USD` globally; `vi` + `USD & VND` in Vietnam) and adds configurable local currency conversion for **`EUR (€)`**, **`GBP (£)`**, **`JPY (¥)`**, **`KRW (₩)`**, **`CNY (CN¥)`**, and **`VND (₫)`** across Settings, Dashboard, IDE Status Bar, CLI Digest, and CSV/Markdown exports.
- **Quota Burn-Rate Forecast & Daily/Monthly Budgets**: Records hashed, secret-free quota samples (`quota-samples.json`) to compute EMA burn-rate (`%/h`) and depletion ETA before quota reset, suggests lighter model switches, tracks daily/monthly spending budgets with projections, and fires proactive alerts across Web UI, CLI Digest (`⚠`), and IDE Status Bar (`statusBarItem.warningBackground` / `errorBackground`).
- **1-Click Config Shortcuts & Plugin/MCP Toggles (`Optimize`)**: Adds 4 whitelisted quick-open buttons (`Plugins`, `MCP`, `Skills`, `Global Rules`) opening directly in the IDE Editor or OS Explorer, plus 1-click enable/disable toggles for Plugins (`config.json`) and deduplicated symlink-aware MCP Servers (`mcp_config.json`) without ever exposing `env`/secrets.
- **International Marketplace & CI/Release Readiness**: Added `assets/preview-en.svg`, GitHub Actions cross-OS CI + tagged Release workflow (`.github/workflows/ci-release.yml`), and full Open VSX / VS Code Marketplace metadata in `vscode-extension/package.json`.

### Fixed
- **Large Sessions, Incremental Parsing & Pricing Cache**: Raised transcript cap to 256 MB for both `transcript.jsonl` and `transcript_full.jsonl`, implemented 256 KB chunked incremental byte-offset parsing, invalidated `history-index.json` automatically when `pricing-catalog.json` changes (SHA-1 fingerprint), added 15s cooldown on empty-email hub re-probes, and matched `ide-webview` sessions to the active IDE workspace.
- **100% Internationalized Chrome & Prompts**: Localized `plugin.json`, `sidecar.json`, `index.template.html`, `standalone.mjs` token auth page (`Accept-Language`), and IDE notifications across all 6 languages.

## [1.0.2] - 2026-12-04

### Fixed
- **Dark-Mode Dropdown Visibility in Antigravity IDE (Windows)**: Replaced translucent `var(--card)` background on `<select>` controls (`.lang-select` and Settings `<select>` fields) with opaque theme-aware `--select-bg` / `--select-fg` mapped to `--vscode-dropdown-background` / `--vscode-dropdown-foreground` plus explicit `<option>` colors and `color-scheme` rules so language options never render white-on-white.

## [1.0.1] - 2026-12-04

### Changed
- **Cleaner Account-Grouped Quota Header**: Grouped running Language Server windows by account (`Auto (By Account)`) and hid the switcher bar whenever all open windows share a single active account (even if a legacy hub pin existed), showing a compact window count (`N cửa sổ` / `N windows`) in the subtitle instead.
- **Official IDE Account Action (`Tài khoản IDE` / `IDE Account`)**: Added a dedicated button in the Quota header and Sidebar title bar (`antigravityPulse.accountMenu`) that invokes Antigravity IDE's official account commands (`antigravity.statusMenu`, `antigravity.signOut` → `antigravity.signIn`, `workbench.profiles.actions.switchProfile`, `workbench.actions.accounts`) with 6-language QuickPick labels.

## [1.0.0] - 2026-12-04

### Added
- **Live Session Analytics (`Phiên` / `Session`)**: Direct `transcript.jsonl` parsing across `antigravity/brain`, `antigravity-cli/brain`, and `antigravity-ide/brain`; 0–100 Optimum Score, linear-regression Cost Trend, stacked SVG token chart, USD/VND cost breakdown, and CSV (UTF-8 BOM) + Markdown export.
- **Multi-Session History (`Lịch sử` / `History`)**: Incremental scanner with cached `history-index.json`, date range filters (`today`, `7d`, `30d`, `all`), daily spend bar chart, model ranking table, and click-to-inspect history replay.
- **Live Quota Pools & Speed (`Quota`)**: Auto-discovery of Language Server Connect RPC hubs (`GetUserStatus`, `RetrieveUserQuotaSummary`, `GetCascadeTrajectory`), 5h/weekly quota countdowns, live `tok/s` and `TTFT`, multi-hub workspace matching, account switcher (`/api/quota/select`), and automatic UI reload on account change (`/api/identity`).
- **5 Token-Saving Modules (`Tối ưu` / `Optimize`)**: 8-group context breakdown, 1-Click Smart Handoff (`/api/handoff`), Secret-Safe Static Overhead Auditor (`/api/audit`), 30-day model cost efficiency diagnostics, and on-demand `/token-saver` + `pulse-lean-workflow` skills & CLI digest (`pulse-cli.mjs`).
- **6-Language Internationalization**: Full UI, backend diagnostics, Smart Handoff prompts, CLI digest, and IDE Status Bar support for **Vietnamese (`vi`)**, **English (`en`)**, **Simplified Chinese (`zh`)**, **Japanese (`ja`)**, **Korean (`ko`)**, and **Spanish (`es`)**.
- **Localized Support / Buy Me a Coffee Action**: Synchronized across all 6 languages with configurable `supportUrl` in `plugin.json` and Settings UI.
- **3 Deployment Surfaces**: Antigravity 2.0 `AUX_PANE` Sidecar, Standalone Web server (`standalone.mjs`), and self-contained Antigravity IDE / VS Code extension (`dist/antigravity-pulse-ide-1.0.0.vsix`) built with zero external dependencies.
