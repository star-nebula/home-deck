import assert from "node:assert/strict";
import { readFile, readdir, stat as statFile, writeFile, mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { migrateRawSettings, sanitizeSettings, type SettingsDeps } from "../src/core/migrations";
import { SettingsRepository, type PluginStorage, type SafeWriteAdapter } from "../src/core/settingsRepository";
import { isChangeRelevant } from "../src/core/changeScope";
import { WidgetRegistry } from "../src/core/widgetRegistry";
import { BUILTIN_WIDGETS } from "../src/widgets/builtins";
import { evaluateWidgetScript, CustomWidgetLoader } from "../src/services/customWidgets";
import { resolveTargetVersion, applyVersionBump } from "../version-bump.mjs";
import type { HomeDeckSettings, VaultChange } from "../src/core/types";

const KINDS = [
  "hero", "recent", "quicklinks", "countdown", "pomodoro", "quote", "habit", "diary",
  "allnotes", "kanban", "stats", "onthisday", "note", "duowei", "annotations", "insights",
  "wechat", "media", "knowledgemap"
];

const deps: SettingsDeps = {
  createDefaultPage: () => ({ id: "default-page", name: "首页", widgets: [] }),
  defaultSize: (kind) => (kind === "hero" ? { w: 12, h: 4 } : undefined)
};

function legacyPayload(): Record<string, unknown> {
  return {
    version: 1,
    pages: [
      {
        id: "page-1",
        name: "工作台",
        widgets: KINDS.map((kind, index) => ({
          id: `widget-${index}`,
          kind,
          w: (index % 12) + 1,
          h: (index % 6) + 1,
          config: { marker: kind }
        })).concat([
          { id: "unknown-1", kind: "vault-heatmap", w: 5, h: 3, config: { ref: "a#b" }, provider: "heatmap-plugin" }
        ])
      }
    ],
    activePageId: "page-1",
    rowHeight: 44,
    gap: 12,
    maxWidth: 1600,
    alwaysShowPageTabs: false,
    customWidgetsFolder: ".scripts/home-pages",
    autoAddCustomWidgets: true,
    seenCustomWidgetKinds: ["a", "b"]
  };
}

function testMigration(): void {
  const raw = legacyPayload();
  const result = migrateRawSettings(raw, deps, "home-pages-star-nebula");
  assert.equal(result.migrated, true);
  assert.equal(result.settings.version, 3);
  assert.equal(result.settings.migratedFrom, "home-pages-star-nebula");
  assert.equal(result.settings.pages.length, 1);
  assert.equal(result.settings.pages[0].widgets.length, KINDS.length + 1);
  assert.deepEqual(result.settings.pages[0].widgets.map((widget) => widget.kind), [...KINDS, "vault-heatmap"]);
  assert.equal(result.settings.pages[0].widgets[0].w, 1);
  assert.equal(result.settings.pages[0].widgets[0].config.marker, "hero");
  const unknown = result.settings.pages[0].widgets[KINDS.length];
  assert.equal(unknown.provider, "heatmap-plugin");
  assert.deepEqual(unknown.config, { ref: "a#b" });
  assert.equal(result.settings.rowHeight, 44);
  assert.equal(result.settings.alwaysShowPageTabs, false);
  assert.equal(result.settings.customWidgetsFolder, ".scripts/home-pages");
  // 旧版默认自动加卡片；升级时必须关掉，避免凭空多出组件。
  assert.equal(result.settings.autoAddCustomWidgets, false);
  assert.deepEqual(result.settings.seenCustomWidgetKinds, ["a", "b"]);

  // 幂等：再次迁移 v2 数据不改变结构。
  const again = migrateRawSettings(result.settings, deps);
  assert.equal(again.migrated, false);
  assert.deepEqual(again.settings.pages, result.settings.pages);
  assert.equal(again.settings.migratedFrom, "home-pages-star-nebula");
  console.log("PASS migration keeps all kinds, config, provider and custom-widget fields");

  const fresh = sanitizeSettings({}, deps);
  assert.equal(fresh.pages.length, 1);
  assert.equal(fresh.pages[0].id, "default-page");
  assert.equal(fresh.version, 3);
  assert.equal(fresh.customWidgetsFolder, ".obsidian/home-pages-widgets");
  console.log("PASS empty payload falls back to one default page");
}

function testChangeScope(): void {
  const fileChange: VaultChange = { reason: "files", changedAt: 0, paths: ["Knowledge/a.md"], operations: ["modify"] };
  assert.equal(isChangeRelevant(fileChange, undefined), true);
  assert.equal(isChangeRelevant(fileChange, { folders: ["Knowledge"] }), true);
  assert.equal(isChangeRelevant(fileChange, { folders: ["Daily"] }), false);
  assert.equal(isChangeRelevant(fileChange, { paths: ["Knowledge/a.md"] }), true);
  assert.equal(isChangeRelevant(fileChange, { paths: ["Other.md"] }), false);
  assert.equal(isChangeRelevant(fileChange, { all: true }), true);
  const metadata: VaultChange = { reason: "metadata", changedAt: 0, paths: ["Knowledge/a.md"], operations: ["metadata"] };
  assert.equal(isChangeRelevant(metadata, { folders: ["Knowledge"] }), true);
  assert.equal(isChangeRelevant(metadata, { folders: ["Knowledge"], includeMetadata: false }), false);
  const bulk: VaultChange = { reason: "files", changedAt: 0, paths: [], operations: ["metadata"] };
  assert.equal(isChangeRelevant(bulk, { folders: ["Daily"] }), true);
  console.log("PASS path scope relevance");
}

async function testRepositoryMigration(): Promise<void> {
  const legacyId = "home-pages-star-nebula";
  const newDir = ".obsidian/plugins/home-deck";
  const legacyPath = `.obsidian/plugins/${legacyId}/data.json`;
  const files = new Map<string, string>();
  const legacyText = JSON.stringify(legacyPayload(), null, 2);
  files.set(legacyPath, legacyText);
  let reads: string[] = [];

  const app = {
    vault: {
      configDir: ".obsidian",
      adapter: {
        exists: async (path: string) => files.has(path),
        read: async (path: string) => {
          reads.push(path);
          const value = files.get(path);
          if (value === undefined) throw new Error(`missing ${path}`);
          return value;
        },
        write: async (path: string, content: string) => {
          files.set(path, content);
        },
        mkdir: async () => undefined,
        stat: async () => null,
        list: async () => ({ files: [], folders: [] })
      }
    }
  };
  const manifest = { id: "home-deck", dir: newDir } as never;
  let saved: unknown = null;
  const storage: PluginStorage = {
    loadData: async () => null,
    saveData: async (data) => {
      saved = JSON.parse(JSON.stringify(data)) as unknown;
    }
  };

  const repo = new SettingsRepository(app as never, manifest, storage, deps);
  const result = await repo.load();
  assert.equal(result.imported, true);
  assert.equal(result.source, legacyId);
  assert.equal(files.get(legacyPath), legacyText, "legacy file must stay byte-identical");
  assert.ok(files.has(`${newDir}/data.pre-migration.json`), "backup should be written");
  const persisted = saved as HomeDeckSettings;
  assert.equal(persisted.version, 3);
  assert.equal(persisted.migratedFrom, legacyId);
  assert.equal(persisted.pages[0].widgets.length, KINDS.length + 1);
  console.log("PASS repository migrates legacy data, writes backup, leaves old file intact");

  // 新数据已存在时不再读取旧插件。
  reads = [];
  const second = new SettingsRepository(app as never, manifest, {
    loadData: async () => persisted,
    saveData: async () => undefined
  }, deps);
  const secondResult = await second.load();
  assert.equal(secondResult.imported, false);
  assert.equal(reads.length, 0, "legacy data must not be read when new data exists");
  assert.equal(second.settings.pages[0].widgets.length, KINDS.length + 1);
  console.log("PASS new data wins and legacy is not re-read");
}

async function testCustomWidgetRegistration(): Promise<void> {
  const script = `
    module.exports = {
      kind: "custom-demo",
      name: "自定义示例",
      description: "test",
      defaultSize: { w: 4, h: 3 },
      defaultConfig() { return { text: "hi" }; },
      render(body, ctx) { body.setText(ctx.config.text); },
      renderSettings() {}
    };
  `;
  const definition = await evaluateWidgetScript(script, {} as never, "demo.js");
  assert.equal(definition.kind, "custom-demo");
  assert.equal(definition.defaultSize.w, 4);
  const registry = new WidgetRegistry(BUILTIN_WIDGETS);
  const unregister = registry.register(definition, "user-script:demo.js");
  assert.equal(registry.get("custom-demo")?.name, "自定义示例");
  assert.equal(registry.normalizeConfig<{ text: string }>(registry.createInstance("custom-demo")).text, "hi");
  unregister();
  assert.equal(registry.get("custom-demo"), undefined);
  console.log("PASS custom widget registers through the same registry as built-ins");

  const realScript = process.env.HOME_DECK_TEST_CUSTOM_SCRIPT;
  if (realScript) {
    const source = await readFile(realScript, "utf8");
    const realDefinition = await evaluateWidgetScript(source, {} as never, realScript);
    assert.equal(realDefinition.kind, "vault-heatmap");
    console.log(`PASS real custom script evaluates: ${realScript}`);
  }
}

async function testRealLoader(): Promise<void> {
  const pluginDir = process.env.HOME_DECK_TEST_PLUGIN_DIR;
  if (!pluginDir) return;
  const root = process.env.HOME_DECK_TEST_VAULT_ROOT ?? "E:/knowledge";
  const absolute = (vaultPath: string): string => path.join(root, vaultPath);
  const adapter = {
    exists: async (vaultPath: string) => statFile(absolute(vaultPath)).then(() => true, () => false),
    read: async (vaultPath: string) => readFile(absolute(vaultPath), "utf8"),
    write: async (vaultPath: string, content: string) => {
      await writeFile(absolute(vaultPath), content, "utf8");
    },
    mkdir: async (vaultPath: string) => {
      await mkdir(absolute(vaultPath), { recursive: true });
    },
    stat: async (vaultPath: string) => statFile(absolute(vaultPath)).then(
      (stat) => ({ mtime: stat.mtimeMs, ctime: stat.ctimeMs, size: stat.size }),
      () => null
    ),
    list: async (vaultPath: string) => {
      const entries = await readdir(absolute(vaultPath), { withFileTypes: true });
      return {
        files: entries.filter((entry) => entry.isFile()).map((entry) => `${vaultPath}/${entry.name}`),
        folders: entries.filter((entry) => entry.isDirectory()).map((entry) => `${vaultPath}/${entry.name}`)
      };
    }
  };
  const app = {
    vault: {
      configDir: ".obsidian",
      adapter,
      getFiles: () => [],
      getAbstractFileByPath: () => null,
      cachedRead: async () => ""
    }
  };
  const registry = new WidgetRegistry(BUILTIN_WIDGETS);
  const settings = sanitizeSettings(
    { version: 3, pages: [{ id: "p", name: "p", widgets: [] }], customWidgetsFolder: ".obsidian/home-pages-widgets", autoAddCustomWidgets: false, seenCustomWidgetKinds: [] },
    deps
  );
  const host = {
    app,
    registry,
    layout: { addWidget: () => ({}) },
    settings,
    pluginDir,
    saveSettings: async () => undefined,
    refreshViews: () => undefined
  };
  const loader = new CustomWidgetLoader(host as never);
  await loader.ensureMigrated();
  const count = await loader.loadAll(false);
  assert.ok(count >= 1);
  assert.ok(registry.get("vault-heatmap"), "vault-heatmap should be registered from the plugin widgets folder");
  assert.equal(settings.customWidgetsFolder, `${pluginDir}/widgets`);
  loader.dispose();
  console.log("PASS real plugin widgets folder loads through the unified loader");
}

// ---- data 护栏（home-deck-data-guard-0.0.4）------------------------------------

const GUARD_DATA_PATH = ".obsidian/plugins/home-deck/data.json";
const GUARD_BAK_PATH = ".obsidian/plugins/home-deck/data.bak.json";
const GUARD_TMP_PATH = ".obsidian/plugins/home-deck/data.json.tmp";

interface GuardHarnessOptions {
  /** 模拟「解析失败时 storage 返回 null」（任务单组3定义的失败形态）。 */
  readonly loadDataReturnsNull?: boolean;
  /** 模拟坏 JSON 让 Obsidian loadData 抛错的形态。 */
  readonly loadDataThrows?: boolean;
}

interface GuardHarness {
  readonly files: Map<string, string>;
  readonly app: never;
  readonly manifest: never;
  readonly storage: PluginStorage;
  readonly persist: SafeWriteAdapter;
}

function guardHarness(files: Map<string, string>, options: GuardHarnessOptions = {}): GuardHarness {
  const app = {
    vault: {
      configDir: ".obsidian",
      adapter: {
        exists: async () => false,
        read: async (path: string) => {
          throw new Error(`unexpected legacy read ${path}`);
        },
        write: async () => undefined,
        mkdir: async () => undefined,
        stat: async () => null,
        list: async () => ({ files: [], folders: [] })
      }
    }
  };
  const manifest = { id: "home-deck", dir: ".obsidian/plugins/home-deck" };
  const storage: PluginStorage = {
    loadData: async () => {
      if (options.loadDataThrows) throw new Error("parse failure");
      if (options.loadDataReturnsNull) return null;
      const text = files.get(GUARD_DATA_PATH);
      if (text === undefined) return null;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return null;
      }
    },
    saveData: async (data) => {
      files.set(GUARD_DATA_PATH, JSON.stringify(data));
    },
    exists: async () => files.has(GUARD_DATA_PATH)
  };
  const persist: SafeWriteAdapter = {
    exists: async (path) => files.has(path),
    read: async (path) => {
      const value = files.get(path);
      if (value === undefined) throw new Error(`missing ${path}`);
      return value;
    },
    write: async (path, content) => {
      files.set(path, content);
    },
    rename: async (from, to) => {
      // 对齐真实 Obsidian DataAdapter：目标已存在时 rename 直接拒绝。
      if (files.has(to)) throw new Error("Destination file already exists!");
      const value = files.get(from);
      if (value === undefined) throw new Error(`missing ${from}`);
      files.delete(from);
      files.set(to, value);
    },
    remove: async (path) => {
      files.delete(path);
    }
  };
  return { files, app: app as never, manifest: manifest as never, storage, persist };
}

