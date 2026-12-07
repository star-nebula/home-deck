import { Notice, Setting, TFile } from "obsidian";
import { addNumberSetting, addPathSetting } from "../ui/settingHelpers";
import { findDailyNote, formatIsoDate, getDailyNoteSettings, getOrCreateDailyNote, isInScope, isExcluded } from "../utils/vault";
import { toIsoDate } from "../utils/date";
import { WidgetDefinition, clampInt, normalizeWith } from "./types";

export interface DiaryConfig extends Record<string, unknown> {
  folder: string;
  excludeFolders: string[];
  limit: number;
  showStats: boolean;
  showPreview: boolean;
  /** 新建日记文件名格式（moment 格式串）；空串 = 跟随核心「每日笔记」插件。 */
  dateFormat: string;
  /** 当前选中的年份芯片；空串 = 全部年份。 */
  year: string;
}

const DEFAULTS: DiaryConfig = {
  folder: "",
  excludeFolders: [],
  limit: 30,
  showStats: true,
  showPreview: true,
  dateFormat: "",
  year: ""
};

interface DiaryEntry {
  file: TFile;
  date: string;
  year: string;
  preview: string;
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

type DatePart = "Y" | "M" | "D";

interface DatePattern {
  regex: RegExp;
  /** 正则捕获组对应的日期部分，按捕获顺序。 */
  order: DatePart[];
}

interface DateMatch {
  index: number;
  date: string | null;
}

/** 文件名里任意位置可出现的常见日期形态；前后不允许再接数字。 */
const BUILTIN_DATE_PATTERNS: DatePattern[] = [
  { regex: /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/, order: ["Y", "M", "D"] },
  { regex: /(?<!\d)(\d{4})_(\d{2})_(\d{2})(?!\d)/, order: ["Y", "M", "D"] },
  { regex: /(?<!\d)(\d{4})\.(\d{2})\.(\d{2})(?!\d)/, order: ["Y", "M", "D"] },
  { regex: /(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)/, order: ["Y", "M", "D"] },
  { regex: /(?<!\d)(\d{4})年(\d{1,2})月(\d{1,2})日/, order: ["Y", "M", "D"] }
];

/** moment 格式串里的日期占位符（按长度从长到短匹配）。 */
const FORMAT_TOKENS: Array<{ token: string; pattern: string; part: DatePart | null }> = [
  { token: "YYYY", pattern: "(\\d{4})", part: "Y" },
  { token: "YYYYY", pattern: "(\\d{5})", part: "Y" },
  { token: "MMMM", pattern: "(?:[^\\d\\s]+?)", part: null },
  { token: "MMM", pattern: "(?:[^\\d\\s]+?)", part: null },
  { token: "YY", pattern: "(\\d{2})", part: "Y" },
  { token: "MM", pattern: "(\\d{2})", part: "M" },
  { token: "DD", pattern: "(\\d{2})", part: "D" },
  { token: "ddd", pattern: "(?:[^\\d\\s]+?)", part: null },
  { token: "dd", pattern: "(?:[^\\d\\s]+?)", part: null },
  { token: "M", pattern: "(\\d{1,2})", part: "M" },
  { token: "D", pattern: "(\\d{1,2})", part: "D" },
  { token: "d", pattern: "(?:[^\\d\\s]+?)", part: null }
];
FORMAT_TOKENS.sort((a, b) => b.token.length - a.token.length);

function escapeRegex(char: string): string {
  return char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 把 moment 格式串转成用于在文件名里搜索日期的正则；缺少年月日占位符时返回 null。 */
function patternFromFormat(format: string): DatePattern | null {
  if (!format) return null;
  let source = "";
  const order: DatePart[] = [];
  let index = 0;
  while (index < format.length) {
    const token = FORMAT_TOKENS.find((entry) => format.startsWith(entry.token, index));
    if (token) {
      source += token.pattern;
      if (token.part) order.push(token.part);
      index += token.token.length;
    } else {
      source += escapeRegex(format[index]);
      index += 1;
    }
  }
  if (!order.includes("Y") || !order.includes("M") || !order.includes("D")) return null;
  return { regex: new RegExp(`(?<!\\d)${source}(?!\\d)`), order };
}

/** 校验年月日真实存在，返回 ISO 日期；非法（如 2 月 30 日、13 月）返回 null。 */
function normalizeDate(yearRaw?: string, monthRaw?: string, dayRaw?: string): string | null {
  if (!yearRaw || !monthRaw || !dayRaw) return null;
  const year = yearRaw.length <= 2 ? 2000 + Number(yearRaw) : Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  if (!Number.isInteger(year) || year < 1000 || year > 9999) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > new Date(year, month, 0).getDate()) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function collectMatches(basename: string, pattern: DatePattern): DateMatch[] {
  const regex = new RegExp(pattern.regex.source, `${pattern.regex.flags.replace(/g/g, "")}g`);
  const matches: DateMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(basename)) !== null) {
    const parts: Partial<Record<DatePart, string>> = {};
    pattern.order.forEach((part, group) => {
      parts[part] = match![group + 1];
    });
    matches.push({ index: match.index, date: normalizeDate(parts.Y, parts.M, parts.D) });
    if (match[0].length === 0) regex.lastIndex += 1;
  }
  return matches;
}

