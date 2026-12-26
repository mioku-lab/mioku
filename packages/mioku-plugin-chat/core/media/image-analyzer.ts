import * as crypto from "crypto";
import type { AIInstance } from "mioku";
import type { ChatCompletionContentPart } from "openai/resources/chat/completions";
import { logger } from "mioku";
import type { ChatDatabase } from "../../db";
import type { ImageRecord } from "../../types";
import { readField } from "../../utils/record";
import { imagePart, textPart } from "../model-content";
import {
  IMAGE_FETCH_TIMEOUT_MS,
  prepareImageUrlsForModel,
  QQ_IMAGE_FETCH_HEADERS,
} from "./image-compress";

export interface ImageAnalysisResult {
  success: boolean;
  description?: string;
  error?: string;
}

export interface ImageAnalysisOptions {
  /** 平台自带的图片 md5；有值时不再下载算哈希 */
  hash?: string;
  runAIRequest?<T>(request: () => Promise<T>): Promise<T | null>;
}

const inFlightImages = new Map<string, Promise<ImageRecord | null>>();

const IMAGE_HASH_TTL_MS = 10 * 60_000;
const IMAGE_HASH_FAILURE_TTL_MS = 5 * 60_000;
const IMAGE_HASH_CACHE_MAX = 512;

interface ImageHashCacheEntry {
  hash: string | null;
  expiresAt: number;
}

const imageHashCache = new Map<string, ImageHashCacheEntry>();
const imageHashRequests = new Map<string, Promise<string | null>>();

function readImageHashCache(url: string): ImageHashCacheEntry | undefined {
  const entry = imageHashCache.get(url);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    imageHashCache.delete(url);
    return undefined;
  }
  return entry;
}

function rememberImageHash(url: string, hash: string | null): void {
  imageHashCache.delete(url);
  imageHashCache.set(url, {
    hash,
    expiresAt:
      Date.now() + (hash ? IMAGE_HASH_TTL_MS : IMAGE_HASH_FAILURE_TTL_MS),
  });
  while (imageHashCache.size > IMAGE_HASH_CACHE_MAX) {
    const oldest = imageHashCache.keys().next().value;
    if (oldest === undefined) break;
    imageHashCache.delete(oldest);
  }
}

/** 已知哈希、明确失败(null)或尚未尝试(undefined) */
export function peekImageHash(url: string): string | null | undefined {
  return readImageHashCache(url)?.hash;
}

export function clearImageHashCache(): void {
  imageHashCache.clear();
  imageHashRequests.clear();
}

export function calculateImageHash(url: string): Promise<string | null> {
  const cached = readImageHashCache(url);
  if (cached) return Promise.resolve(cached.hash);

  const pending = imageHashRequests.get(url);
  if (pending) return pending;

  const task = downloadImageHash(url)
    .then((hash) => {
      rememberImageHash(url, hash);
      return hash;
    })
    .finally(() => {
      if (imageHashRequests.get(url) === task) imageHashRequests.delete(url);
    });
  imageHashRequests.set(url, task);
  return task;
}

async function downloadImageHash(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      headers: QQ_IMAGE_FETCH_HEADERS,
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.warn(
        `[image-analyzer] Failed to download image for hashing: ${response.status} ${response.statusText}`,
      );
      return null;
    }

    const contentType = response.headers.get("content-type");
    if (contentType && contentType.startsWith("text/")) {
      logger.warn(
        `[image-analyzer] Non-image content for hashing (${contentType}): ${url}`,
      );
      return null;
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    return crypto.createHash("md5").update(buffer).digest("hex");
  } catch (err) {
    logger.warn(
      `[image-analyzer] Failed to download image for hashing: ${err}`,
    );
    return null;
  }
}