/** 组1：真形状 data.json（2 页 8+1 卡、rowHeight 48 / gap 6）load + 保存后结构不变。 */
async function testGuardRealShapeKeepsLayout(): Promise<void> {
  const files = new Map<string, string>();
  const page1Widgets = ["hero", "recent", "quicklinks", "countdown", "quote", "duowei", "annotations", "wechat"]
    .map((kind, index) => ({ id: `w1-${index + 1}`, kind, w: 4, h: 3, config: { marker: kind } }));
  const page2Widgets = [{ id: "w2-1", kind: "kanban", w: 6, h: 7, config: {} }];
  const original = JSON.stringify(
    {
      version: 3,
      pages: [
        { id: "page-a", name: "工作", widgets: page1Widgets },
        { id: "page-b", name: "生活", widgets: page2Widgets }
      ],
      activePageId: "page-a",
      rowHeight: 48,
      gap: 6
    },
    null,
    2
  );
  files.set(GUARD_DATA_PATH, original);
  const h = guardHarness(files);
  const repo = new SettingsRepository(h.app, h.manifest, h.storage, deps, h.persist);
  const result = await repo.load();
  assert.equal(result.imported, false);
  assert.equal(repo.settings.pages.length, 2);
  assert.deepEqual(repo.settings.pages.map((page) => page.widgets.length), [8, 1]);
  assert.deepEqual(repo.settings.pages[0].widgets.map((widget) => widget.id), page1Widgets.map((widget) => widget.id));
  assert.deepEqual(repo.settings.pages[1].widgets.map((widget) => widget.id), ["w2-1"]);
  assert.equal(repo.settings.rowHeight, 48);
  assert.equal(repo.settings.gap, 6);

  await repo.saveNow();
  const after = JSON.parse(files.get(GUARD_DATA_PATH)!) as HomeDeckSettings;
  assert.equal(after.pages.length, 2);
  assert.deepEqual(after.pages.map((page) => page.widgets.length), [8, 1]);
  assert.deepEqual(
    after.pages.flatMap((page) => page.widgets.map((widget) => widget.id)),
    [...page1Widgets.map((widget) => widget.id), "w2-1"]
  );
  assert.equal(after.rowHeight, 48);
  assert.equal(after.gap, 6);
  assert.equal(files.has(GUARD_TMP_PATH), false, "temp file must be renamed away after save");

  // 往返：保存后的文件再次 load，结构不变。
  const repo2 = new SettingsRepository(h.app, h.manifest, h.storage, deps, h.persist);
  await repo2.load();
  assert.deepEqual(repo2.settings.pages.map((page) => page.widgets.length), [8, 1]);
  console.log("PASS guard: real-shaped data.json keeps pages through load and save");
}