export interface DiaryDateScan {
  /** 识别到的 ISO 日期；识别不到为 null。 */
  date: string | null;
  /** 文件名里出现了日期形状但日期不存在（如 2026-02-30）的次数。 */
  invalid: number;
}

/**
 * 从文件名（不含扩展名）中提取日期：内置形态在任意位置搜索，配置了 dateFormat 时
 * 再按该格式搜索；多个命中取最靠前的一个，日期不存在的命中跳过。
 */
export function scanDiaryBasename(basename: string, dateFormat = ""): DiaryDateScan {
  const patterns = [...BUILTIN_DATE_PATTERNS];
  const custom = patternFromFormat(dateFormat.trim());
  if (custom) patterns.unshift(custom);
  const matches = patterns.flatMap((pattern) => collectMatches(basename, pattern));
  matches.sort((a, b) => a.index - b.index);
  let invalid = 0;
  for (const match of matches) {
    if (match.date) return { date: match.date, invalid };
    invalid += 1;
  }
  return { date: null, invalid };
}

export function dateFromBasename(basename: string, dateFormat = ""): string | null {
  return scanDiaryBasename(basename, dateFormat).date;
}

function weekdayLabel(date: string): string {
  return WEEKDAYS[new Date(`${date}T00:00:00`).getDay()] ?? "";
}

/* 首句预览：跳过 frontmatter / 空行 / 标题 / 引用 / 表格 / 代码块，取首条有内容的行截 40 字。 */
function firstSentencePreview(text: string): string {
  const lines = String(text ?? "").split("\n");
  let inFrontmatter = false;
  let fmClosed = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!fmClosed) {
      if (line === "---") {
        inFrontmatter = !inFrontmatter;
        fmClosed = !inFrontmatter;
        continue;
      }
      if (inFrontmatter) continue;
      fmClosed = true;
    }
    if (!line || line.startsWith("#") || line.startsWith(">") || line.startsWith("|") || line.startsWith("```")) continue;
    return line.length > 40 ? `${line.slice(0, 40)}…` : line;
  }
  return "";
}

