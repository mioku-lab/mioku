import * as fs from "node:fs";
import * as path from "node:path";
import { escapeHtml } from "../utils";
import { HELP_BACKGROUND_IMAGE_URL } from "../theme";
import type {
  AIUsageStatsLite,
  BotAccountStatus,
  DiskEntry,
  NetworkSample,
  ResourceStatus,
  StatusSnapshot,
  SystemInfo,
} from "./types";

const WIDTH = 760;
const NET_W = 624;
const NET_H = 96;
const NET_TOP = 8;

const ICONS: Record<string, string> = {
  cpu: '<path d="M12 20v2"/><path d="M12 2v2"/><path d="M17 20v2"/><path d="M17 2v2"/><path d="M2 12h2"/><path d="M2 17h2"/><path d="M2 7h2"/><path d="M20 12h2"/><path d="M20 17h2"/><path d="M20 7h2"/><path d="M7 20v2"/><path d="M7 2v2"/><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="8" y="8" width="8" height="8" rx="1"/>',
  "memory-stick": '<path d="M12 12v-2"/><path d="M12 18v-2"/><path d="M16 12v-2"/><path d="M16 18v-2"/><path d="M2 11h1.5"/><path d="M20 18v-2"/><path d="M20.5 11H22"/><path d="M4 18v-2"/><path d="M8 12v-2"/><path d="M8 18v-2"/><rect x="2" y="6" width="20" height="10" rx="2"/>',
  "arrow-down-up": '<path d="m3 16 4 4 4-4"/><path d="M7 20V4"/><path d="m21 8-4-4-4 4"/><path d="M17 4v16"/>',
  server: '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>',
  "hard-drive": '<path d="M10 16h.01"/><path d="M2.212 11.577a2 2 0 0 0-.212.896V18a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5.527a2 2 0 0 0-.212-.896L18.55 5.11A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><path d="M21.946 12.013H2.054"/><path d="M6 16h.01"/>',
  usb: '<circle cx="10" cy="7" r="1"/><circle cx="4" cy="20" r="1"/><path d="M4.7 19.3 19 5"/><path d="m21 3-3 1 2 2Z"/><path d="M9.26 7.68 5 12l2 5"/><path d="m10 14 5 2 3.5-3.5"/><path d="m18 12 1-1 1 1-1 1Z"/>',
};

function icon(name: string, size: number, color = "currentColor"): string {
  return `<svg class="ms-ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ""}</svg>`;
}

function clamp(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 100 ? 100 : n;
}

function fmtPercent(n: number, digits = 1): string {
  const value = clamp(n);
  if (value === 0) return "0%";
  if (value < 10) return `${value.toFixed(digits)}%`;
  return `${Math.round(value)}%`;
}

function pctNumber(n: number): string {
  return fmtPercent(n).replace("%", "");
}

/** 与展示文案一致的阈值取整，避免出现「85%」却按 84.5% 着色。 */
function shownPct(n: number): number {
  const value = clamp(n);
  return value >= 10 ? Math.round(value) : Number(value.toFixed(1));
}

function fmtNumber(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}K`;
  return n.toLocaleString("zh-CN");
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

function bytesParts(n: number, digits = 2): { num: string; unit: string } {
  const value = Number.isFinite(n) && n > 0 ? n : 0;
  if (value === 0) return { num: "0", unit: "B" };
  let unit = 0;
  let scaled = value;
  while (scaled >= 1024 && unit < BYTE_UNITS.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  return {
    num: unit === 0 ? String(Math.round(scaled)) : scaled.toFixed(digits),
    unit: BYTE_UNITS[unit],
  };
}

function fmtBytes(n: number, digits = 2): string {
  const part = bytesParts(n, digits);
  return `${part.num} ${part.unit}`;
}

function fmtGB(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return String(Number(n.toFixed(2)));
}

function fmtUptime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const minutes = total % 60;
  if (days > 0) return `${days} 天 ${hours} 小时 ${minutes} 分`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function timeParts(ts: number) {
  const date = new Date(ts);
  return {
    date: `${date.getFullYear()} / ${pad2(date.getMonth() + 1)} / ${pad2(date.getDate())}`,
    clock: `${pad2(date.getHours())}:${pad2(date.getMinutes())}`,
    stamp: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`,
  };
}

type Accent = "mint" | "cyan" | "violet";
type Tone = "mint" | "amber" | "rose" | "muted";
type RuntimeTone = "text" | "amber" | "muted";

let miokuIconCache: string | null = null;

/** 缓存插件自带的 Mioku 大葱图标，避免每次渲染都读盘。 */
function miokuIconSrc(): string {
  if (miokuIconCache !== null) return miokuIconCache;
  try {
    const file = path.join(import.meta.dirname, "..", "source", "mioku-icon.png");
    miokuIconCache = `data:image/png;base64,${fs.readFileSync(file).toString("base64")}`;
  } catch {
    miokuIconCache = "";
  }
  return miokuIconCache;
}

function sectionHeader(
  num: string,
  title: string,
  en: string,
  accent: Accent,
  hint = "",
): string {
  return `<div class="ms-sec">
    <span class="ms-sec__num" style="color:var(--${accent})">${num}</span>
    <h2 class="ms-sec__title">${escapeHtml(title)}</h2>
    <span class="ms-sec__en">${escapeHtml(en)}</span>
    <span class="ms-sec__rule"></span>
    ${hint ? `<span class="ms-sec__hint">${escapeHtml(hint)}</span>` : ""}
  </div>`;
}

function accountMeta(bot: BotAccountStatus): string {
  if (bot.adapter === "stdin") return "标准输入 · 本地适配器";
  const impl = (bot.implLabel || bot.framework || bot.adapter)
    .replace(/\s*\/\s*/g, " / ")
    .trim();
  const uin = bot.uin && bot.uin !== "stdin" ? bot.uin : "";
  return [impl, uin].filter(Boolean).join(" · ");
}

function renderAccount(bot: BotAccountStatus): string {
  const online = bot.online;
  const initial = escapeHtml((bot.nickname || "?").slice(0, 1).toUpperCase());
  const avatar = bot.avatarUrl
    ? `<img class="ms-account__avatar-img" src="${escapeHtml(bot.avatarUrl)}" alt="" loading="eager" onerror="this.style.visibility='hidden'">`
    : `<span class="ms-account__avatar-fallback">${initial}</span>`;
  const stats: Array<[string, number]> = [
    ["好友", bot.friendCount],
    ["群聊", bot.groupCount],
    ["接收", bot.receive],
    ["发送", bot.send],
  ];
  return `<article class="ms-account">
    <div class="ms-account__identity">
      <span class="ms-account__avatar">${avatar}<i class="ms-account__dot" style="background:${online ? "var(--online-dot)" : "var(--rose)"}"></i></span>
      <span class="ms-account__names">
        <span class="ms-account__name">${escapeHtml(bot.nickname || "Unknown Bot")}</span>
        <span class="ms-account__meta">${escapeHtml(accountMeta(bot))}</span>
      </span>
      <span class="ms-account__state" style="color:${online ? "var(--mint)" : "var(--rose)"}"><i></i>${online ? "在线" : "离线"}</span>
    </div>
    <span class="ms-account__divider"></span>
    <div class="ms-account__stats">${stats
      .map(
        ([label, value]) =>
          `<span class="ms-stat"><span class="ms-stat__label">${label}</span><span class="ms-stat__value">${fmtNumber(value)}</span></span>`,
      )
      .join("")}</div>
  </article>`;
}

