import fs from "node:fs";
import { isRecord } from "../utils/record";
import type { StickerMetadata } from "./types";

function readText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || undefined;
}

function readTextList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? Array.from(new Set(items)) : undefined;
}

export function parseStickerMetadata(raw: unknown): StickerMetadata | undefined {
  if (!isRecord(raw)) return undefined;

  const metadata: StickerMetadata = {};
  const category = readText(raw.category);
  const description = readText(raw.description);
  const overlayText = readText(raw.overlay_text);
  const label = readText(raw.label);
  const emotions = readTextList(raw.emotions);
  const tags = readTextList(raw.tags);
  const scenes = readTextList(raw.scenes);

  if (category) metadata.category = category;
  if (description) metadata.description = description;
  if (overlayText) metadata.overlayText = overlayText;
  if (label) metadata.label = label;
  if (emotions) metadata.emotions = emotions;
  if (tags) metadata.tags = tags;
  if (scenes) metadata.scenes = scenes;

  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

export function readStickerMetadata(imagePath: string): StickerMetadata | undefined {
  const metadataPath = imagePath.replace(/\.[^./\\]+$/, ".json");
  if (metadataPath === imagePath) return undefined;
  try {
    return parseStickerMetadata(JSON.parse(fs.readFileSync(metadataPath, "utf8")));
  } catch {
    return undefined;
  }
}

export function stickerLabel(metadata: StickerMetadata | undefined, name: string): string {
  return metadata?.description || metadata?.label || name;
}

export function metadataSearchText(metadata: StickerMetadata | undefined): string {
  if (!metadata) return "";
  return [
    metadata.category,
    ...(metadata.emotions ?? []),
    metadata.description,
    metadata.overlayText,
    metadata.label,
    ...(metadata.tags ?? []),
    ...(metadata.scenes ?? []),
  ]
    .filter((part): part is string => Boolean(part))
    .join(" ");
}
