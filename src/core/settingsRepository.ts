import { normalizePath, type App, type PluginManifest } from "obsidian";
import { DATA_SCHEMA_VERSION, LEGACY_IDS } from "./identity";
import { DEFAULT_SETTINGS, migrateRawSettings, type SettingsDeps } from "./migrations";
import type { HomeDeckSettings } from "./types";
import { backupAndAtomicWrite, backupExistingFile, type SafeWriteAdapter } from "./safeWrite";

export interface PluginStorage {
  loadData(): Promise<unknown>;
  saveData(data: unknown): Promise<void>;
  /** data.json 是否已存在于磁盘；不提供时视为「不存在」以兼容旧调用方。 */
  exists?: () => Promise<boolean>;
}

export interface LegacyImportResult {
  imported: boolean;
  source?: string;
  reason?: string;
  /** 文件存在但读不出页面：内存用默认页渲染，磁盘原样保留。 */
  protectedExistingFile?: boolean;
  /** 保护模式时给用户的中文提示文案（由 UI 层弹 Notice）。 */
  notice?: string;
}

interface LegacyPayload {
  source: string;
  raw: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasUsableData(raw: unknown): boolean {
  if (!isRecord(raw)) return Array.isArray(raw) && raw.length > 0;
  return (
    (Array.isArray(raw.pages) && raw.pages.length > 0) ||
    (Array.isArray(raw.widgets) && raw.widgets.length > 0)
  );
}

/**
 * 文件存在但读不出可用页面时的中文提示；UI 层据此弹 Notice。
 * 仓库层只返回数据，不 import Obsidian 的 UI 类。
 */
export const PROTECTION_NOTICE =
  "Home Deck：data.json 已存在但读不出可用页面，本次启动用默认页渲染，未覆盖你的原有文件。原文件已备份到同目录 data.bak.json，修复后可直接用备份恢复。";

export class SettingsRepository {
  private current: HomeDeckSettings;
  private readonly listeners = new Set<(settings: HomeDeckSettings) => void>();
  private saveTimer: number | null = null;
  private pendingSave: Promise<void> | null = null;
  private resolveSave: (() => void) | null = null;
  private forbidden = false;

  constructor(
    private readonly app: App,
    private readonly manifest: PluginManifest,
    private readonly storage: PluginStorage,
    private readonly deps: SettingsDeps,
    private readonly persist?: SafeWriteAdapter
  ) {
    this.current = this.defaults();
  }

  get settings(): HomeDeckSettings {
    return this.current;
  }

  /** 本会话禁止把内存设置写回 data.json（保护模式时为 true）。 */
  get overwriteForbidden(): boolean {
    return this.forbidden;
  }