function renderHero(snapshot: StatusSnapshot): string {
  const ts = timeParts(snapshot.generatedAt);
  const iconSrc = miokuIconSrc();
  const accounts = snapshot.bots.length
    ? `<div class="ms-accounts">${snapshot.bots.map(renderAccount).join("")}</div>`
    : "";
  return `<header class="ms-hero">
    <div class="ms-hero__art"></div>
    <div class="ms-hero__tint"></div>
    <div class="ms-hero__scrim"></div>
    <div class="ms-hero__glow"></div>
    <div class="ms-hero__content">
      <div class="ms-topbar">
        <div class="ms-brand">
          <span class="ms-brand__mark">${iconSrc ? `<img src="${iconSrc}" alt="Mioku">` : ""}</span>
          <span class="ms-brand__text">
            <span class="ms-brand__word">MIOKU</span>
            <span class="ms-brand__sub">STATUS BOARD</span>
          </span>
        </div>
        <div class="ms-topbar__time"><span>${ts.date}</span><span>${ts.clock}</span></div>
      </div>
      ${accounts}
      <div class="ms-strip"><span class="ms-strip__dot"></span>连续运行 ${escapeHtml(fmtUptime(snapshot.framework.uptimeMs))}</div>
    </div>
    <div class="ms-hero__rule"></div>
  </header>`;
}

type ResourceRow = {
  name: string;
  code: string;
  iconName: string;
  pct: number;
  number: string;
  sub: string;
  tone: Tone;
  rail: boolean;
};

function resourceTone(pct: number): Tone {
  if (pct >= 85) return "rose";
  if (pct >= 65) return "amber";
  return "mint";
}

function buildResourceRows(r: ResourceStatus): ResourceRow[] {
  const cpu = clamp(r.cpuPercent);
  const mem = clamp(r.memPercent);
  const hasSwap = r.swapTotalGB > 0;
  const swap = hasSwap ? clamp(r.swapPercent) : 0;
  const swapTone: Tone = !hasSwap
    ? "muted"
    : shownPct(swap) >= 85
      ? "rose"
      : swap > 0
        ? "amber"
        : "mint";
  const cpuSub = [r.cpuModelShort, `${r.cpuCores} 核`, r.cpuSpeedGHz]
    .filter(Boolean)
    .join(" · ");
  const memBase = `${fmtGB(r.memUsedGB)} / ${fmtGB(r.memTotalGB)} GB`;
  const memSub =
    r.memAvailableGB && r.memAvailableGB > 0
      ? `${memBase} · 可用 ${fmtGB(r.memAvailableGB)} GB`
      : r.memBuffCacheGB > 0
        ? `${memBase} · 缓存 ${fmtGB(r.memBuffCacheGB)} GB`
        : memBase;
  return [
    {
      name: "处理器",
      code: "CPU",
      iconName: "cpu",
      pct: cpu,
      number: pctNumber(cpu),
      sub: cpuSub,
      tone: resourceTone(shownPct(cpu)),
      rail: true,
    },
    {
      name: "内存",
      code: "MEMORY",
      iconName: "memory-stick",
      pct: mem,
      number: pctNumber(mem),
      sub: memSub,
      tone: resourceTone(shownPct(mem)),
      rail: true,
    },
    {
      name: "交换空间",
      code: "SWAP",
      iconName: "arrow-down-up",
      pct: swap,
      number: hasSwap ? pctNumber(swap) : "—",
      sub: hasSwap
        ? `${fmtGB(r.swapUsedGB)} / ${fmtGB(r.swapTotalGB)} GB · 可用 ${fmtGB(Math.max(0, r.swapTotalGB - r.swapUsedGB))} GB`
        : "未配置",
      tone: swapTone,
      rail: hasSwap && swap > 0,
    },
  ];
}

function renderResources(snapshot: StatusSnapshot, num: string): string {
  const rows = buildResourceRows(snapshot.resources);
  const body = rows
    .map(
      (row) => `<div class="ms-res__row">
        <div class="ms-res__head">
          <span class="ms-iconbox" style="color:var(--${row.tone});background:var(--${row.tone}-soft-2)">${icon(row.iconName, 15)}</span>
          <span class="ms-res__label">
            <span class="ms-res__title">
              <span class="ms-res__name">${row.name}</span>
              <span class="ms-res__code">${row.code}</span>
            </span>
            <span class="ms-res__sub">${escapeHtml(row.sub)}</span>
          </span>
          <span class="ms-res__value" style="color:var(--${row.tone})">
            <span class="ms-res__num">${escapeHtml(row.number)}</span>
            ${row.number === "—" ? "" : '<span class="ms-res__unit">%</span>'}
          </span>
        </div>
        <span class="ms-rail">
          ${row.rail ? `<i style="width:${row.pct}%;background:linear-gradient(90deg,var(--${row.tone}),var(--${row.tone}-2))"></i>` : ""}
        </span>
      </div>`,
    )
    .join("");
  return `<section class="ms-group">
    ${sectionHeader(num, "系统资源", "RESOURCES", "mint")}
    <div class="ms-card ms-res">${body}</div>
  </section>`;
}

function smoothPath(points: Array<[number, number]>): string {
  if (points.length === 0) return "";
  if (points.length < 3) {
    return points
      .map(([x, y], i) => `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`)
      .join(" ");
  }
  let d = `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)}`;
  const tension = 0.35;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const c1x = p1[0] + ((p2[0] - p0[0]) * tension) / 3;
    const c1y = p1[1] + ((p2[1] - p0[1]) * tension) / 3;
    const c2x = p2[0] - ((p3[0] - p1[0]) * tension) / 3;
    const c2y = p2[1] - ((p3[1] - p1[1]) * tension) / 3;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  return d;
}

type NetChart = {
  empty: boolean;
  svg: string;
  ticks: Array<{ label: string; y: number }>;
  xLabels: Array<{ label: string; now: boolean }>;
  unit: string;
  spanMin: number;
};

