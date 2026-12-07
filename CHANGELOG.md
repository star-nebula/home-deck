# Changelog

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