  get pluginDir(): string {
    return normalizePath(this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`);
  }

  async load(): Promise<LegacyImportResult> {
    let raw: unknown = null;
    try {
      raw = await this.storage.loadData();
    } catch (error) {
      console.error("Home Deck: failed to read data.json", error);
      raw = null;
    }
    if (hasUsableData(raw)) {
      const result = migrateRawSettings(await this.withLegacyLoaderSettings(raw), this.deps);
      this.current = result.settings;
      this.forbidden = false;
      if (result.migrated) {
        try {
          await this.saveNow();
        } catch (error) {
          console.error("Home Deck: failed to persist schema upgrade", error);
        }
      }
      return { imported: false };
    }

    const fileExists = this.storage.exists ? await this.storage.exists() : false;
    if (fileExists) {
      return this.protectExistingFile();
    }

    const legacy = await this.readLegacy();
    if (!legacy) {
      this.current = this.defaults();
      this.forbidden = false;
      return { imported: false, reason: "no-legacy-data" };
    }
    return this.importLegacyPayload(legacy);
  }

  /**
   * 保护模式：文件存在但读不出页面 → 只备份原字节，不写回磁盘。
   * 内存里仍可用默认页渲染，本会话禁止覆盖。
   */
  private async protectExistingFile(): Promise<LegacyImportResult> {
    try {
      if (this.persist) {
        await backupExistingFile(this.persist, normalizePath(`${this.pluginDir}/data.json`), normalizePath(`${this.pluginDir}/data.bak.json`));
      } else {
        console.warn("Home Deck: data.json exists but is unusable; no persist adapter to back it up");
      }
    } catch (error) {
      console.error("Home Deck: failed to back up existing data.json", error);
    }
    this.current = this.defaults();
    this.forbidden = true;
    for (const listener of [...this.listeners]) listener(this.current);
    return {
      imported: false,
      protectedExistingFile: true,
      notice: PROTECTION_NOTICE,
      reason: "existing-data-unusable"
    };
  }

  /** 设置页“从旧版导入”按钮：重新读取并替换当前设置。 */
  async importLegacy(): Promise<LegacyImportResult> {
    const legacy = await this.readLegacy();
    if (!legacy) return { imported: false, reason: "no-legacy-data" };
    return this.importLegacyPayload(legacy);
  }

  update(mutator: (settings: HomeDeckSettings) => void): HomeDeckSettings {
    mutator(this.current);
    for (const listener of [...this.listeners]) listener(this.current);
    return this.current;
  }

  replace(settings: HomeDeckSettings): void {
    this.current = settings;
    for (const listener of [...this.listeners]) listener(this.current);
  }

  subscribe(listener: (settings: HomeDeckSettings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 合并短时间内的多次保存，避免拖拽/打卡时频繁写盘。 */
  saveSoon(): Promise<void> {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    if (!this.pendingSave) {
      this.pendingSave = new Promise<void>((resolve) => {
        this.resolveSave = resolve;
      });
    }
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      const resolve = this.resolveSave;
      this.pendingSave = null;
      this.resolveSave = null;
      this.saveNow()
        .catch((error) => console.error("Home Deck: failed to save settings", error))
        .finally(() => resolve?.());
    }, 200);
    return this.pendingSave;
  }

  async saveNow(): Promise<void> {
    if (this.forbidden) {
      console.warn("Home Deck: overwrite forbidden, data.json on disk keeps its original bytes");
      return;
    }
    if (this.persist) {
      const dir = this.pluginDir;
      // 第 5 参现用作备份的 tmp 路径（bak 走 tmp+remove+rename）；data.json 直接整文件写入。
      await backupAndAtomicWrite(
        this.persist,
        normalizePath(`${dir}/data.json`),
        JSON.stringify(this.current, null, 2),
        normalizePath(`${dir}/data.bak.json`),
        normalizePath(`${dir}/data.bak.json.tmp`)
      );
      return;
    }
    await this.storage.saveData(this.current);
  }

  async flush(): Promise<void> {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const resolve = this.resolveSave;
    this.pendingSave = null;
    this.resolveSave = null;
    try {
      await this.saveNow();
    } catch (error) {
      console.error("Home Deck: failed to flush settings", error);
    } finally {
      resolve?.();
    }
  }

  private defaults(): HomeDeckSettings {
    const page = this.deps.createDefaultPage();
    return { ...DEFAULT_SETTINGS, pages: [page], activePageId: page.id, version: DATA_SCHEMA_VERSION };
  }

  /**
   * v2 数据迁移时曾丢掉自定义组件字段；如果旧插件数据还在，只补回这三个字段，
   * 避免用户升级后丢失自定义组件目录和“已加入过”的记录。
   */
  private async withLegacyLoaderSettings(raw: unknown): Promise<unknown> {
    if (!isRecord(raw) || typeof raw.customWidgetsFolder === "string") return raw;
    const legacy = await this.readLegacy();
    if (!legacy || !isRecord(legacy.raw)) return raw;
    return {
      ...raw,
      customWidgetsFolder: legacy.raw.customWidgetsFolder,
      autoAddCustomWidgets: legacy.raw.autoAddCustomWidgets,
      seenCustomWidgetKinds: legacy.raw.seenCustomWidgetKinds
    };
  }

  private async readLegacy(): Promise<LegacyPayload | null> {
    const adapter = this.app.vault.adapter;
    for (const source of LEGACY_IDS) {
      const path = normalizePath(`${this.app.vault.configDir}/plugins/${source}/data.json`);
      try {
        if (!(await adapter.exists(path))) continue;
        const parsed = JSON.parse(await adapter.read(path)) as unknown;
        if (hasUsableData(parsed)) return { source, raw: parsed };
      } catch (error) {
        console.error(`Home Deck: failed to read legacy data of ${source}`, error);
      }
    }
    return null;
  }

  private async importLegacyPayload(legacy: LegacyPayload): Promise<LegacyImportResult> {
    try {
      await this.backupLegacy(legacy.raw);
    } catch (error) {
      console.error("Home Deck: failed to back up legacy data", error);
      this.current = this.defaults();
      return { imported: false, reason: "backup-failed" };
    }
    this.current = migrateRawSettings(legacy.raw, this.deps, legacy.source).settings;
    this.forbidden = false;
    try {
      await this.saveNow();
    } catch (error) {
      // 迁移结果仍在内存中可用；下次保存会重试，不能让插件加载失败。
      console.error("Home Deck: failed to persist migrated settings", error);
    }
    for (const listener of [...this.listeners]) listener(this.current);
    return { imported: true, source: legacy.source };
  }

  private async backupLegacy(raw: unknown): Promise<void> {
    const adapter = this.app.vault.adapter;
    const dir = this.pluginDir;
    try {
      await adapter.mkdir(dir);
    } catch {
      // 目录已存在时忽略。
    }
    const backupPath = normalizePath(`${dir}/data.pre-migration.json`);
    await adapter.write(backupPath, JSON.stringify(raw, null, 2));
  }
}