function buildNetChart(history: NetworkSample[]): NetChart {
  const points = history.filter(
    (s) => Number.isFinite(s.ts) && Number.isFinite(s.rxBps) && Number.isFinite(s.txBps),
  );
  if (points.length < 2) {
    return { empty: true, svg: "", ticks: [], xLabels: [], unit: "B", spanMin: 30 };
  }
  const first = points[0].ts;
  const last = points[points.length - 1].ts;
  const spanMs = Math.max(60_000, last - first);
  const spanMin = Math.max(1, Math.round(spanMs / 60_000));
  const peak = points.reduce((max, s) => Math.max(max, s.rxBps, s.txBps), 0);
  const scaleMax = Math.max(peak, 1024);
  const xOf = (ts: number) => ((ts - first) / spanMs) * NET_W;
  const yOf = (v: number) =>
    NET_H - Math.min(v / scaleMax, 1) * (NET_H - NET_TOP);

  const step = Math.max(1, Math.ceil(points.length / 160));
  const sampled = points.filter((_, i) => i % step === 0);
  if (sampled[sampled.length - 1] !== points[points.length - 1]) {
    sampled.push(points[points.length - 1]);
  }
  const rx = sampled.map<[number, number]>((s) => [xOf(s.ts), yOf(s.rxBps)]);
  const tx = sampled.map<[number, number]>((s) => [xOf(s.ts), yOf(s.txBps)]);
  const rxPath = smoothPath(rx);
  const txPath = smoothPath(tx);
  const area = `${rxPath} L ${rx[rx.length - 1][0].toFixed(1)} ${NET_H} L ${rx[0][0].toFixed(1)} ${NET_H} Z`;

  const scaleUnit = bytesParts(scaleMax).unit;
  const unitIndex = BYTE_UNITS.indexOf(scaleUnit);
  const tickLabel = (v: number) => {
    if (v <= 0) return "0";
    return String(Number((v / 1024 ** unitIndex).toFixed(2)));
  };
  const ticks = [scaleMax, (scaleMax * 2) / 3, scaleMax / 3, 0].map((v) => ({
    label: tickLabel(v),
    y: Math.round(yOf(v)),
  }));
  const grid = ticks
    .slice(0, 3)
    .map(
      (t) =>
        `<line class="ms-net__grid" x1="0" y1="${t.y}" x2="${NET_W}" y2="${t.y}"/>`,
    )
    .join("");

  const xLabels = [
    { label: `-${spanMin}m`, now: false },
    { label: `-${Math.round((spanMin * 2) / 3)}m`, now: false },
    { label: `-${Math.round(spanMin / 3)}m`, now: false },
    { label: "现在", now: true },
  ];

  return {
    empty: false,
    unit: scaleUnit,
    spanMin,
    ticks,
    xLabels,
    svg: `<svg viewBox="0 0 ${NET_W} ${NET_H}" preserveAspectRatio="none" aria-hidden="true">
      <defs><linearGradient id="ms-net-area" x1="0" y1="0" x2="0" y2="1">
        <stop class="ms-net__area-a" offset="0"/>
        <stop class="ms-net__area-b" offset="1"/>
      </linearGradient></defs>
      ${grid}
      <line class="ms-net__baseline" x1="0" y1="95" x2="${NET_W}" y2="95"/>
      <path d="${area}" fill="url(#ms-net-area)"/>
      <path class="ms-net__down" d="${rxPath}" fill="none" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
      <path class="ms-net__up" d="${txPath}" fill="none" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`,
  };
}

function renderSpeed(
  label: string,
  arrow: string,
  accent: "cyan" | "amber",
  bytes: number,
): string {
  const part = bytesParts(bytes);
  return `<div class="ms-speed">
    <span class="ms-speed__label"><span class="ms-speed__arrow" style="color:var(--${accent})">${arrow}</span>${label}</span>
    <span class="ms-speed__value"><span class="ms-speed__num">${part.num}</span><span class="ms-speed__unit">${part.unit}/s</span></span>
  </div>`;
}

function renderNetwork(snapshot: StatusSnapshot, num: string): string {
  const net = snapshot.network;
  const chart = buildNetChart(net.history);
  const axis = chart.ticks
    .map((t) => `<span style="top:${t.y - 5}px">${escapeHtml(t.label)}</span>`)
    .join("");
  const xAxis = chart.xLabels
    .map(
      (t) =>
        `<span${t.now ? ' class="is-now"' : ""}>${escapeHtml(t.label)}</span>`,
    )
    .join("");
  return `<section class="ms-group">
    ${sectionHeader(num, "网络吞吐", "NETWORK", "cyan", `${chart.unit}/s`)}
    <div class="ms-card ms-net">
      <div class="ms-net__stats">
        <div class="ms-speeds">
          ${renderSpeed("下行", "↓", "cyan", net.rxBps)}
          ${renderSpeed("上行", "↑", "amber", net.txBps)}
        </div>
        <div class="ms-totals">
          <span class="ms-total"><span>累计下行</span><b>${fmtBytes(net.rxTotalBytes)}</b></span>
          <span class="ms-total"><span>累计上行</span><b>${fmtBytes(net.txTotalBytes)}</b></span>
        </div>
      </div>
      <div class="ms-chart">
        <div class="ms-chart__axis">${axis}</div>
        <div class="ms-chart__col">
          <div class="ms-chart__plot">${chart.empty ? '<div class="ms-chart__empty">数据采集中…</div>' : chart.svg}</div>
          <div class="ms-chart__x">${xAxis}</div>
        </div>
      </div>
    </div>
  </section>`;
}

function runtimeCells(
  snapshot: StatusSnapshot,
): Array<{ label: string; value: string; tone: RuntimeTone }> {
  const r = snapshot.runtime;
  const gc = r.gc;
  return [
    { label: "HEAP USED", value: fmtBytes(r.heapUsedMB * 1024 ** 2, 1), tone: "text" },
    { label: "HEAP TOTAL", value: fmtBytes(r.heapTotalMB * 1024 ** 2, 1), tone: "text" },
    { label: "RSS", value: fmtBytes(r.rssMB * 1024 ** 2, 1), tone: "text" },
    { label: "EXTERNAL", value: fmtBytes(r.externalMB * 1024 ** 2, 1), tone: "text" },
    { label: "ARRAYBUFFER", value: fmtBytes(r.arrayBuffersMB * 1024 ** 2, 1), tone: "text" },
    { label: "LOOP DELAY", value: `${r.eventLoopDelayMs.mean.toFixed(2)} ms`, tone: "text" },
    { label: "LOOP P99", value: `${r.eventLoopDelayMs.p99.toFixed(2)} ms`, tone: "amber" },
    {
      label: "GC COUNT",
      value: gc && gc.available ? `${gc.count} 次` : "—",
      tone: "muted",
    },
  ];
}

