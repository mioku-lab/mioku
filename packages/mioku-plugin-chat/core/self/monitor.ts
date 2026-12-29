import * as os from "node:os";
import { BotStatsCollector } from "./bot-stats";
import { SelfSampler } from "./sampler";
import type { SelfState } from "./types";
import type { MiokuContext } from "mioku";

export class SelfStateMonitor {
  private readonly sampler = new SelfSampler();
  private readonly botStats: BotStatsCollector;
  private started = false;

  constructor(ctx: MiokuContext) {
    this.botStats = new BotStatsCollector(ctx);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.sampler.start();
  }

  refresh(): void {
    void this.botStats.refresh();
  }

  async build(): Promise<SelfState> {
    const bots = this.botStats.get();
    const now = Date.now();
    const memory = process.memoryUsage();
    const systemUptime = os.uptime() * 1000;
    const system = this.sampler.getSystem();
    const loop = this.sampler.getLoop();
    return {
      now,
      system,
      uptime: {
        processMs: process.uptime() * 1000,
        systemMs: systemUptime,
        bootAt: now - systemUptime,
      },
      runtime: {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        heapTotal: memory.heapTotal,
        loopMeanMs: loop.meanMs,
        loopP99Ms: loop.p99Ms,
      },
      plugins: this.botStats.getPluginCounts(),
      bots,
    };
  }

  dispose(): void {
    this.sampler.stop();
    this.started = false;
  }
}