/** 组2：{version:3}（无 pages）→ 不得被换成默认布局写回磁盘。 */
async function testGuardVersionOnlyFileProtected(): Promise<void> {
  const files = new Map<string, string>();
  files.set(GUARD_DATA_PATH, '{"version":3}');
  const h = guardHarness(files);
  const repo = new SettingsRepository(h.app, h.manifest, h.storage, deps, h.persist);
  const result = await repo.load();
  assert.equal(result.protectedExistingFile, true, "version-only file must enter protection mode");
  assert.equal(repo.overwriteForbidden, true, "session must forbid overwriting data.json");
  assert.equal(repo.settings.pages.length, 1, "default page renders in memory");
  await repo.saveNow();
  await repo.flush();
  assert.equal(files.get(GUARD_DATA_PATH), '{"version":3}', "existing data.json must stay byte-identical");
  console.log("PASS guard: version-only data.json is protected from default-layout overwrite");
}

/** 组3：{} / {pages:[]} / 解析失败 → 原文件保留、data.bak.json 生成、Notice 文案非空。 */
async function testGuardUnusableFilesProtected(): Promise<void> {
  const cases: Array<{
    label: string;
    content: string;
    loadDataReturnsNull?: boolean;
    loadDataThrows?: boolean;
  }> = [
    { label: "empty object", content: "{}" },
    { label: "empty pages", content: '{"pages":[]}' },
    { label: "parse failure returns null", content: "not-json{{", loadDataReturnsNull: true },
    { label: "parse failure throws", content: "not-json{{", loadDataThrows: true }
  ];
  for (const testCase of cases) {
    const files = new Map<string, string>();
    files.set(GUARD_DATA_PATH, testCase.content);
    const h = guardHarness(files, { loadDataReturnsNull: testCase.loadDataReturnsNull, loadDataThrows: testCase.loadDataThrows });
    const repo = new SettingsRepository(h.app, h.manifest, h.storage, deps, h.persist);
    const result = await repo.load();
    assert.equal(result.protectedExistingFile, true, `${testCase.label}: must enter protection mode`);
    assert.ok(result.notice && result.notice.includes("未覆盖"), `${testCase.label}: notice text must be non-empty`);
    assert.equal(repo.overwriteForbidden, true, `${testCase.label}: session must forbid overwriting`);
    await repo.saveNow();
    assert.equal(files.get(GUARD_DATA_PATH), testCase.content, `${testCase.label}: original bytes preserved`);
    assert.equal(files.get(GUARD_BAK_PATH), testCase.content, `${testCase.label}: backup holds original bytes`);
    assert.equal(files.has(GUARD_TMP_PATH), false, `${testCase.label}: no temp file left behind`);
  }
  console.log("PASS guard: unusable existing files keep bytes, back up, and expose notice text");
}