function renderRuntimeCard(snapshot: StatusSnapshot, num: string): string {
  const cells = runtimeCells(snapshot);
  const rows = [0, 1, 2, 3]
    .map(
      (row) => `<div class="ms-runtime__row">${cells
        .slice(row * 2, row * 2 + 2)
        .map(
          (cell) =>
            `<span class="ms-runtime__cell"><span class="ms-runtime__label">${cell.label}</span><span class="ms-runtime__value" style="color:var(--${cell.tone})">${escapeHtml(cell.value)}</span></span>`,
        )
        .join("")}</div>`,
    )
    .join("");
  return `<div class="ms-col">
    ${sectionHeader(num, "运行时", "RUNTIME", "mint")}
    <div class="ms-card ms-runtime">${rows}</div>
  </div>`;
}

function diskLabel(mount: string): string {
  if (mount === "/") return "系统盘";
  if (mount.startsWith("/Volumes/")) return "外置盘";
  const win = mount.match(/^([A-Za-z]):/);
  if (win) return `${win[1].toUpperCase()} 盘`;
  return mount;
}

function diskTone(pct: number): Tone {
  if (pct >= 85) return "rose";
  if (pct >= 65) return "amber";
  if (pct > 0) return "mint";
  return "muted";
}

function renderDiskRows(entries: DiskEntry[]): string {
  const ordered = [...entries].sort(
    (a, b) => (a.mount === "/" ? 0 : 1) - (b.mount === "/" ? 0 : 1),
  );
  return ordered
    .map((entry) => {
      const pct = shownPct(entry.percent);
      const tone = diskTone(pct);
      const free = entry.freeGB ?? Math.max(0, entry.totalGB - entry.usedGB);
      return `<div class="ms-disk">
        <div class="ms-disk__head">
          <span class="ms-disk__icon" style="color:var(--${tone})">${icon(entry.mount === "/" ? "server" : "hard-drive", 12)}</span>
          <span class="ms-disk__label">${escapeHtml(diskLabel(entry.mount))}</span>
          <span class="ms-disk__pct" style="color:var(--${tone})">${fmtPercent(pct)}</span>
        </div>
        <div class="ms-disk__usage">可用 ${fmtGB(free)} GB / ${fmtGB(entry.totalGB)} GB</div>
        <span class="ms-rail ms-rail--thin"><i style="width:${pct}%;background:var(--${tone})"></i></span>
      </div>`;
    })
    .join("");
}

function renderStorageCard(snapshot: StatusSnapshot, num: string): string {
  const entries = snapshot.disk.entries ?? [];
  return `<div class="ms-col">
    ${sectionHeader(num, "磁盘", "STORAGE", "mint")}
    <div class="ms-card ms-storage">${renderDiskRows(entries)}</div>
  </div>`;
}

function splitToolName(name: string): { prefix: string; rest: string } {
  const at = name.indexOf("-");
  if (at > 0 && at < name.length - 1) {
    const head = name.slice(0, at);
    const tail = name.slice(at + 1);
    if (head !== tail) return { prefix: `${head}-`, rest: tail };
  }
  return { prefix: "", rest: name };
}

function renderAICard(ai: AIUsageStatsLite): string {
  const ioTotal = ai.inputTokens + ai.outputTokens;
  const inputPct = ioTotal > 0 ? (ai.inputTokens / ioTotal) * 100 : 0;
  return `<div class="ms-card ms-ai">
    <div class="ms-ai__tokens">
      <span class="ms-ai__caption-row"><span class="ms-ai__caption">总 TOKEN · 近 7 天</span><span class="ms-ai__daily">日均 ${fmtNumber(ai.totalTokens / 7)}</span></span>
      <span class="ms-ai__total">${fmtNumber(ai.totalTokens)}</span>
      <span class="ms-ai__io">
        <span class="ms-io"><i style="background:var(--cyan)"></i>输入 <b>${fmtNumber(ai.inputTokens)}</b></span>
        <span class="ms-io"><i style="background:var(--violet)"></i>输出 <b>${fmtNumber(ai.outputTokens)}</b></span>
      </span>
      <span class="ms-split">${ioTotal > 0 ? `<i style="width:${inputPct}%;background:var(--cyan)"></i><i style="flex:1;background:var(--violet)"></i>` : ""}</span>
    </div>
    <span class="ms-ai__divider"></span>
    <div class="ms-ai__rates">
      <span class="ms-rate"><span>请求数</span><b>${fmtNumber(ai.totalRequests)}</b></span>
      <i class="ms-rate__sep"></i>
      <span class="ms-rate"><span>错误率</span><b style="color:var(--amber)">${fmtPercent(ai.errorRate * 100)}</b></span>
      <i class="ms-rate__sep"></i>
      <span class="ms-rate"><span>缓存命中</span><b style="color:var(--mint)">${fmtPercent(ai.cacheHitRate * 100)}</b></span>
    </div>
  </div>`;
}

function renderToolsCard(ai: AIUsageStatsLite): string {
  const tools = ai.topTools.slice(0, 6);
  const max = Math.max(1, ...tools.map((t) => t.count));
  const rows = tools
    .map((tool, i) => {
      const { prefix, rest } = splitToolName(tool.name);
      return `<div class="ms-tool">
        <span class="ms-tool__rank">${pad2(i + 1)}</span>
        <span class="ms-tool__name">${prefix ? `<span class="ms-tool__prefix">${escapeHtml(prefix)}</span>` : ""}<span>${escapeHtml(rest)}</span></span>
        <span class="ms-tool__bar"><i style="width:${Math.max(3, (tool.count / max) * 100)}%"></i></span>
        <span class="ms-tool__count">${fmtNumber(tool.count)}</span>
      </div>`;
    })
    .join("");
  return `<div class="ms-card ms-tools">
    <div class="ms-tools__head"><span class="ms-tools__title">工具调用 TOP 6</span><span class="ms-tools__meta">CALLS</span></div>
    ${rows}
  </div>`;
}

function renderAISection(snapshot: StatusSnapshot, num: string): string {
  const ai = snapshot.ai;
  const hasTools = ai.topTools.length > 0;
  return `<section class="ms-group">
    ${sectionHeader(num, "AI 用量", "AI USAGE", "violet")}
    <div class="ms-pair${hasTools ? "" : " ms-pair--single"}">${renderAICard(ai)}${hasTools ? renderToolsCard(ai) : ""}</div>
  </section>`;
}

type SpecRow = [label: string, value: string];

