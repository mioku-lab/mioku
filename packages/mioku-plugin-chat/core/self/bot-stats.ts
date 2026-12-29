import {
  buildAdapterReport,
  collectBotStats,
  readPackageJson,
  type MiokuContext,
} from "mioku";
import type { BotStatsSnapshot, PluginCounts } from "./types";

const BOT_CACHE_MS = 60_000;
const PLUGIN_CACHE_MS = 60_000;

interface Counter {
  sent: number;
  received: number;
}

export class BotStatsCollector {
  private readonly ctx: MiokuContext;
  private at = 0;
  private snapshot: BotStatsSnapshot | null = null;
  private inFlight: Promise<void> | null = null;
  private lastCounters = new Map<string, Counter>();
  private baselines = new Map<string, Counter>();
  private day = "";
  private pluginCache: { at: number; value: PluginCounts } | null = null;

  constructor(ctx: MiokuContext) {
    this.ctx = ctx;
  }

  get(): BotStatsSnapshot {
    if (
      (!this.snapshot || Date.now() - this.at >= BOT_CACHE_MS) &&
      !this.inFlight
    ) {
      void this.refresh();
    }
    return (
      this.snapshot ?? {
        friends: 0,
        groups: 0,
        sentToday: 0,
        receivedToday: 0,
      }
    );
  }

  refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const task = this.refreshNow().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  getPluginCounts(): PluginCounts {
    const now = Date.now();
    if (this.pluginCache && now - this.pluginCache.at < PLUGIN_CACHE_MS) {
      return this.pluginCache.value;
    }
    const enabled = this.ctx.plugins
      .list()
      .filter((plugin) => plugin.type !== "builtin").length;
    const installed = new Set<string>();
    try {
      const pkg = readPackageJson() as {
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
        optionalDependencies?: Record<string, unknown>;
      };
      for (const field of [
        pkg.dependencies,
        pkg.devDependencies,
        pkg.optionalDependencies,
      ]) {
        if (!field || typeof field !== "object") continue;
        for (const name of Object.keys(field)) {
          if (name.startsWith("mioku-plugin-")) installed.add(name);
        }
      }
    } catch {}
    for (const name of this.ctx.plugins.localPlugins()) installed.add(name);
    const value = { installed: installed.size, enabled };
    this.pluginCache = { at: now, value };
    return value;
  }

  private async refreshNow(): Promise<void> {
    const now = Date.now();
    let report;
    try {
      report = await buildAdapterReport({
        bots: [...this.ctx.bots],
        adapters: this.ctx.adapters.map((adapter) => ({
          name: adapter.name,
          version: adapter.version,
          impl: adapter.impl
            ? { name: adapter.impl.name, version: adapter.impl.version }
            : undefined,
        })),
      });
    } catch {
      return;
    }

    const stats = collectBotStats(report);
    const counters = new Map<string, Counter>();
    let friends = 0;
    let groups = 0;
    for (const [key, entry] of stats) {
      if (Number.isFinite(entry.friends)) friends += entry.friends ?? 0;
      if (Number.isFinite(entry.groups)) groups += entry.groups ?? 0;
      counters.set(key, {
        sent: Number.isFinite(entry.sent) ? (entry.sent ?? 0) : 0,
        received: Number.isFinite(entry.received)
          ? (entry.received ?? 0)
          : 0,
      });
    }

    const today = dayKey(now);
    const startedToday = processStartedAt() >= startOfDay(now);
    if (!this.day) {
      this.day = today;
      for (const [key, counter] of counters) {
        this.baselines.set(
          key,
          startedToday ? { sent: 0, received: 0 } : { ...counter },
        );
      }
    } else if (this.day !== today) {
      for (const [key, counter] of counters) {
        const previous = this.lastCounters.get(key);
        this.baselines.set(
          key,
          previous
            ? { ...previous }
            : startedToday
              ? { sent: 0, received: 0 }
              : { ...counter },
        );
      }
      this.day = today;
    }

    let sentToday = 0;
    let receivedToday = 0;
    for (const [key, counter] of counters) {
      let base = this.baselines.get(key);
      if (!base) {
        base = startedToday
          ? { sent: 0, received: 0 }
          : { ...counter };
        this.baselines.set(key, base);
      }
      if (counter.sent < base.sent) base.sent = 0;
      if (counter.received < base.received) base.received = 0;
      sentToday += Math.max(0, counter.sent - base.sent);
      receivedToday += Math.max(0, counter.received - base.received);
    }

    this.lastCounters = counters;
    this.snapshot = { friends, groups, sentToday, receivedToday };
    this.at = now;
  }
}

function dayKey(now: number): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function startOfDay(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function processStartedAt(): number {
  return Date.now() - process.uptime() * 1000;
}
