import * as os from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { readPlatformSample } from "./platform";
import type { LoopSnapshot, NetworkSnapshot, SystemSnapshot } from "./types";

const TICK_MS = 10_000;
const LOOP_TICK_MS = 1_000;

interface CpuSample {
  idle: number;
  total: number;
}

export class SelfSampler {
  private readonly cpuModel =
    os.cpus()[0]?.model?.trim() || "未知CPU";
  private readonly cpuCores = os.cpus().length || 1;
  private cpuPercent = 0;
  private cpuPrev: CpuSample | null = null;
  private memoryUsed = 0;
  private memoryTotal = 0;
  private swapUsed = 0;
  private swapTotal = 0;
  private network: NetworkSnapshot = {
    available: false,
    rxBps: 0,
    txBps: 0,
    rxBytes: 0,
    txBytes: 0,
  };
  private netPrev: { at: number; rxBytes: number; txBytes: number } | null =
    null;
  private loop: LoopSnapshot = { meanMs: 0, p99Ms: 0 };
  private loopHist: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private platformBusy = false;
  private started = false;

  start(): void {
    if (this.started) return;
    this.started = true;
    this.readCpu();
    this.readMemory();
    this.startLoop();
    void this.readPlatform();
    setTimeout(() => {
      this.readCpu();
      void this.readPlatform();
    }, 1_000).unref();
    this.tickTimer = setInterval(() => {
      this.readCpu();
      this.readMemory();
      void this.readPlatform();
    }, TICK_MS);
    this.tickTimer.unref();
    this.loopTimer = setInterval(() => this.readLoop(), LOOP_TICK_MS);
    this.loopTimer.unref();
  }

  stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.loopHist) {
      this.loopHist.disable();
      this.loopHist = null;
    }
    this.started = false;
  }

  getSystem(): SystemSnapshot {
    return {
      cpuModel: this.cpuModel,
      cpuCores: this.cpuCores,
      cpuPercent: this.cpuPercent,
      memoryUsed: this.memoryUsed,
      memoryTotal: this.memoryTotal,
      swapUsed: this.swapUsed,
      swapTotal: this.swapTotal,
      network: { ...this.network },
    };
  }

  getLoop(): LoopSnapshot {
    return { ...this.loop };
  }

  private readCpu(): void {
    let idle = 0;
    let total = 0;
    for (const cpu of os.cpus()) {
      const times = cpu.times;
      idle += times.idle;
      total +=
        times.user + times.nice + times.sys + times.idle + times.irq;
    }
    if (this.cpuPrev) {
      const idleDiff = idle - this.cpuPrev.idle;
      const totalDiff = total - this.cpuPrev.total;
      if (totalDiff > 0) {
        this.cpuPercent = clamp(
          100 * (1 - idleDiff / totalDiff),
          0,
          100,
        );
      }
    }
    this.cpuPrev = { idle, total };
  }

  private readMemory(): void {
    this.memoryTotal = os.totalmem();
    this.memoryUsed = Math.max(0, this.memoryTotal - os.freemem());
  }

  private startLoop(): void {
    try {
      this.loopHist = monitorEventLoopDelay({ resolution: 20 });
      this.loopHist.enable();
    } catch {
      this.loopHist = null;
    }
  }

  private readLoop(): void {
    const hist = this.loopHist;
    if (!hist) return;
    this.loop = {
      meanMs: hist.mean / 1e6,
      p99Ms: hist.percentile(99) / 1e6,
    };
    hist.reset();
  }

  private async readPlatform(): Promise<void> {
    if (this.platformBusy) return;
    this.platformBusy = true;
    try {
      const sample = await readPlatformSample();
      this.swapUsed = sample.swapUsed;
      this.swapTotal = sample.swapTotal;
      if (!sample.network) return;
      const now = Date.now();
      const prev = this.netPrev;
      const { rxBytes, txBytes } = sample.network;
      let rxBps = 0;
      let txBps = 0;
      if (prev) {
        const elapsed = Math.max(0.001, (now - prev.at) / 1000);
        rxBps = Math.max(0, (rxBytes - prev.rxBytes) / elapsed);
        txBps = Math.max(0, (txBytes - prev.txBytes) / elapsed);
      }
      this.netPrev = { at: now, rxBytes, txBytes };
      this.network = {
        available: true,
        rxBps,
        txBps,
        rxBytes,
        txBytes,
      };
    } finally {
      this.platformBusy = false;
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