function systemRows(snapshot: StatusSnapshot): { left: SpecRow[]; right: SpecRow[] } {
  const s: SystemInfo = snapshot.system;
  const r = snapshot.resources;
  const archMatch = s.os.match(/\(([^)]+)\)\s*$/);
  const arch = (archMatch?.[1] || process.arch || "").toLowerCase();
  const osName = s.os.replace(/\s*\([^)]*\)\s*$/, "").trim() || s.os;
  const cpu = r.cpuModelShort.replace(/^Apple\s+/i, "");
  const left: SpecRow[] = [
    ["OS", osName],
    ["内核", s.kernel],
    ["架构", arch],
    ["处理器", `${cpu} · ${r.cpuCores} 核`],
  ];

  if (s.memSticks.length === 0) {
    left.push(["内存", `${r.memTotalGB} GB`]);
  } else {
    s.memSticks.forEach((stick, i) => {
      const manufacturer = stick.manufacturer
        .replace(/^Manufacturer$/i, "")
        .split(/\s+/)
        .filter(Boolean)[0];
      const size = stick.sizeGB >= 1 ? Math.round(stick.sizeGB) : Math.round(stick.sizeGB * 1024);
      const detail = [manufacturer, stick.type].filter(Boolean).join(" ");
      const sizeText = `${size} ${stick.sizeGB >= 1 ? "GB" : "MB"}`;
      left.push([
        s.memSticks.length > 1 ? `内存条 ${i + 1}` : "内存",
        detail ? `${detail} · ${sizeText}` : sizeText,
      ]);
    });
  }

  const right: SpecRow[] = [];
  const gpuVendorName = (vendor: string, model: string) =>
    model.toLowerCase().startsWith(vendor.toLowerCase()) ? model : `${vendor} ${model}`;
  if (s.gpus.length === 0) {
    right.push(["显卡", "N/A"]);
  } else {
    s.gpus.forEach((gpu, i) => {
      const name = gpu.vendor ? gpuVendorName(gpu.vendor, gpu.model) : gpu.model;
      const vram = gpu.vramGB > 0 ? ` · ${gpu.vramGB} GB` : "";
      const integrated = (gpu.vendor || "").toLowerCase() === "apple" ? "（集成）" : "";
      right.push([
        s.gpus.length > 1 ? `显卡 ${i + 1}` : "显卡",
        `${name}${integrated}${vram}`,
      ]);
    });
  }
  const bios = [s.bios.vendor, s.bios.version]
    .filter((v) => v && v !== "N/A" && v !== "Unknown")
    .join(" ");
  right.push(["BIOS", bios || "N/A"]);

  const diskSize = (gb: number) =>
    gb >= 1000 ? `${(gb / 1000).toFixed(1)} TB` : `${gb} GB`;
  if (s.disks.length === 0) {
    right.push(["硬盘", "N/A"]);
  } else {
    s.disks.forEach((disk, i) => {
      const vendor = disk.vendor && disk.vendor !== "Unknown" ? disk.vendor : "";
      const name =
        vendor && !disk.name.toLowerCase().startsWith(vendor.toLowerCase())
          ? `${vendor} ${disk.name}`
          : disk.name || disk.type || "Unknown";
      const iface = disk.interfaceType && disk.interfaceType !== "Unknown" ? ` · ${disk.interfaceType}` : "";
      right.push([s.disks.length > 1 ? `硬盘 ${i + 1}` : "硬盘", `${name} · ${diskSize(disk.sizeGB)}${iface}`]);
    });
  }
  right.push(["主机", s.chassis || "N/A"]);

  return { left, right };
}

function renderSpecColumn(rows: SpecRow[]): string {
  return `<div class="ms-system__col">${rows
    .map(
      ([label, value], i) =>
        `${i > 0 ? '<span class="ms-spec__line"></span>' : ""}<div class="ms-spec"><span class="ms-spec__label">${escapeHtml(label)}</span><span class="ms-spec__value">${escapeHtml(value)}</span></div>`,
    )
    .join("")}</div>`;
}

function renderSystemSection(snapshot: StatusSnapshot, num: string): string {
  const { left, right } = systemRows(snapshot);
  return `<section class="ms-group">
    ${sectionHeader(num, "系统信息", "SYSTEM", "mint")}
    <div class="ms-card ms-system">${renderSpecColumn(left)}${renderSpecColumn(right)}</div>
  </section>`;
}

function renderFooter(snapshot: StatusSnapshot): string {
  const ts = timeParts(snapshot.generatedAt);
  const versions: Array<[string, string]> = [
    ["Mioku", snapshot.framework.miokuVersion],
    [snapshot.framework.runtime || "Runtime", snapshot.framework.runtimeVersion],
  ];
  const versionHtml = versions
    .filter(([, value]) => Boolean(value))
    .map(
      ([name, value], i) =>
        `${i > 0 ? '<i class="ms-ver__sep"></i>' : ""}<span class="ms-ver"><b>${escapeHtml(name)}</b><span>${escapeHtml(value)}</span></span>`,
    )
    .join("");
  return `<footer class="ms-footer">
    <div class="ms-footer__inner">
      <div class="ms-versions">${versionHtml}</div>
      <span class="ms-footer__time">生成于 ${ts.stamp}</span>
    </div>
    <div class="ms-footer__accent"></div>
  </footer>`;
}

