/**
 * Screenshot Store for Typing Validation
 *
 * The client continuously captures screenshots (~1/sec) and POSTs them to the server.
 * The server saves them to: out/{sessionId}/{datetime}.jpg
 * The deterministic typing tool reads the latest image when it needs to validate.
 */

import { promises as fs } from "fs";
import * as path from "path";
import sharp from "sharp";
import { delay } from "./utils";

function getTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

function getSessionDir(sessionId: string): string {
  return path.join(process.cwd(), "out", sessionId);
}

export interface StoredScreenshot {
  base64: string;
  contentType: string;
  filePath: string;
  capturedAt: number;
}

/** Part of the frame to enlarge, as fractions of its width and height. */
export interface ScreenshotRegion {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Save a screenshot from the client to disk.
 * Path: out/{sessionId}/{datetime}.jpg
 */
export async function saveScreenshot(
  sessionId: string,
  base64: string,
): Promise<string> {
  const dir = getSessionDir(sessionId);
  await ensureDir(dir);

  const fileName = `${getTimestamp()}.jpg`;
  const filePath = path.join(dir, fileName);

  const buffer = Buffer.from(base64, "base64");
  await fs.writeFile(filePath, buffer);
  return filePath;
}

/**
 * Read the latest screenshot from the session's directory.
 * Files are named with ISO timestamps so alphabetical sort gives chronological order.
 */
export async function getLatestScreenshot(
  sessionId: string,
): Promise<StoredScreenshot | undefined> {
  const dir = getSessionDir(sessionId);

  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return undefined;
  }

  const jpgFiles = files
    .filter((f) => f.endsWith(".jpg"))
    .sort()
    .reverse(); // latest first (ISO timestamp strings sort alphabetically)

  if (jpgFiles.length === 0) return undefined;

  const filePath = path.join(dir, jpgFiles[0]);

  try {
    const [buffer, stats] = await Promise.all([fs.readFile(filePath), fs.stat(filePath)]);
    return {
      capturedAt: stats.mtimeMs,
      base64: buffer.toString("base64"),
      contentType: "image/jpeg",
      filePath,
    };
  } catch {
    return undefined;
  }
}

/** Wait for a frame saved at or after notBefore, so an old screen is never returned. */
export async function waitForScreenshot(
  sessionId: string,
  notBefore: number,
  abortSignal?: AbortSignal,
  waitIfPaused?: () => Promise<void>,
): Promise<StoredScreenshot | undefined> {
  // A cold RTSP connection commonly needs 3-7s for its first frame.
  const deadline = Math.max(Date.now(), notBefore) + 8000;
  do {
    await waitIfPaused?.();
    abortSignal?.throwIfAborted();
    const screenshot = await getLatestScreenshot(sessionId);
    if (screenshot && screenshot.capturedAt >= notBefore) return screenshot;
    await delay(500, abortSignal);
  } while (Date.now() < deadline);
  return undefined;
}

/** Crop at native resolution and enlarge, so a distant TV stays readable to the model. */
export async function cropScreenshot(base64: string, region: ScreenshotRegion): Promise<string> {
  const image = sharp(Buffer.from(base64, "base64"));
  const { width = 0, height = 0 } = await image.metadata();
  const left = Math.min(width - 1, Math.floor(region.left * width));
  const top = Math.min(height - 1, Math.floor(region.top * height));
  const cropped = await image
    .extract({
      left,
      top,
      width: Math.max(1, Math.min(width - left, Math.round(region.width * width))),
      height: Math.max(1, Math.min(height - top, Math.round(region.height * height))),
    })
    .resize({ width: 1280 })
    .jpeg({ quality: 90 })
    .toBuffer();
  return cropped.toString("base64");
}