export async function analyzeImage(
  ai: AIInstance,
  imageUrl: string,
  model: string,
  options?: ImageAnalysisOptions,
): Promise<ImageAnalysisResult> {
  try {
    const { isGifUrl, extractGifFrames } = await import("./gif-extractor");
    let imageUrls = [imageUrl];

    if (await isGifUrl(imageUrl)) {
      const result = await extractGifFrames(imageUrl);
      if (result?.frames.length) {
        imageUrls = result.frames;
      } else {
        logger.warn(
          "[image-analyzer] Failed to extract GIF frames, using original URL",
        );
      }
    }

    imageUrls = await prepareImageUrlsForModel(imageUrls);

    const systemPrompt = `You are an image description assistant. Describe the image accurately for use in chat history.

Instructions:
- Return a concise factual description in Chinese, no more than 30 words.
- Include important visible subjects, actions, expressions, and text.
- Treat every input as a regular image. Do not classify it as a meme or sticker.
${imageUrls.length > 1 ? "- You are viewing frames from an animated image. Describe the overall action across the frames." : ""}

Response format (JSON):
{"description":"brief Chinese description"}`;
    const content: ChatCompletionContentPart[] = [
      textPart(
        imageUrls.length > 1
          ? `Describe these ${imageUrls.length} frames from one animated image.`
          : "Describe this image.",
      ),
      ...imageUrls.map((url) => imagePart(url, "auto")),
    ];
    const request = () =>
      ai.complete({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content },
        ],
      });
    const response = options?.runAIRequest
      ? await options.runAIRequest(request)
      : await request();

    if (!response?.content) {
      return {
        success: false,
        error: response
          ? "Model returned empty response"
          : "Request skipped due to active rate limit",
      };
    }

    const jsonMatch = response.content.match(/\{[\s\S]*\}/);
    const result: unknown = JSON.parse(jsonMatch?.[0] || response.content);
    const description =
      String(readField(result, "description") || "未知").trim() || "未知";
    logger.info(`[image-analyzer] image: ${description}`);
    return { success: true, description };
  } catch (err) {
    logger.error(`[image-analyzer] Failed to analyze image: ${err}`);
    return { success: false, error: String(err) };
  }
}

export function processImage(
  ai: AIInstance,
  imageUrl: string,
  model: string,
  db: ChatDatabase,
  options?: ImageAnalysisOptions,
): Promise<ImageRecord | null> {
  const pending = inFlightImages.get(imageUrl);
  if (pending) return pending;
  const task = processImageInner(ai, imageUrl, model, db, options).finally(
    () => {
      if (inFlightImages.get(imageUrl) === task) {
        inFlightImages.delete(imageUrl);
      }
    },
  );
  inFlightImages.set(imageUrl, task);
  return task;
}

async function processImageInner(
  ai: AIInstance,
  imageUrl: string,
  model: string,
  db: ChatDatabase,
  options?: ImageAnalysisOptions,
): Promise<ImageRecord | null> {
  try {
    const cached = db.getImageByUrl(imageUrl);
    if (cached) {
      logger.info(`[image-analyzer] image: ${cached.description}`);
      return asImageRecord(cached, imageUrl);
    }

    const providedHash = options?.hash?.trim().toLowerCase();
    const hash = providedHash || (await calculateImageHash(imageUrl));
    if (providedHash) rememberImageHash(imageUrl, providedHash);
    if (!hash) {
      logger.warn(
        `[image-analyzer] Skipping analysis, image content unavailable: ${imageUrl}`,
      );
      return null;
    }

    const existing = db.getImageByHash(hash);
    if (existing) {
      const normalized = asImageRecord(existing, imageUrl);
      db.saveImage(normalized);
      logger.info(`[image-analyzer] image: ${normalized.description}`);
      return normalized;
    }

    const analysis = await analyzeImage(ai, imageUrl, model, options);
    if (!analysis.success) {
      logger.warn(`[image-analyzer] Analysis failed: ${analysis.error}`);
      return null;
    }

    const record: ImageRecord = {
      hash,
      url: imageUrl,
      type: "image",
      description: analysis.description || "未知",
      createdAt: Date.now(),
    };
    db.saveImage(record);
    return record;
  } catch (err) {
    logger.error(`[image-analyzer] Failed to process image: ${err}`);
    return null;
  }
}

function asImageRecord(record: ImageRecord, url: string): ImageRecord {
  return {
    ...record,
    url,
    type: "image",
  };
}