function themeVars(light: boolean): string {
  if (light) {
    return `
      --canvas: #f2f8f9;
      --surface: #ffffff;
      --art-fallback: #e7f2f4;
      --text: #0f1c24;
      --text-2: #46616b;
      --muted: #5f757e;
      --hairline: rgba(15,23,42,.07);
      --card-shadow: inset 0 0 0 1px rgba(15,23,42,.06), 0 1px 2px rgba(15,23,42,.03);
      --account-bg: rgba(255,255,255,.82);
      --account-shadow: inset 0 0 0 1px rgba(15,23,42,.08), 0 6px 20px rgba(15,23,42,.06);
      --account-dot-border: #ffffff;
      --online-dot: #10b981;
      --rail-track: rgba(15,23,42,.09);
      --rail-track-thin: rgba(15,23,42,.07);
      --hero-tint: linear-gradient(180deg, rgba(246,251,252,.84) 0%, rgba(246,251,252,.55) 34%, rgba(246,251,252,.75) 72%, #f2f8f9 100%);
      --hero-scrim: linear-gradient(180deg, rgba(246,251,252,.95) 0%, rgba(246,251,252,0) 100%);
      --hero-glow: radial-gradient(120% 180% at 15% 20%, rgba(13,148,136,.10) 0%, rgba(13,148,136,0) 100%);
      --hero-rule: linear-gradient(90deg, rgba(13,148,136,0), rgba(13,148,136,.30), rgba(13,148,136,0));
      --logo-filter: drop-shadow(0 1px 2px rgba(15,23,42,.10));
      --brand-sub: rgba(15,118,110,.85);
      --hero-meta: rgba(70,97,107,.85);
      --hero-strip: rgba(70,97,107,.82);
      --strip-dot: #8aa0a8;
      --chart-grid: rgba(15,23,42,.07);
      --chart-baseline: rgba(15,23,42,.12);
      --chart-area: #0284c7;
      --chart-area-alpha: .18;
      --chart-down: #0284c7;
      --chart-up: #d97706;
      --chart-now: rgba(15,118,110,.85);
      --footer-accent: linear-gradient(90deg, rgba(13,148,136,0), rgba(13,148,136,.55) 30%, rgba(2,132,199,.45) 65%, rgba(13,148,136,0));
      --mint: #0f766e; --mint-2: #0d9488; --mint-soft: #0f766e1a; --mint-soft-2: #0f766e1f;
      --cyan: #0369a1; --cyan-2: #0284c7; --cyan-soft: #0369a11a; --cyan-soft-2: #0369a11f;
      --amber: #b45309; --amber-2: #d97706; --amber-soft: #b453091a; --amber-soft-2: #b453091f;
      --rose: #be123c; --rose-2: #e11d48; --rose-soft: #be123c1a; --rose-soft-2: #be123c1f;
      --violet: #6d28d9; --violet-2: #7c3aed; --violet-soft: #6d28d91a; --violet-soft-2: #6d28d91f;
      --muted-soft: #5f757e1a; --muted-soft-2: #5f757e1f;
    `;
  }
  return `
      --canvas: #050b0f;
      --surface: #0b1419;
      --art-fallback: #0a1a20;
      --text: #e9f5f7;
      --text-2: #93aab2;
      --muted: #7a929c;
      --hairline: rgba(255,255,255,.06);
      --card-shadow: inset 0 0 0 1px rgba(255,255,255,.059);
      --account-bg: rgba(8,20,26,.91);
      --account-shadow: inset 0 0 0 1px rgba(255,255,255,.12);
      --account-dot-border: #08141a;
      --online-dot: #34d399;
      --rail-track: rgba(255,255,255,.08);
      --rail-track-thin: rgba(255,255,255,.05);
      --hero-tint: linear-gradient(180deg, rgba(5,11,15,.70) 0%, rgba(5,11,15,.19) 34%, rgba(5,11,15,.55) 72%, #050b0f 100%);
      --hero-scrim: linear-gradient(180deg, rgba(5,11,15,.90) 0%, rgba(5,11,15,0) 100%);
      --hero-glow: radial-gradient(120% 180% at 15% 20%, rgba(94,234,212,.15) 0%, rgba(94,234,212,0) 100%);
      --hero-rule: linear-gradient(90deg, rgba(94,234,212,0), rgba(94,234,212,.36), rgba(94,234,212,0));
      --logo-filter: drop-shadow(0 1px 3px rgba(0,0,0,.35));
      --brand-sub: rgba(94,234,212,.7);
      --hero-meta: rgba(147,170,178,.82);
      --hero-strip: rgba(147,170,178,.8);
      --strip-dot: #5e767f;
      --chart-grid: rgba(255,255,255,.04);
      --chart-baseline: rgba(255,255,255,.09);
      --chart-area: #38bdf8;
      --chart-area-alpha: .32;
      --chart-down: #38bdf8;
      --chart-up: #fbbf24;
      --chart-now: rgba(94,234,212,.7);
      --footer-accent: linear-gradient(90deg, rgba(94,234,212,0), rgba(94,234,212,.65) 30%, rgba(56,189,248,.55) 65%, rgba(94,234,212,0));
      --mint: #5eead4; --mint-2: #34d399; --mint-soft: #5eead41a; --mint-soft-2: #5eead41f;
      --cyan: #38bdf8; --cyan-2: #0ea5e9; --cyan-soft: #38bdf81a; --cyan-soft-2: #38bdf81f;
      --amber: #fbbf24; --amber-2: #f59e0b; --amber-soft: #fbbf241a; --amber-soft-2: #fbbf241f;
      --rose: #fb7185; --rose-2: #f43f5e; --rose-soft: #fb71851a; --rose-soft-2: #fb71851f;
      --violet: #a78bfa; --violet-2: #8b5cf6; --violet-soft: #a78bfa1a; --violet-soft-2: #a78bfa1f;
      --muted-soft: #5e767f1a; --muted-soft-2: #5e767f1f;
    `;
}

