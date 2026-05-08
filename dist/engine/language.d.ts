/**
 * Lightweight language detection — Hangul majority → Korean, else English.
 */
export declare function detectLanguage(text: string): "en" | "ko";
export declare function pick<T extends string>(byLang: {
    en?: T;
    ko?: T;
} | undefined, language: "en" | "ko", fallback?: T): T;
