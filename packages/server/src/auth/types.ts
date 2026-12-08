import type { Identity } from "@triple-h/chatbot/protocol";

/**
 * The caller, as the server established it. Every protected route, store and retriever takes a Principal: nothing
 * downstream reads identity from request headers, URLs or bodies.
 */
export interface Principal {
  /** Stable user id from the identity provider (JWT "sub"), the delegating backend, or "demo:<id>" in demo mode. */
  subject: string;
  /** Tenant / organisation. Data is always scoped by tenant AND project. */
  tenantId: string;
  /** The project this principal was verified for (membership was checked). */
  projectId: string;
  roles: string[];
  groups: string[];
  method: Identity["method"];
  /** Unverified demo identity (development only). */
  demo: boolean;
  /** Set when a trusted backend authenticated the call. */
  serviceId?: string;
  /** When the credential that established this principal expires (epoch ms; the JWT "exp"). Never the token itself. */
  expiresAt?: number;
}

/** 401 = no valid credential; 403 = valid credential, not allowed; 503 = identity could not be checked right now. */
export class AuthError extends Error {
  constructor(
    readonly status: 401 | 403 | 503,
    readonly code: string,
    message: string,
    /** Server-side detail for logs only (never sent to clients, never contains a token). */
    readonly reason: string,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

export function toIdentity(p: Principal): Identity {
  return { subject: p.subject, tenantId: p.tenantId, projectId: p.projectId, roles: p.roles, groups: p.groups, method: p.method, demo: p.demo };
}