function buildStyle(light: boolean): string {
  return `<style>
    .ms-sheet {
      ${themeVars(light)}
      width: ${WIDTH}px;
      background: var(--canvas);
      color: var(--text);
      font-family: "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
      position: relative;
      overflow: hidden;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
    }
    .ms-sheet *, .ms-sheet *::before, .ms-sheet *::after { box-sizing: border-box; }
    .ms-sheet h2, .ms-sheet p, .ms-sheet figure { margin: 0; font-size: inherit; font-weight: inherit; }
    .ms-sheet img { display: block; }
    .ms-hero { position: relative; min-height: 300px; overflow: hidden; }
    .ms-hero__art {
      position: absolute; inset: 0;
      background-color: var(--art-fallback);
      background-image: url("${HELP_BACKGROUND_IMAGE_URL}");
      background-position: center center;
      background-size: cover;
    }
    .ms-hero__tint { position: absolute; inset: 0; background: var(--hero-tint); }
    .ms-hero__scrim { position: absolute; top: 0; left: 0; right: 0; height: 120px; background: var(--hero-scrim); }
    .ms-hero__glow { position: absolute; top: 0; left: 0; width: 460px; height: 300px; background: var(--hero-glow); }
    .ms-hero__content {
      position: relative; z-index: 1;
      min-height: 300px;
      padding: 22px 26px 26px;
      display: flex; flex-direction: column; justify-content: space-between; gap: 6px;
    }
    .ms-hero__rule {
      position: absolute; left: 0; right: 0; bottom: 0; height: 1px;
      background: var(--hero-rule);
    }
    .ms-topbar { height: 36px; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
    .ms-brand { display: flex; align-items: center; gap: 11px; min-width: 0; }
    .ms-brand__mark {
      width: 36px; height: 36px; flex: 0 0 36px;
      display: flex; align-items: center; justify-content: center;
      filter: var(--logo-filter);
    }
    .ms-brand__mark img { width: 36px; height: 36px; object-fit: contain; }
    .ms-brand__text { display: flex; flex-direction: column; gap: 2px; }
    .ms-brand__word { font-size: 14px; font-weight: 700; letter-spacing: 3.4px; line-height: 1; }
    .ms-brand__sub { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 8.5px; letter-spacing: 2.2px; line-height: 1; color: var(--brand-sub); }
    .ms-topbar__time { display: flex; gap: 14px; font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 10.5px; line-height: 1; color: var(--hero-meta); white-space: nowrap; }
    .ms-accounts { display: flex; flex-wrap: wrap; gap: 14px; padding: 18px 18px 16px; }
    .ms-account {
      flex: 1 1 300px; min-width: 0; max-width: 329px;
      display: flex; flex-direction: column; gap: 14px;
      padding: 18px 18px 16px;
      border-radius: 18px;
      background: var(--account-bg);
      box-shadow: var(--account-shadow);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
    }
    .ms-account__identity { display: flex; align-items: center; gap: 11px; height: 54px; }
    .ms-account__avatar {
      position: relative; width: 54px; height: 54px; flex: 0 0 54px; border-radius: 50%;
      background: linear-gradient(135deg, var(--mint-soft), var(--cyan-soft));
    }
    .ms-account__avatar-img { width: 54px; height: 54px; border-radius: 50%; object-fit: cover; }
    .ms-account__avatar-fallback { display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; border-radius: 50%; font-size: 20px; font-weight: 600; }
    .ms-account__dot { position: absolute; right: 1px; bottom: 1px; width: 12px; height: 12px; border-radius: 50%; border: 2.5px solid var(--account-dot-border); }
    .ms-account__names { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
    .ms-account__name { font-size: 21px; font-weight: 600; line-height: 1.15; letter-spacing: -.2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ms-account__meta { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 10px; line-height: 1.25; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ms-account__state { display: flex; align-items: center; gap: 5px; flex: 0 0 auto; font-size: 10.5px; line-height: 1; }
    .ms-account__state i { width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
    .ms-account__divider { height: 1px; background: var(--hairline); }
    .ms-account__stats { display: flex; gap: 8px; }
    .ms-stat { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
    .ms-stat__label { font-size: 10px; line-height: 1; color: var(--muted); }
    .ms-stat__value { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 15px; font-weight: 500; line-height: 1; white-space: nowrap; }
    .ms-strip { height: 24px; display: flex; align-items: center; justify-content: flex-end; gap: 6px; font-size: 10px; line-height: 1; color: var(--hero-strip); }
    .ms-strip__dot { width: 4px; height: 4px; border-radius: 50%; background: var(--strip-dot); }
    .ms-content { padding: 24px 26px; display: flex; flex-direction: column; gap: 20px; }
    .ms-group { display: flex; flex-direction: column; gap: 9px; }
    .ms-sec { height: 14px; display: flex; align-items: center; gap: 9px; }
    .ms-sec__num { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 10px; font-weight: 500; line-height: 1; opacity: .7; }
    .ms-sec__title { font-size: 14px; font-weight: 700; line-height: 14px; letter-spacing: .3px; white-space: nowrap; }
    .ms-sec__en { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 8.5px; letter-spacing: 1.6px; line-height: 1; color: var(--muted); white-space: nowrap; }
    .ms-sec__rule { flex: 1; height: 1px; background: var(--hairline); }
    .ms-sec__hint { max-width: 260px; font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 9.5px; line-height: 1; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ms-card { background: var(--surface); box-shadow: var(--card-shadow); border-radius: 16px; }
    .ms-pair { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; align-items: start; }
    .ms-pair--single { grid-template-columns: 1fr; }
    .ms-col { display: flex; flex-direction: column; gap: 9px; min-width: 0; }
    .ms-col > .ms-card { flex: 1; }
    .ms-res { padding: 18px 20px; display: flex; flex-direction: column; gap: 15px; }
    .ms-res__row { display: flex; flex-direction: column; gap: 9px; }
    .ms-res__head { display: flex; align-items: center; gap: 11px; min-height: 30px; }
    .ms-iconbox { width: 30px; height: 30px; flex: 0 0 30px; border-radius: 9px; display: flex; align-items: center; justify-content: center; }
    .ms-res__label { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
    .ms-res__title { display: flex; align-items: center; gap: 7px; height: 15px; }
    .ms-res__name { font-size: 12px; font-weight: 500; line-height: 1; white-space: nowrap; }
    .ms-res__code { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 9px; letter-spacing: 1.2px; line-height: 1; color: var(--muted); }
    .ms-res__sub { font-size: 10.5px; line-height: 1.2; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ms-res__value { display: flex; align-items: flex-end; gap: 3px; flex: 0 0 auto; }
    .ms-res__num { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 26px; font-weight: 500; line-height: .9; letter-spacing: -.5px; }
    .ms-res__unit { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 11px; line-height: 1.4; color: var(--muted); }
    .ms-rail { display: block; height: 5px; border-radius: 99px; background: var(--rail-track); overflow: hidden; }
    .ms-rail--thin { height: 4px; border-radius: 99px; background: var(--rail-track-thin); }
    .ms-rail > i { display: block; height: 100%; border-radius: 99px; min-width: 3px; }
    .ms-net { padding: 16px 20px; display: flex; flex-direction: column; gap: 12px; }
    .ms-net__stats { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; }
    .ms-speeds { display: flex; align-items: flex-end; gap: 34px; }
    .ms-speed { display: flex; flex-direction: column; gap: 5px; }
    .ms-speed__label { display: flex; align-items: center; gap: 5px; font-size: 10.5px; line-height: 12px; color: var(--text-2); }
    .ms-speed__arrow { font-size: 12px; line-height: 1; }
    .ms-speed__value { display: flex; align-items: flex-end; gap: 4px; }
    .ms-speed__num { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 21px; font-weight: 500; line-height: .95; letter-spacing: -.4px; }
    .ms-speed__unit { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 9.5px; line-height: 1.3; color: var(--muted); }
    .ms-totals { display: flex; flex-direction: column; align-items: flex-end; gap: 5px; }
    .ms-total { display: flex; align-items: center; gap: 8px; }
    .ms-total > span { font-size: 9.5px; line-height: 1; color: var(--muted); }
    .ms-total > b { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 10.5px; font-weight: 400; line-height: 1; color: var(--text-2); }
    .ms-chart { display: flex; gap: 10px; }
    .ms-chart__axis { position: relative; width: 34px; height: 102px; flex: 0 0 34px; }
    .ms-chart__axis > span { position: absolute; right: 0; font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 9.5px; line-height: 10px; color: var(--muted); }
    .ms-chart__col { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
    .ms-chart__plot { position: relative; height: 96px; }
    .ms-chart__plot svg { display: block; width: 100%; height: 96px; }
    .ms-net__grid { stroke: var(--chart-grid); }
    .ms-net__baseline { stroke: var(--chart-baseline); }
    .ms-net__area-a { stop-color: var(--chart-area); stop-opacity: var(--chart-area-alpha); }
    .ms-net__area-b { stop-color: var(--chart-area); stop-opacity: 0; }
    .ms-net__down { stroke: var(--chart-down); }
    .ms-net__up { stroke: var(--chart-up); }
    .ms-chart__empty { height: 96px; display: flex; align-items: center; justify-content: center; font-size: 10px; color: var(--muted); }
    .ms-chart__x { display: flex; justify-content: space-between; min-height: 10px; font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 9.5px; line-height: 10px; color: var(--muted); }
    .ms-chart__x .is-now { color: var(--chart-now); }
    .ms-runtime { padding: 16px 18px; min-height: 200px; display: flex; flex-direction: column; justify-content: space-between; }
    .ms-runtime__row { display: flex; gap: 10px; }
    .ms-runtime__cell { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
    .ms-runtime__label { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 9px; letter-spacing: .9px; line-height: 1; color: var(--muted); }
    .ms-runtime__value { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 14.5px; font-weight: 500; line-height: 1; white-space: nowrap; }
    .ms-storage { padding: 15px 18px; display: flex; flex-direction: column; gap: 18px; }
    .ms-disk { display: flex; flex-direction: column; gap: 6px; }
    .ms-disk__head { display: flex; align-items: center; gap: 7px; min-width: 0; }
    .ms-disk__icon { display: flex; flex: 0 0 12px; }
    .ms-disk__label { min-width: 0; flex: 0 1 auto; font-size: 11px; font-weight: 500; line-height: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ms-disk__pct { margin-left: auto; font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 12px; font-weight: 500; line-height: 1; white-space: nowrap; }
    .ms-disk__usage { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 9.5px; line-height: 10px; color: var(--text-2); }
    .ms-ai { padding: 15px 18px; min-height: 180px; display: flex; flex-direction: column; gap: 12px; }
    .ms-ai__tokens { display: flex; flex-direction: column; gap: 6px; }
    .ms-ai__caption-row { display: flex; align-items: center; justify-content: space-between; height: 10px; }
    .ms-ai__caption { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 9.5px; letter-spacing: 1.2px; line-height: 10px; color: var(--muted); }
    .ms-ai__daily { font-size: 9px; line-height: 1; color: var(--muted); }
    .ms-ai__total { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 32px; font-weight: 500; line-height: .95; letter-spacing: -1px; }
    .ms-ai__io { display: flex; align-items: center; gap: 16px; height: 11px; }
    .ms-io { display: flex; align-items: center; gap: 5px; font-size: 9px; line-height: 1; color: var(--muted); }
    .ms-io i { width: 5px; height: 5px; border-radius: 50%; }
    .ms-io b { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 10.5px; font-weight: 400; color: var(--text-2); }
    .ms-split { display: flex; gap: 2px; height: 6px; }
    .ms-split i { display: block; height: 6px; border-radius: 99px; }
    .ms-ai__divider { height: 1px; background: var(--hairline); }
    .ms-ai__rates { display: flex; align-items: stretch; gap: 6px; height: 29px; }
    .ms-rate { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
    .ms-rate > span { font-size: 9px; line-height: 9px; color: var(--muted); white-space: nowrap; }
    .ms-rate > b { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 15px; font-weight: 500; line-height: 15px; white-space: nowrap; }
    .ms-rate__sep { width: 1px; height: 26px; flex: 0 0 1px; align-self: center; background: var(--hairline); }
    .ms-tools { padding: 17px 18px 15px; min-height: 180px; display: flex; flex-direction: column; justify-content: space-between; }
    .ms-tools__head { height: 10px; display: flex; align-items: center; justify-content: space-between; }
    .ms-tools__title { font-size: 10px; font-weight: 500; line-height: 1; color: var(--text-2); }
    .ms-tools__meta { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 8px; letter-spacing: 1.2px; line-height: 1; color: var(--muted); }
    .ms-tool { display: flex; align-items: center; gap: 7px; height: 10px; }
    .ms-tool__rank { flex: 0 0 14px; font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 8.5px; line-height: 1; color: var(--muted); }
    .ms-tool__name { flex: 0 0 150px; width: 150px; display: flex; align-items: center; font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 9.5px; line-height: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ms-tool__prefix { color: var(--muted); }
    .ms-tool__bar { flex: 1; height: 3px; border-radius: 99px; background: var(--rail-track); overflow: hidden; }
    .ms-tool__bar i { display: block; height: 3px; border-radius: 99px; min-width: 3px; background: var(--violet); }
    .ms-tool__count { flex: 0 0 20px; text-align: right; font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 10px; font-weight: 500; line-height: 1; color: var(--text-2); }
    .ms-system { padding: 15px 18px; display: flex; gap: 26px; }
    .ms-system__col { flex: 1; min-width: 0; }
    .ms-spec { height: 32px; display: flex; align-items: center; gap: 10px; }
    .ms-spec__label { flex: 0 0 42px; font-size: 10px; line-height: 1; color: var(--muted); white-space: nowrap; }
    .ms-spec__value { flex: 1; min-width: 0; font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 10.5px; line-height: 1.15; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ms-spec__line { display: block; height: 1px; background: var(--hairline); }
    .ms-footer { border-top: 1px solid var(--hairline); }
    .ms-footer__inner { padding: 15px 26px 17px; display: flex; align-items: center; justify-content: space-between; }
    .ms-versions { display: flex; align-items: center; gap: 14px; }
    .ms-ver { display: flex; align-items: center; gap: 5px; line-height: 10px; }
    .ms-ver > b { font-size: 10px; font-weight: 500; color: var(--text-2); }
    .ms-ver > span { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; font-size: 10px; color: var(--muted); }
    .ms-ver__sep { width: 2px; height: 2px; border-radius: 50%; background: var(--strip-dot); }
    .ms-footer__time { font-size: 9.5px; line-height: 1; color: var(--muted); }
    .ms-footer__accent { height: 2px; background: var(--footer-accent); }
  </style>`;
}

