import type { SelfState } from "./types";

export function renderSelfState(state: SelfState): string {
  const { system, uptime, runtime, plugins, bots } = state;
  const lines = ["## 自身状态（程序采集的事实，不是新消息）"];
  lines.push(
    `- 运行：进程连续运行 ${formatDuration(uptime.processMs)}；系统 ${formatDuration(uptime.systemMs)}（上次启动 ${formatTime(uptime.bootAt)}）`,
  );
  const swapText =
    system.swapTotal > 0
      ? `${formatBytes(system.swapUsed)}/${formatBytes(system.swapTotal)}（${percent(system.swapUsed, system.swapTotal)}%）`
      : "—";
  lines.push(
    `- 资源：CPU ${system.cpuModel}（${system.cpuCores}核，${system.cpuPercent.toFixed(1)}%）；内存 ${formatBytes(system.memoryUsed)}/${formatBytes(system.memoryTotal)}（${percent(system.memoryUsed, system.memoryTotal)}%）；Swap ${swapText}`,
  );
  if (system.network.available) {
    lines.push(
      `- 网络：↓ ${formatRate(system.network.rxBps)}（累计 ${formatBytes(system.network.rxBytes)}） / ↑ ${formatRate(system.network.txBps)}（累计 ${formatBytes(system.network.txBytes)}）`,
    );
  } else {
    lines.push("- 网络：不可用");
  }
  lines.push(
    `- 运行时：RSS ${formatBytes(runtime.rss)}；Heap ${formatBytes(runtime.heapUsed)}/${formatBytes(runtime.heapTotal)}；Loop 延迟 ${runtime.loopMeanMs.toFixed(1)}ms（均值）/ ${runtime.loopP99Ms.toFixed(1)}ms（p99）`,
  );
  lines.push(`- 插件：启用 ${plugins.enabled} / 安装 ${plugins.installed}`);
  lines.push(
    `- 账号：好友 ${bots.friends} / 群 ${bots.groups}；今日收 ${bots.receivedToday} / 发 ${bots.sentToday}`,
  );
  return lines.join("\n");
}

function formatBytes(bytes: number): string {
  const value = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)}GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)}MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)}KB`;
  return `${Math.round(value)}B`;
}

function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}小时${minutes % 60}分`;
  return `${Math.floor(hours / 24)}天${hours % 24}小时`;
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function percent(used: number, total: number): string {
  return total > 0 ? ((used / total) * 100).toFixed(1) : "0.0";
}
