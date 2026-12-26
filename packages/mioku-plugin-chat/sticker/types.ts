export interface StickerMetadata {
  category?: string;
  emotions?: string[];
  description?: string;
  overlayText?: string;
  tags?: string[];
  scenes?: string[];
  label?: string;
}

export interface StickerEntry {
  /** data/chat/meme 下的相对路径，含扩展名 */
  id: string;
  /** 绝对路径 */
  path: string;
  character: string;
  /** 图片所在文件夹（相对 data/chat/meme） */
  folder: string;
  /** 勾选单位：资源包文件夹用 packFolder，手动的用 character/folder */
  selectionKey: string;
  name: string;
  label: string;
  searchText: string;
  metadata?: StickerMetadata;
}

export interface StickerFilter {
  /** 旧版按角色筛选，folders 为空时生效 */
  characters?: string[];
  /** 旧版按单张表情筛选，folders 为空时生效 */
  stickers?: string[];
  /** 按文件夹/资源包勾选，优先于 characters/stickers */
  folders?: string[];
  character?: string;
}

export interface StickerSearchOptions extends StickerFilter {
  limit?: number;
}

export interface StickerSearchResult {
  entry: StickerEntry;
  score: number;
}