/** 760 × auto 的状态面板，跟随 `isNightMode` 自动切换亮/暗主题。 */
export function renderStatusHtml(snapshot: StatusSnapshot): string {
  const light = !snapshot.isNightMode;
  let index = 0;
  const nextNum = () => pad2((index += 1));
  const sections: string[] = [renderResources(snapshot, nextNum())];
  const net = snapshot.network;
  if (net.history.length > 0 || net.rxTotalBytes > 0 || net.txTotalBytes > 0) {
    sections.push(renderNetwork(snapshot, nextNum()));
  }
  const runtimeCol = renderRuntimeCard(snapshot, nextNum());
  const hasDisks = (snapshot.disk.entries?.length ?? 0) > 0;
  const storageCol = hasDisks ? renderStorageCard(snapshot, nextNum()) : "";
  sections.push(
    `<div class="ms-pair${hasDisks ? "" : " ms-pair--single"}">${runtimeCol}${storageCol}</div>`,
  );
  if (snapshot.ai.available) sections.push(renderAISection(snapshot, nextNum()));
  sections.push(renderSystemSection(snapshot, nextNum()));
  return `${buildStyle(light)}
  <div class="ms-sheet">
    ${renderHero(snapshot)}
    <main class="ms-content">${sections.join("")}</main>
    ${renderFooter(snapshot)}
  </div>`;
}
