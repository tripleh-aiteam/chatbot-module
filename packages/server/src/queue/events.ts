/**
 * In-process fan-out of queue changes and live answer events to the SSE streams this process serves.
 * Cross-process changes arrive through PostgreSQL LISTEN/NOTIFY (postgres.ts) and are re-emitted here as "changed".
 * Events carry no authority: every stream re-reads the authoritative snapshot (owner-scoped) on "changed".
 */
import { EventEmitter } from "node:events";
import type { ConversationEvent } from "@triple-h/chatbot/protocol";

export type BusMessage = { type: "changed" } | { type: "deleted" } | { type: "event"; event: ConversationEvent };

export class QueueEvents {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  changed(conversationId: string): void {
    this.emitter.emit(conversationId, { type: "changed" } satisfies BusMessage);
  }

  /** The conversation was deleted: streams end with a conversation.deleted event (also sent for cross-process NOTIFY). */
  deleted(conversationId: string): void {
    this.emitter.emit(conversationId, { type: "deleted" } satisfies BusMessage);
  }

  event(conversationId: string, event: ConversationEvent): void {
    this.emitter.emit(conversationId, { type: "event", event } satisfies BusMessage);
  }

  subscribe(conversationId: string, fn: (m: BusMessage) => void): () => void {
    this.emitter.on(conversationId, fn);
    return () => this.emitter.off(conversationId, fn);
  }
}