/** 组4：目标已存在时保存必须真正落盘（0.0.4 的 tmp+rename 在真机 rename 被拒）。 */
async function testGuardSaveOverwritesExistingTarget(): Promise<void> {
  const files = new Map<string, string>();
  const oldSettings = {
    version: 3,
    pages: [{ id: "page-a", name: "旧页", widgets: [{ id: "w-1", kind: "hero", w: 4, h: 3, config: {} }] }],
    activePageId: "page-a"
  };
  files.set(GUARD_DATA_PATH, JSON.stringify(oldSettings, null, 2));
  const h = guardHarness(files);
  const repo = new SettingsRepository(h.app, h.manifest, h.storage, deps, h.persist);
  await repo.load();
  assert.equal(repo.settings.pages.length, 1);
  // 改配置：改名 + 加一张卡。
  repo.update((settings) => {
    settings.pages[0].name = "新页";
    settings.pages[0].widgets.push({ id: "w-2", kind: "quote", w: 4, h: 3, config: {} });
  });
  await repo.saveNow();

  const after = files.get(GUARD_DATA_PATH)!;
  const parsed = JSON.parse(after) as HomeDeckSettings;
  assert.equal(parsed.pages[0].name, "新页", "save must actually overwrite the existing target file");
  assert.deepEqual(parsed.pages[0].widgets.map((widget) => widget.id), ["w-1", "w-2"], "new widget must be persisted");
  assert.equal(
    files.get(GUARD_BAK_PATH),
    JSON.stringify(oldSettings, null, 2),
    "backup must hold the pre-save bytes"
  );
  assert.equal(files.has(GUARD_TMP_PATH), false, "no data.json.tmp may remain after save");
  assert.equal(files.has(`${GUARD_BAK_PATH}.tmp`), false, "no data.bak.json.tmp may remain after save");

  // bak 路径本身要走 tmp+rename：成功后 bak.tmp 不存在、bak 内容是旧字节（已断言），这里补一次显式清理用例。
  await repo.saveNow();
  assert.deepEqual(JSON.parse(files.get(GUARD_DATA_PATH)!) as unknown, parsed, "second save keeps content");
  assert.equal(files.has(GUARD_TMP_PATH), false, "repeated save leaves no data.json.tmp");
  assert.equal(files.has(`${GUARD_BAK_PATH}.tmp`), false, "repeated save leaves no data.bak.json.tmp");
  console.log("PASS guard: save overwrites existing target directly with no tmp residue");
}

