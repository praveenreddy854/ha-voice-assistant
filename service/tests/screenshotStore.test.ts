import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { cropScreenshot, waitForScreenshot } from "../src/agents/common/screenshotStore";

test("a screenshot from before the last TV action is never returned", async t => {
  const id = `frame-test-${process.pid}`, dir = path.join(process.cwd(), "out", id);
  await fs.mkdir(dir, { recursive: true });
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const old = path.join(dir, "2026-01-01T00-00-00.jpg");
  await fs.writeFile(old, "old");
  await fs.utimes(old, new Date(Date.now() - 10000), new Date(Date.now() - 10000));
  const waiting = waitForScreenshot(id, Date.now() - 1000);
  setTimeout(() => void fs.writeFile(path.join(dir, "2026-01-01T00-00-01.jpg"), "new"), 200);
  assert.equal(Buffer.from((await waiting)!.base64, "base64").toString(), "new");
});

test("a region is cropped from the full frame, enlarged, and clamped to its edges", async () => {
  const right = await sharp({ create: { width: 200, height: 200, channels: 3, background: "white" } }).png().toBuffer();
  const frame = await sharp({ create: { width: 400, height: 200, channels: 3, background: "black" } })
    .composite([{ input: right, left: 200, top: 0 }]).jpeg().toBuffer();
  const crop = Buffer.from(await cropScreenshot(frame.toString("base64"), { left: 0.6, top: 0.5, width: 0.9, height: 0.9 }), "base64");
  assert.equal((await sharp(crop).metadata()).width, 1280);
  assert.ok((await sharp(crop).stats()).channels[0].mean > 250);
});
