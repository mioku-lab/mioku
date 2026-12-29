import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface PlatformSample {
  swapUsed: number;
  swapTotal: number;
  network: { rxBytes: number; txBytes: number } | null;
}

export async function readPlatformSample(): Promise<PlatformSample> {
  if (process.platform === "linux") return readLinuxSample();
  if (process.platform === "darwin") return readDarwinSample();
  return { swapUsed: 0, swapTotal: 0, network: null };
}

async function readLinuxSample(): Promise<PlatformSample> {
  const [meminfo, netdev] = await Promise.all([
    readFile("/proc/meminfo", "utf8").catch(() => ""),
    readFile("/proc/net/dev", "utf8").catch(() => ""),
  ]);
  return {
    ...parseLinuxSwap(meminfo),
    network: parseLinuxNetdev(netdev),
  };
}

function parseLinuxSwap(meminfo: string) {
  const read = (key: string): number | undefined => {
    const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, "m").exec(meminfo);
    return match ? Number(match[1]) * 1024 : undefined;
  };
  const total = read("SwapTotal");
  const free = read("SwapFree");
  if (total === undefined || free === undefined) {
    return { swapUsed: 0, swapTotal: 0 };
  }
  return { swapUsed: Math.max(0, total - free), swapTotal: total };
}

function parseLinuxNetdev(text: string) {
  let rxBytes = 0;
  let txBytes = 0;
  let found = false;
  for (const line of text.split("\n").slice(2)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    if (!name || name === "lo") continue;
    const fields = line.slice(colon + 1).trim().split(/\s+/);
    if (fields.length < 10) continue;
    const rx = Number(fields[0]);
    const tx = Number(fields[8]);
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    rxBytes += rx;
    txBytes += tx;
    found = true;
  }
  return found ? { rxBytes, txBytes } : null;
}

async function readDarwinSample(): Promise<PlatformSample> {
  const [swapText, netText] = await Promise.all([
    execFileAsync("/usr/sbin/sysctl", ["-n", "vm.swapusage"], { timeout: 2000 })
      .then((result) => result.stdout)
      .catch(() => ""),
    execFileAsync("/usr/sbin/netstat", ["-ibn"], { timeout: 2000 })
      .then((result) => result.stdout)
      .catch(() => ""),
  ]);
  const swap = parseDarwinSwap(swapText);
  return {
    swapUsed: swap.used,
    swapTotal: swap.total,
    network: parseDarwinNetstat(netText),
  };
}

function parseDarwinSwap(text: string) {
  const read = (key: string) => {
    const match = new RegExp(`${key}\\s*=\\s*([\\d.]+)\\s*([KMGTP]?)`, "i").exec(
      text,
    );
    if (!match) return 0;
    return toBytes(Number(match[1]), match[2]);
  };
  return { used: read("used"), total: read("total") };
}

function toBytes(value: number, unit: string): number {
  const scale: Record<string, number> = {
    "": 1,
    K: 1024,
    M: 1024 ** 2,
    G: 1024 ** 3,
    T: 1024 ** 4,
    P: 1024 ** 5,
  };
  return Number.isFinite(value) ? value * (scale[unit.toUpperCase()] ?? 1) : 0;
}

function parseDarwinNetstat(text: string) {
  const lines = text.split(/\r?\n/);
  const headerIndex = lines.findIndex(
    (line) => /\bIbytes\b/.test(line) && /\bObytes\b/.test(line),
  );
  if (headerIndex < 0) return null;
  const columns = lines[headerIndex].trim().split(/\s+/);
  const nameIndex = columns.indexOf("Name");
  const rxIndex = columns.indexOf("Ibytes");
  const txIndex = columns.indexOf("Obytes");
  if (nameIndex < 0 || rxIndex < 0 || txIndex < 0) return null;

  const totals = new Map<string, { rx: number; tx: number }>();
  for (const line of lines.slice(headerIndex + 1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length <= Math.max(nameIndex, rxIndex, txIndex)) continue;
    const name = fields[nameIndex];
    if (!name || name.startsWith("lo")) continue;
    const rx = Number(fields[rxIndex]);
    const tx = Number(fields[txIndex]);
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    const prev = totals.get(name);
    totals.set(name, {
      rx: Math.max(prev?.rx ?? 0, rx),
      tx: Math.max(prev?.tx ?? 0, tx),
    });
  }
  if (totals.size === 0) return null;

  let rxBytes = 0;
  let txBytes = 0;
  for (const value of totals.values()) {
    rxBytes += value.rx;
    txBytes += value.tx;
  }
  return { rxBytes, txBytes };
}
