import { formatAt } from "./cron/schedule.js";
import { inlineCode } from "./markdown.js";

export interface QuotaWindow {
  name?: string;
  /** Unix 毫秒。 */
  startAt: number;
  endAt: number;
  /** 1 表示已用 100%。 */
  usedRatio: number;
  used?: number;
  limit?: number;
  unit?: string;
}

const timeUnits = [[604_800, "周"], [86_400, "天"], [3_600, "小时"], [60, "分钟"], [1, "秒"]] as const;
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });

function compareText(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

export function formatQuotaWindows(windows: readonly QuotaWindow[], timeZone: string): string {
  const rows = windows.map(window => {
    const duration = window.endAt - window.startAt;
    const seconds = duration / 1000;
    const [size, unit] = timeUnits.find(([size]) => seconds % size === 0) ?? [1, "秒"];
    const name = window.name ?? "";
    const label = name ? inlineCode(name) + " · " : "";
    const values: string[] = [];
    if (window.used !== undefined) values.push(String(window.used));
    if (window.limit !== undefined) values.push(window.used === undefined ? `上限 ${window.limit}` : String(window.limit));
    const amount = values.length ? `（${values.join(" / ")}${window.unit ? " " + inlineCode(window.unit) : ""}）` : "";
    const usage = `已用 ${percent.format(window.usedRatio)}${amount}`;
    const period = `${formatAt(window.startAt, timeZone)} 至 ${formatAt(window.endAt, timeZone)}`;
    const text = `- ${label}${seconds / size} ${unit} · ${usage} · ${period}`;
    return { duration, endAt: window.endAt, name, text };
  }).sort((a, b) => a.duration - b.duration || a.endAt - b.endAt ||
    compareText(a.name, b.name) || compareText(a.text, b.text));
  return [`**订阅额度**（${inlineCode(timeZone)}）`, rows.map(row => row.text).join("\n")].join("\n\n");
}