/** 组：version-bump 取值/校验（resolveTargetVersion 纯函数 + applyVersionBump 落盘内容）。 */
function testVersionBumpLogic(): void {
  const TAB = "\t";
  const manifestRaw = JSON.stringify({ id: "home-deck", name: "Home Deck", version: "0.0.1", minAppVersion: "1.7.2" }, null, TAB);
  const versionsRaw = JSON.stringify({ "0.0.1": "1.7.2" }, null, TAB);

  // 失败1：env 与 package.json 都拿不到版本。
  const noVersion = resolveTargetVersion({ envVersion: undefined, packageVersion: undefined, versions: {} });
  assert.equal(noVersion.failure, "no-version", "missing env and package version must fail");
  assert.equal(noVersion.targetVersion, undefined);

  // 失败2：版本为空串。
  const empty = resolveTargetVersion({ envVersion: "", packageVersion: undefined, versions: {} });
  assert.equal(empty.failure, "empty-version", "empty-string version must fail");

  // 失败3：版本是字面量 "undefined"。
  const undef = resolveTargetVersion({ envVersion: "undefined", packageVersion: undefined, versions: {} });
  assert.equal(undef.failure, "undefined-version", 'literal "undefined" version must fail');

  // 失败4：versions.json 已含 "undefined" 键（只拒绝，不删）。
  const polluted = resolveTargetVersion({ envVersion: "0.0.6", packageVersion: "0.0.6", versions: { undefined: "1.7.2" } });
  assert.equal(polluted.failure, "polluted-versions", 'existing "undefined" key in versions.json must be refused');

  // 正常：env 优先；package.json 兜底。
  const viaEnv = resolveTargetVersion({ envVersion: "0.0.6", packageVersion: "0.0.5", versions: {} });
  assert.equal(viaEnv.targetVersion, "0.0.6", "env version wins over package.json");
  const viaPackage = resolveTargetVersion({ envVersion: undefined, packageVersion: "0.0.6", versions: {} });
  assert.equal(viaPackage.targetVersion, "0.0.6", "package.json version is the fallback");

  // 正常落盘：manifest.version 与 versions[版本] 正确、其余键不动、tab 缩进。
  const out = applyVersionBump("0.0.6", manifestRaw, versionsRaw);
  const manifest = JSON.parse(out.manifest) as Record<string, unknown>;
  const versions = JSON.parse(out.versions) as Record<string, string>;
  assert.equal(manifest.version, "0.0.6", "manifest.version must be the target version");
  assert.equal(manifest.id, "home-deck", "other manifest keys must be untouched");
  assert.equal(manifest.minAppVersion, "1.7.2", "minAppVersion must be untouched");
  assert.equal(versions["0.0.6"], "1.7.2", "versions[target] must be minAppVersion");
  assert.equal(versions["0.0.1"], "1.7.2", "existing versions keys must be untouched");
  assert.equal(Object.hasOwn(versions, "undefined"), false, "no undefined key may appear");
  assert.ok(out.manifest.includes("\t\"version\""), "manifest must keep tab indentation");
  assert.ok(out.versions.includes("\t\"0.0.6\""), "versions must keep tab indentation");

  // 真实文件一致性：对当前仓的 manifest.json / versions.json 跑 applyVersionBump，输出只差版本行。
  // 版本取自 manifest 本身（不硬编码），版本号前进时本用例无需跟随改。
  const realManifest = readFileSync("manifest.json", "utf8");
  const realVersions = readFileSync("versions.json", "utf8");
  const realParsed = JSON.parse(realVersions) as Record<string, string>;
  assert.equal(Object.hasOwn(realParsed, "undefined"), false, 'repo versions.json must not contain "undefined" key');
  const repoVersion = (JSON.parse(realManifest) as Record<string, string>).version as string;
  assert.equal(typeof repoVersion, "string", "manifest.json must carry a version field");
  const realOut = applyVersionBump(repoVersion, realManifest, realVersions);
  assert.equal(realOut.manifest, realManifest, "repo manifest.json must round-trip unchanged at same version");
  assert.equal(realOut.versions, realVersions, "repo versions.json must round-trip unchanged at same version");

  // 污染数据真实复现：直接 node 跑（无 env）且 package.json 版本取不到时不写文件——这由主流程的 exit 1 保证，
  // 纯函数层断言四条失败路径都不会产生输出（package.json 空串也按具体原因拒绝）。
  const bad = resolveTargetVersion({ envVersion: undefined, packageVersion: "", versions: {} });
  assert.equal(bad.failure, "empty-version", "empty package version is refused with its specific reason");
  const missing = resolveTargetVersion({ envVersion: undefined, packageVersion: undefined, versions: {} });
  assert.equal(missing.failure, "no-version", "missing both sources is no-version");
  console.log("PASS version-bump: resolve/apply logic covers four failure paths and normal path");
}

testMigration();
testChangeScope();
await testRepositoryMigration();
await testCustomWidgetRegistration();
await testRealLoader();
await testGuardRealShapeKeepsLayout();
await testGuardVersionOnlyFileProtected();
await testGuardUnusableFilesProtected();
await testGuardSaveOverwritesExistingTarget();
testVersionBumpLogic();
console.log("ALL CORE TESTS PASSED");
