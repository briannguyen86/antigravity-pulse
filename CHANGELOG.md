# Changelog

All notable changes to **Antigravity Pulse** are documented in this file.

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
