export interface NetworkSnapshot {
  available: boolean;
  rxBps: number;
  txBps: number;
  rxBytes: number;
  txBytes: number;
}

export interface SystemSnapshot {
  cpuModel: string;
  cpuCores: number;
  cpuPercent: number;
  memoryUsed: number;
  memoryTotal: number;
  swapUsed: number;
  swapTotal: number;
  network: NetworkSnapshot;
}

export interface LoopSnapshot {
  meanMs: number;
  p99Ms: number;
}

export interface UptimeSnapshot {
  processMs: number;
  systemMs: number;
  bootAt: number;
}

export interface RuntimeSnapshot {
  rss: number;
  heapUsed: number;
  heapTotal: number;
  loopMeanMs: number;
  loopP99Ms: number;
}

export interface PluginCounts {
  installed: number;
  enabled: number;
}

export interface BotStatsSnapshot {
  friends: number;
  groups: number;
  sentToday: number;
  receivedToday: number;
}

export interface SelfState {
  now: number;
  system: SystemSnapshot;
  uptime: UptimeSnapshot;
  runtime: RuntimeSnapshot;
  plugins: PluginCounts;
  bots: BotStatsSnapshot;
}
