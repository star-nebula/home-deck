import { App, Keymap, Notice, TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import { isExcludedPath, isPathUnder } from "./paths";

type InternalPluginsApp = App & {
  internalPlugins?: {
    getPluginById?: (id: string) => { enabled?: boolean; instance?: Record<string, unknown> } | undefined;
  };
  commands?: { executeCommandById?: (id: string) => boolean };
};

type ObsidianMoment = (input?: string | Date, format?: string, strict?: boolean) => {
  isValid(): boolean;
  format(format: string): string;
  toDate(): Date;
};

/** 打开库内文件；ctrl/cmd 点击或 newLeaf=true 时在新标签页打开。可定位到某一行。 */
export async function openPath(
  app: App,
  path: string,
  options: { line?: number; event?: MouseEvent | KeyboardEvent; newLeaf?: boolean } = {}
): Promise<void> {
  const target = app.vault.getAbstractFileByPath(normalizePath(path));
  if (target instanceof TFolder) {
    revealFolder(app, target);
    return;
  }
  if (!(target instanceof TFile)) {
    new Notice(`文件不存在：${path}`);
    return;
  }
  const newLeaf = options.newLeaf ?? (options.event ? Keymap.isModEvent(options.event) : false);
  const leaf = app.workspace.getLeaf(newLeaf ? "tab" : false);
  await leaf.openFile(target, options.line !== undefined ? { eState: { line: options.line } } : undefined);
}

export function revealFolder(app: App, folder: TFolder): void {
  const explorer = (app as InternalPluginsApp).internalPlugins?.getPluginById?.("file-explorer");
  const instance = explorer?.instance as { revealInFolder?: (file: TAbstractFile) => void } | undefined;
  if (instance?.revealInFolder) {
    instance.revealInFolder(folder);
    return;
  }
  new Notice(`文件夹：${folder.path}`);
}

export function isInScope(file: TFile, scope: string): boolean {
  return isPathUnder(file.path, scope);
}

export function isExcluded(file: TFile, excludes: string[]): boolean {
  return isExcludedPath(file.path, excludes);
}

export function stripFrontmatter(source: string): string {
  return source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

export async function ensureFolder(app: App, folder: string): Promise<void> {
  const normalized = normalizePath(folder);
  if (!normalized || normalized === "/") return;
  if (app.vault.getAbstractFileByPath(normalized)) return;
  try {
    await app.vault.createFolder(normalized);
  } catch {
    // 已存在（并发创建）时忽略。
  }
}

export function basenameOf(path: string): string {
  const name = path.split("/").pop() ?? path;
  return name.replace(/\.[^.]+$/, "");
}

// ---- Daily Note ----------------------------------------------------------

export function getDailyNoteSettings(app: App): { folder: string; format: string; template: string } {
  const plugin = (app as InternalPluginsApp).internalPlugins?.getPluginById?.("daily-notes");
  const options = (plugin?.instance as { options?: Record<string, unknown> } | undefined)?.options ?? {};
  const folder = typeof options.folder === "string" ? options.folder.trim().replace(/\/+$/g, "") : "";
  const format = typeof options.format === "string" && options.format.trim() ? options.format.trim() : "YYYY-MM-DD";
  const template = typeof options.template === "string" ? options.template.trim() : "";
  return { folder, format, template };
}

function getMoment(): ObsidianMoment | undefined {
  return (window as unknown as { moment?: ObsidianMoment }).moment;
}

/**
 * moment 输出 token 白名单（家族内按最长优先尝试）：YYYY YY MMMM MMM MM M DD D dddd ddd dd d。
 * 取舍（必须在注释里写明）：
 * - `D`（不带前导零的日）**纳入**：设置项写明是 moment 格式，标准 token 必须生效，
 *   否则 `YYYY年M月D日` 会生成 `2026年12月D日.md` 这种连内置识别都认不回的文件名。
 *   代价：以前把单独的 `D` 当字面量的写法（如 `D-YYYY.MM.DD`）升级后会变成
 *   `8-2026.12.08`（日号）；需要字面 `D` 请显式写 `[D]-YYYY.MM.DD`。
 * - `YYYYY`（5 位年）只用于文件名识别（diary.ts 的 FORMAT_TOKENS），不是 moment 的输出 token，不纳入。
 * - 冷门 moment token（`Do`、`wo` 等序数词）会按字面量输出；对文件名场景可接受。
 * 白名单外的字符（含 `-` `.` `_` 中文）包进 moment 的 `[...]` 字面量；`[` → `[[]`、`]` → `[]]`；
 * 已有成对的 `[...]` 段原样保留，段内的 `[` 通过「闭合段 + `[[]` + 重开段」转义。
 * 额外规则（词法层无法回避）：连续的 ASCII 字母作为一段整体判断——只有当整段能被白名单 token
 * 完全切分（最长优先、带回溯）时才按 token 输出，否则整段转成字面量。否则 `daily-` 里的 `d`、
 * `May` 里的 `M` 会被当成 token，`daily-YYYY-MM-DD` 就修不好了。
 */
const MOMENT_FORMAT_TOKENS = ["YYYY", "dddd", "MMMM", "ddd", "MMM", "YY", "MM", "DD", "D", "dd", "M", "d"];

/** 判断一段连续字母能否被白名单 token 完全切分（最长优先）。 */
function segmentFormatRun(run: string): boolean {
  if (!run) return true;
  for (const token of MOMENT_FORMAT_TOKENS) {
    if (run.startsWith(token) && segmentFormatRun(run.slice(token.length))) return true;
  }
  return false;
}

/** 把用户填的 moment 格式串里非 token 字符统一转成 [...] 字面量；已有 [...] 段原样保留。 */
export function escapeDateFormatLiterals(format: string): string {
  let out = "";
  let index = 0;
  while (index < format.length) {
    if (format[index] === "[") {
      const end = format.indexOf("]", index + 1);
      if (end !== -1) {
        const parts = format.slice(index + 1, end).split("[");
        out += `[${parts[0]}]`;
        for (let i = 1; i < parts.length; i++) out += `[[][${parts[i]}]`;
        index = end + 1;
        continue;
      }
    }
    const run = /^[A-Za-z]+/.exec(format.slice(index))?.[0];
    if (run) {
      out += segmentFormatRun(run) ? run : `[${run}]`;
      index += run.length;
      continue;
    }
    out += `[${format[index]}]`;
    index += 1;
  }
  return out;
}

const WINDOWS_RESERVED_STEMS = new Set([
  "CON", "PRN", "AUX", "NUL",
  ...Array.from({ length: 9 }, (_, i) => [`COM${i + 1}`, `LPT${i + 1}`]).flat()
]);

/** 校验生成的日记文件名（不含扩展名）：不合法返回人话原因，合法返回 null。 */
export function validateDailyBasename(basename: string): string | null {
  if (!basename.trim()) return "文件名为空";
  if (basename.includes("/")) return "含路径分隔符 /";
  if (/[\\:*?"<>|]/.test(basename)) return "含非法字符（\\ : * ? \" < > |）";
  if (basename.includes("..")) return "含连续点号 ..";
  if (WINDOWS_RESERVED_STEMS.has(basename.toUpperCase().split(".")[0])) return "是 Windows 保留设备名";
  return null;
}

/** 无 moment 时按白名单数字占位符渲染转义后的格式串；[...] 字面量段剥掉方括号后原样保留。 */
function renderEscapedTokens(escaped: string, parts: Record<string, string>): string {
  const tokens = ["YYYY", "YY", "MM", "DD", "D", "M"];
  let out = "";
  let index = 0;
  while (index < escaped.length) {
    if (escaped[index] === "[") {
      const end = escaped.indexOf("]", index + 1);
      if (end === -1) {
        out += escaped.slice(index + 1);
        break;
      }
      out += escaped.slice(index + 1, end);
      index = end + 1;
      continue;
    }
    const token = tokens.find((entry) => escaped.startsWith(entry, index));
    if (token) {
      out += parts[token] ?? token;
      index += token.length;
      continue;
    }
    out += escaped[index];
    index += 1;
  }
  return out;
}

/** 用 moment 把 ISO 日期渲染成目标格式（先做字面量转义，白名单 token 才参与格式化）；
 *  无 moment（测试环境）时走简化 fallback。导出供设置预览与写入共用同一套逻辑。 */
export function formatIsoDate(isoDate: string, format: string): string {
  const escaped = escapeDateFormatLiterals(format);
  const moment = getMoment();
  if (moment) {
    const parsed = moment(isoDate, "YYYY-MM-DD", true);
    if (parsed.isValid()) return parsed.format(escaped);
  }
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return isoDate;
  const [, year, month, day] = match;
  const parts: Record<string, string> = {
    YYYY: year,
    YY: year.slice(2),
    MM: month,
    M: String(Number(month)),
    DD: day,
    D: String(Number(day))
  };
  return renderEscapedTokens(escaped, parts);
}

/** 某天日记的“应有”文件名（不含扩展名），跟随核心 Daily Notes 插件的日期格式。 */
export function dailyNoteBasename(app: App, isoDate: string): string {
  return formatIsoDate(isoDate, getDailyNoteSettings(app).format);
}

export function findDailyNote(
  app: App,
  isoDate: string,
  markdownByBasename?: ReadonlyMap<string, TFile>
): TFile | null {
  const { folder } = getDailyNoteSettings(app);
  const basename = dailyNoteBasename(app, isoDate);
  const expected = normalizePath(folder ? `${folder}/${basename}.md` : `${basename}.md`);
  const direct = app.vault.getAbstractFileByPath(expected);
  if (direct instanceof TFile) return direct;
  // 兜底：全库找同名笔记（用户把日记挪过文件夹的情况）。
  if (markdownByBasename) return markdownByBasename.get(basename) ?? markdownByBasename.get(isoDate) ?? null;
  for (const file of app.vault.getMarkdownFiles()) {
    if (file.basename === basename || file.basename === isoDate) return file;
  }
  return null;
}

export interface DailyNoteOptions {
  /** 日记文件夹；不传则跟随核心插件，传空串表示库根。 */
  folder?: string;
  /** 文件名日期格式（moment 格式串）；不传则跟随核心插件。 */
  format?: string;
}

export async function getOrCreateDailyNote(app: App, isoDate: string, options: DailyNoteOptions = {}): Promise<TFile> {
  const settings = getDailyNoteSettings(app);
  // 不传覆盖项时保持旧行为：先按核心插件规则找已有笔记（含全库同名兜底）。
  if (options.folder === undefined && options.format === undefined) {
    const existing = findDailyNote(app, isoDate);
    if (existing) return existing;
  }
  const folder = (options.folder ?? settings.folder).trim().replace(/\/+$/g, "");
  const format = (options.format ?? "").trim() || settings.format;
  const basename = formatIsoDate(isoDate, format);
  const invalid = validateDailyBasename(basename);
  if (invalid) {
    // 不合法就不建文件：路径可能是非法的（如含 /），让上层用 Notice 把原因亮出来。
    throw new Error(`生成的日记文件名 "${basename}" 不合法：${invalid}`);
  }
  const path = normalizePath(folder ? `${folder}/${basename}.md` : `${basename}.md`);
  const direct = app.vault.getAbstractFileByPath(path);
  if (direct instanceof TFile) return direct;
  await ensureFolder(app, folder);
  let content = "";
  if (settings.template) {
    const templateFile = app.vault.getAbstractFileByPath(normalizePath(settings.template.endsWith(".md") ? settings.template : `${settings.template}.md`));
    if (templateFile instanceof TFile) {
      try {
        content = await app.vault.cachedRead(templateFile);
      } catch {
        content = "";
      }
    }
  }
  return app.vault.create(path, content);
}