export const diaryWidget: WidgetDefinition<DiaryConfig> = {
  kind: "diary",
  name: "日记",
  description: "自动聚合日记文件夹：统计概览 + 年份过滤 + 分组列表，点击打开；可一键写今日日记。",
  icon: "book-open",
  accent: "#0d9488",
  defaultSize: { w: 5, h: 8 },
  liveRefresh: false,
  defaultConfig: () => ({ ...DEFAULTS, excludeFolders: [] }),
  normalizeConfig: (raw) => {
    const config = normalizeWith(DEFAULTS, raw);
    config.limit = clampInt(config.limit, 5, 500, DEFAULTS.limit);
    config.showStats = config.showStats === true;
    config.showPreview = config.showPreview === true;
    config.dateFormat = typeof raw.dateFormat === "string" ? raw.dateFormat.trim() : "";
    config.year = typeof config.year === "string" ? config.year : "";
    return config;
  },

  render(body, ctx) {
    const { app, config } = ctx;
    const root = body.createDiv({ cls: "hp-diary" });
    body = root;
    const settings = getDailyNoteSettings(app);
    // 未配置时跟随核心「每日笔记」插件的文件夹，让组件开箱即用。
    const folder = config.folder.trim() || settings.folder;
    // 识别与新建都跟随本组件的日期格式；留空时跟随核心插件（再空为 YYYY-MM-DD）。
    const dateFormat = config.dateFormat.trim() || settings.format;
    const entries: DiaryEntry[] = [];
    let invalidDates = 0;
    const candidates = folder ? ctx.services.vault.getFilesUnder(folder) : ctx.getMarkdownFiles();
    for (const file of candidates) {
      if (!isInScope(file, folder) || isExcluded(file, config.excludeFolders)) continue;
      const scan = scanDiaryBasename(file.basename, dateFormat);
      if (!scan.date) {
        if (scan.invalid > 0) invalidDates += 1;
        continue;
      }
      entries.push({ file, date: scan.date, year: scan.date.slice(0, 4), preview: "" });
    }
    // 名字不含日期的兜底：今天的日记可能叫别的格式（跟随每日笔记插件日期格式）。
    const today = toIsoDate(new Date());
    if (!entries.some((entry) => entry.date === today) && folder) {
      const todayNote = findDailyNote(app, today, ctx.getMarkdownByBasename());
      if (todayNote && isInScope(todayNote, folder) && !isExcluded(todayNote, config.excludeFolders)) {
        entries.push({ file: todayNote, date: today, year: today.slice(0, 4), preview: "" });
      }
    }
    entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

    const shown = config.year ? entries.filter((entry) => entry.year === config.year) : entries;
    ctx.setSubtitle(
      `${folder || "全库"} · 识别 ${entries.length} 篇${invalidDates > 0 ? `，跳过 ${invalidDates} 个日期不合法` : ""}`
    );
    ctx.addHeaderAction("pencil-line", "写今日日记", () => {
      void getOrCreateDailyNote(ctx.app, today, { folder, format: dateFormat })
        .then((file) => ctx.openPath(file.path))
        .catch((error: unknown) => {
          // 失败必须可见：报人话 + 按当前格式算出来的目标文件名，方便用户对出是哪条配置的问题。
          const detail = error instanceof Error ? error.message : String(error);
          new Notice(`写今日日记失败：${detail}（按当前格式会生成 "${dateFormat.trim() ? formatIsoDate(today, dateFormat) : settings.format}"）`);
        });
    });
    ctx.onVaultChange((change) => {
      if (change.reason === "metadata") return;
      const relevant = change.paths.some((path) => {
        if (!path.toLowerCase().endsWith(".md")) return false;
        return !folder || path === folder || path.startsWith(`${folder}/`);
      });
      if (relevant) ctx.scheduleIdle(() => ctx.rerender(), 1_000);
    });

    // 统计瓦片：总数 / 最近一篇 / 本月 / 年份跨度。
    if (config.showStats && entries.length > 0) {
      const thisMonth = today.slice(0, 7);
      const years = [...new Set(entries.map((entry) => entry.year))].sort();
      const kpis = body.createDiv({ cls: "hp-kpis" });
      const tiles: Array<[string, string]> = [
        [`${entries.length} 篇`, "日记总数"],
        [entries[0]?.date ?? "—", "最近一篇"],
        [`${entries.filter((entry) => entry.date.startsWith(thisMonth)).length} 篇`, "本月"],
        [years.length > 1 ? `${years[0]}–${years[years.length - 1]}` : years[0] ?? "—", "年份"]
      ];
      for (const [value, label] of tiles) {
        const kpi = kpis.createDiv({ cls: "hp-kpi" });
        kpi.createDiv({ cls: "hp-kpi-value", text: value });
        kpi.createDiv({ cls: "hp-kpi-label", text: label });
      }
    }

    // 年份芯片过滤（再点同芯片恢复全部）。
    if (entries.length > 0) {
      const byYear = new Map<string, number>();
      for (const entry of entries) byYear.set(entry.year, (byYear.get(entry.year) ?? 0) + 1);
      const filters = body.createDiv({ cls: "hp-filter-row" });
      const segmented = filters.createDiv({ cls: "hp-segmented" });
      const chip = (label: string, year: string, count?: number) => {
        const button = segmented.createEl("button", {
          cls: `hp-segment${config.year === year ? " is-active" : ""}`,
          attr: { type: "button" }
        });
        button.createSpan({ text: label });
        if (count !== undefined) button.createSpan({ cls: "hp-segment-count", text: String(count) });
        button.addEventListener("click", () => {
          if (config.year === year) {
            void ctx.saveConfig({ year: "" }).then(() => ctx.rerender());
            return;
          }
          void ctx.saveConfig({ year }).then(() => ctx.rerender());
        });
      };
      chip("全部", "");
      for (const year of [...byYear.keys()].sort().reverse()) chip(year, year, byYear.get(year));
    }

    // 年份分组列表：最新在前，点击打开。
    const list = body.createDiv({ cls: "hp-list" });
    if (entries.length === 0) {
      list.createDiv({
        cls: "hp-empty",
        text: folder
          ? `${folder} 下还没有日记（文件名里出现 YYYY-MM-DD / YYYY_MM_DD / YYYY.MM.DD / YYYYMMDD / YYYY年M月D日 即自动进这里）`
          : "还没有日记"
      });
      return;
    }
    if (shown.length === 0) {
      list.createDiv({ cls: "hp-empty", text: "该年份暂无日记" });
      return;
    }

    const groups = new Map<string, DiaryEntry[]>();
    for (const entry of shown) {
      const bucket = groups.get(entry.year) ?? [];
      bucket.push(entry);
      groups.set(entry.year, bucket);
    }
    let rendered = 0;
    let truncated = false;
    for (const year of [...groups.keys()].sort().reverse()) {
      const group = groups.get(year)!;
      const head = list.createDiv({ cls: "hp-diary-group-head" });
      head.createSpan({ cls: "hp-diary-group-name", text: `${year} 年` });
      head.createSpan({ cls: "hp-diary-group-count", text: `${group.length} 篇` });
      for (const entry of group) {
        if (rendered >= config.limit) {
          truncated = true;
          break;
        }
        rendered++;
        const row = list.createDiv({ cls: "hp-list-row hp-diary-row is-clickable", attr: { title: entry.file.path } });
        const text = row.createDiv({ cls: "hp-list-text" });
        const title = text.createDiv({ cls: "hp-list-title" });
        title.createSpan({ text: entry.date });
        const weekday = weekdayLabel(entry.date);
        if (weekday) title.createSpan({ cls: "hp-diary-weekday", text: weekday });
        if (entry.date === today) title.createSpan({ cls: "hp-diary-today", text: "今天" });
        if (config.showPreview) {
          void app.vault.cachedRead(entry.file).then((content) => {
            if (!ctx.isAlive()) return;
            const preview = firstSentencePreview(content);
            if (preview) text.createDiv({ cls: "hp-list-sub hp-diary-preview", text: preview });
          });
        }
        row.addEventListener("click", (event) => void ctx.openPath(entry.file.path, { event }));
      }
      if (truncated) break;
    }
    // 列表被条数上限截断时明说，避免「全部」看起来缺年份。
    if (truncated) {
      list.createDiv({
        cls: "hp-empty",
        text: `已按「最多显示条数」（${config.limit}）截断，仅显示最新 ${rendered} 篇；可在组件设置里调大上限。`
      });
    }
  },

  renderSettings(container, ctx) {
    const { config } = ctx;
    const settings = getDailyNoteSettings(ctx.app);
    addPathSetting(container, ctx.app, {
      name: "日记文件夹",
      desc: settings.folder ? `留空跟随核心「每日笔记」插件（当前：${settings.folder}）。` : "留空为全库。",
      value: config.folder,
      suggest: { files: false, folders: true },
      onChange: (value) => ctx.update({ folder: value })
    });
    addNumberSetting(container, { name: "最多显示条数", value: config.limit, min: 5, max: 500, onChange: (value) => ctx.update({ limit: value }) });
    new Setting(container)
      .setName("新建日记文件名格式")
      .setDesc("moment 格式，例如 YYYY-MM-DD；白名单外字符（daily-、. 等）按字面量输出，也可用 [daily] 包字面量；要字面单个大写 D（如前缀 D-）写 [D]-，否则 D 按日号输出；留空跟随核心「每日笔记」插件。")
      .addText((text) => {
        // 实时预览与「写今日日记」共用 vault.ts 的 formatIsoDate（同一套转义逻辑）。
        const preview = text.inputEl.parentElement?.createDiv({ cls: "hp-diary-format-preview" });
        const paint = (value: string): void => {
          const format = value.trim();
          preview?.setText(
            format
              ? `今日会生成：${formatIsoDate(toIsoDate(new Date()), format)}.md`
              : "跟随 Obsidian 每日笔记设置"
          );
        };
        paint(config.dateFormat);
        text
          .setValue(config.dateFormat)
          .setPlaceholder("YYYY-MM-DD")
          .onChange((value) => {
            ctx.update({ dateFormat: value.trim() });
            paint(value);
          });
        text.inputEl.addClass("hp-setting-input-wide");
      });
    new Setting(container)
      .setName("识别规则")
      .setDesc("文件名里出现 YYYY-MM-DD / YYYY_MM_DD / YYYY.MM.DD / YYYYMMDD / YYYY年M月D日 即计入，前后可以有前缀（daily-、日记- 等）。");
    new Setting(container).setName("统计瓦片").setDesc("日记总数 / 最近一篇 / 本月 / 年份跨度。")
      .addToggle((toggle) => toggle.setValue(config.showStats).onChange((value) => ctx.update({ showStats: value })));
    new Setting(container).setName("首句预览").setDesc("日记行下方显示正文第一句话（截 40 字）。")
      .addToggle((toggle) => toggle.setValue(config.showPreview).onChange((value) => ctx.update({ showPreview: value })));
  }
};
