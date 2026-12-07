# Changelog

## Unreleased

### Fixed

- 修复 version-bump.mjs 在缺少 npm 环境变量时写入 "undefined" 版本键：现在取版本优先 `npm_package_version`，直接 `node version-bump.mjs` 跑时兜底读 package.json 的 version；两者都拿不到、为空串、为字面量 "undefined"，或 versions.json 已含 "undefined" 键时，一律打印错误并 exit 1，不写任何文件（污染键只拒绝、不自动删，删键由人拍板）。

## 0.0.6 — 2026-12-08

### Fixed

- 日记组件「新建日记文件名格式」：moment 的 `D`（不带前导零的日）token 纳入白名单。此前 `D` 被当字面量，按组件自己推荐的 `YYYY年M月D日` 填写会生成 `2026年12月D日.md`，连内置识别都认不回。现在该格式生成 `2026年12月8日.md` 且能正常识别。**代价**：以前填 `D-YYYY.MM.DD` 期望字面 `D-` 的用户，升级后会得到 `8-2026.12.08`（当天日号）；要字面 `D` 请写 `[D]-YYYY.MM.DD`。

## 0.0.5 — 2026-12-08

### Fixed

- 0.0.4 在 Windows 上 rename 覆盖已存在文件会失败（Obsidian DataAdapter 的 rename 在目标存在时报 "Destination file already exists!"），导致保存 data.json 失败并残留 tmp：现改为 data.json 直接整文件写入（不再走 tmp+rename）；data.bak.json 备份改走「写 tmp → 删旧 → rename」，失败自动回退为直接覆盖备份。启动时清理 0.0.4 遗留的 data.json.tmp / data.bak.json.tmp 残留。读写保护（读不出页面时不覆盖原文件）与 0.0.4 相同。

## 0.0.4 — 2026-12-08

### Fixed

- 读不到 pages 时不再用默认布局覆盖已有配置：data.json 已存在但解析失败、为空对象、只有 version 或 pages 为空时，插件在内存里用默认页渲染并弹中文 Notice，本会话禁止把默认布局写回磁盘，原文件字节保持不变，并自动把原字节备份到同目录 `data.bak.json` 以便恢复。
- 任何写 data.json 前自动备份：目标文件已存在且内容不同时，先写同目录 `data.bak.json`（一份、覆盖式），再用「临时文件 + 重命名」原子写入正常文件，不再直接覆盖。

## 0.0.3 — 2026-12-08

### Fixed

- Diary widget: literal prefixes in "新建日记文件名格式" were fed to moment as format tokens — `daily-YYYY-MM-DD` rendered as garbage containing `/`, making the daily-note path illegal; the failure was swallowed silently, so "写今日日记" built nothing with no message. Non-token characters are now escaped into moment `[...]` literals before formatting (`daily-` stays `daily-`), the generated file name is validated before any file is created, and "写今日日记" failures surface as a Notice with the reason. The settings panel shows a live "今日会生成" preview that shares the same escaping logic.

## 0.0.2 — 2026-12-07

### Added

- Diary widget recognizes dates anywhere in the file name: `YYYY-MM-DD`, `YYYY_MM_DD`, `YYYY.MM.DD`, `YYYYMMDD` and `YYYY年M月D日`, with prefixes (`daily-`, `日记-`) and suffixes (`-周一`) allowed; impossible dates such as `2026-02-30` are skipped.
- New diary setting "新建日记文件名格式" (moment format, empty follows the core Daily Notes plugin); "写今日日记" now uses the diary widget's own file name format and folder.
- Diary settings explain the recognition rules; the subtitle reports recognized entries and skipped invalid dates.

## 0.0.1 — 2026-10-30

Baseline snapshot of the **Home Deck** refactor (`home-deck`), an independent fork of Home Pages. This is the first internal baseline; APIs and layouts may still change before a stable release.

### Added

- Unified custom-widget loader: built-ins and `.js` scripts in `<plugin-dir>/widgets/` register into the same `WidgetRegistry` and share rendering/refresh/config services.
- Legacy `.obsidian/home-pages-widgets` scripts are copied into `<plugin-dir>/widgets/` once; auto-add is off by default so upgrades do not create surprise cards.
- Automatic one-time migration from `home-pages-star-nebula` / `home-pages` `data.json`; the old plugin's data is never modified.
- Incremental `VaultIndex` with structural/content/metadata event handling and coalesced notifications.
- Path-scoped, visibility-aware card refresh (`refreshScope`, `IntersectionObserver`).
- `MtimeCache` for repeated plugin JSON / annotation / `.duowei` reads.
- Migration, path-scope, and repository tests (`tests/core.test.ts`).
- CSS dead-selector audit script (`npm run audit:css`).

### Changed

- Rebranded plugin id, name, view type, ready event, data paths, and docs to Home Deck.
- Instance-scoped `WidgetRegistry`, `SettingsRepository`, `LayoutStore`, and `VaultIndex`.
- All 19 widgets and their persisted kinds/configs are preserved.
- Media sync is gated on card visibility and no longer runs on unrelated vault edits.
- Card bodies are reused across renders; scroll positions are preserved.
- Module-level media/doc/MOC caches are disposed on plugin unload.

### Removed

- Paste/demo modals and the old bespoke script manager; custom scripts now load from a configurable folder through the unified registry.
- Dead exports (`getTagCount`, `earliestVaultDay`, `executeCommand`, `OpmlCategorySummary`, `loadMediaData`).
- Duplicate date/path/plugin-JSON/duowei helpers.
- Stale `RELEASE_NOTES*.md`, `docs/多维表格视图结合方案.md`, and `examples/vault-heatmap.js`.
- Unused insights config fields (`duoweiTitleField`, `duoweiStatusField`, `duoweiSummaryFields`).
