import { synthesizeTextToBuffer } from "./textToSpeech";
import { noteAnnouncement } from "../utils/recentAnnouncements";

// Serialize synthesis as well as playback. A slow synthesis must never overtake
// an earlier announcement or start speaking after Stop or a new command.
export class AnnouncementQueue {
  private pending: string[] = [];
  private active?: AbortController;
  private busy = false;
  private lastMessage = "";
  private lastTime = 0;

  constructor(private readonly output: () => AudioContext) {}

  enqueue(message: string): void {
    const text = message.trim();
    if (!text || (this.lastMessage === text && Date.now() - this.lastTime < 3000)) return;
    this.lastMessage = text;
    this.lastTime = Date.now();
    this.pending.push(text);
    void this.drain();
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    if (busy) this.active?.abort();
    else queueMicrotask(() => void this.drain());
  }

  clear(): void {
    this.pending = [];
    this.lastMessage = "";
    this.active?.abort();
    this.busy = false;
  }

  private async drain(): Promise<void> {
    if (this.active || this.busy) return;
    const text = this.pending.shift();
    if (!text) return;
    const controller = this.active = new AbortController();
    const { signal } = controller;
    // A browser may leave resume() pending until another user gesture.
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    let timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const { audioBuffer } = await Promise.race([synthesizeTextToBuffer({ text }, signal), aborted]);
      if (signal.aborted || !audioBuffer) return;
      const context = this.output();
      const buffer = await Promise.race([context.decodeAudioData(audioBuffer), aborted]);
      if (signal.aborted) return;
      if (context.state !== "running") await Promise.race([context.resume(), aborted]);
      if (signal.aborted) return;
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(), buffer.duration * 1000 + 2000);
      await new Promise<void>((resolve) => {
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        const finish = () => {
          signal.removeEventListener("abort", cancel);
          source.onended = null;
          source.disconnect();
          resolve();
        };
        const cancel = () => { try { source.stop(); } finally { finish(); } };
        signal.addEventListener("abort", cancel, { once: true });
        source.onended = finish;
        noteAnnouncement(text);
        source.start();
      });
    } catch {
      if (!signal.aborted) console.warn("Unable to play announcement");
    } finally {
      clearTimeout(timeout);
      this.active = undefined;
      void this.drain();
    }
  }
}
