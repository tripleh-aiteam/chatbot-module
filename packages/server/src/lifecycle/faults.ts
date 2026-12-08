/**
 * DEVELOPMENT ONLY: wraps the attachment storage so the review page can simulate failed file deletions and watch the
 * clean-up job retry. buildApp only uses it when CHATBOT_ENV=development and a project sets devLifecycleControls
 * (assertAuthPolicy refuses that flag in production), so production storage is never wrapped.
 */
import type { AttachmentStorage } from "../attachments/index.js";

export class FaultInjectingAttachmentStorage implements AttachmentStorage {
  readonly kind: string;
  private failDeletes = 0;
  /** Deletions that failed on purpose (for the review page). */
  injected = 0;

  constructor(private readonly inner: AttachmentStorage) {
    this.kind = inner.kind;
  }

  /** The next `n` file deletions fail with EBUSY (as a locked file on Windows would). */
  failNextDeletes(n: number): void {
    this.failDeletes = Math.max(0, Math.min(100, Math.floor(n)));
  }

  get pendingFailures(): number {
    return this.failDeletes;
  }

  put(key: string, bytes: Buffer): Promise<void> {
    return this.inner.put(key, bytes);
  }

  get(key: string): Promise<Buffer> {
    return this.inner.get(key);
  }

  async delete(key: string): Promise<void> {
    if (this.failDeletes > 0) {
      this.failDeletes--;
      this.injected++;
      throw Object.assign(new Error("simulated clean-up failure (development fault injection)"), { code: "EBUSY" });
    }
    return this.inner.delete(key);
  }
}
