import fs from "node:fs";
import path from "node:path";
import {
  metadataSearchText,
  readStickerMetadata,
  stickerLabel,
} from "./metadata";
import type { StickerEntry } from "./types";

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

function walk(root: string, dir: string, entries: StickerEntry[]): void {
  let items: fs.Dirent[];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const item of items) {
    if (item.name.startsWith(".") || item.isSymbolicLink()) continue;
    const fullPath = path.join(dir, item.name);
    if (item.isDirectory()) {
      walk(root, fullPath, entries);
      continue;
    }
    if (!item.isFile()) continue;
    if (!IMAGE_EXTENSIONS.has(path.extname(item.name).toLowerCase())) continue;

    const id = path.relative(root, fullPath).split(path.sep).join("/");
    const character = id.split("/")[0] ?? "";
    const folderPath = path.posix.dirname(id);
    const folder = folderPath === "." ? "" : folderPath;
    const packFolder = folder.split("/").pop() ?? "";
    const selectionKey = packFolder.startsWith("pack-") ? packFolder : folder;
    const name = path.basename(item.name, path.extname(item.name));
    const metadata = readStickerMetadata(fullPath);
    entries.push({
      id,
      path: fullPath,
      character,
      folder,
      selectionKey,
      name,
      label: stickerLabel(metadata, name),
      searchText: [name, character, metadataSearchText(metadata)]
        .filter(Boolean)
        .join(" "),
      metadata,
    });
  }
}

export function scanStickerEntries(root: string): StickerEntry[] {
  if (!fs.existsSync(root)) return [];
  const entries: StickerEntry[] = [];
  walk(root, root, entries);
  return entries.sort((a, b) => a.id.localeCompare(b.id));
}
