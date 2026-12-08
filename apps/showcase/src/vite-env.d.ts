/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_CHATBOT_API_URL?: string;
  /** Development only: the FICTIONAL local identity provider (scripts/dev-idp.mjs). */
  readonly VITE_DEV_IDP_URL?: string;
  /** Development only: the FAKE upstream search (scripts/fake-upstream.mjs). */
  readonly VITE_REVIEW_UPSTREAM_URL?: string;
}
