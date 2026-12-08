/**
 * FICTIONAL demo documents for each sample project. No real people, companies, cases or data.
 * Loaded by `npm run db:seed` (PostgreSQL) and automatically in memory demo mode.
 */
import type { DocumentInput } from "../rag/types.js";

export const DEMO_DOCUMENTS: Record<string, DocumentInput[]> = {
  "digital-twin": [
    {
      sourceId: "demo-dt-1",
      title: "Demo note: weekly sync with the Orion team",
      text: "Fictional note. The Orion team agreed to move the prototype review to Thursday at 14:00. Mina will prepare the demo data set. The open question is whether the dashboard needs a Korean version first.",
    },
    {
      sourceId: "demo-dt-2",
      title: "Demo policy: never-read list",
      text: "Fictional policy. Sources on the never-read list are not imported and are never used in answers. Paused sources keep their data but are left out of answers until they are resumed.",
    },
  ],
  "law-agent": [
    {
      sourceId: "demo-law-1",
      title: "Demo memo: lease notice periods (fictional)",
      text: "Fictional memo for testing only, not legal advice. In this invented scenario a tenant must give the landlord two months' written notice before moving out. The memo cites no real statute.",
    },
  ],
  lrt: [
    {
      sourceId: "demo-lrt-1",
      title: "Demo diary: fictional person A",
      text: "Fictional record. Person A walked 6,200 steps on Monday, ate bibimbap for lunch (about 600 kcal), and slept seven hours. Weekly goal: 8,000 steps a day.",
    },
  ],
  "meeting-agent": [
    {
      sourceId: "demo-meet-1",
      title: "Demo minutes: product planning (fictional)",
      text: "Fictional minutes. Decisions: launch the beta on 15 March; Jae owns the onboarding checklist. Action items: draft the release notes by Friday; book the usability test room.",
    },
  ],
  // Verified review project (fictional tenant "acme"): one project-wide document every member may read.
  review: [
    {
      sourceId: "demo-review-handbook",
      title: "Acme handbook (fictional): office hours",
      text: "Fictional handbook for the permission review. The Acme office is open from 09:00 to 18:00. Everyone in the project may read this document.",
    },
  ],
  showcase: [
    {
      sourceId: "demo-showcase-1",
      title: "About the chatbot platform",
      text: "The reusable chatbot platform gives every project the same chat window, headless client and backend. Projects choose their own model provider and knowledge source. Answers cite their sources with numbers like [1].",
    },
    {
      sourceId: "demo-showcase-2",
      title: "Persistence modes",
      text: "PostgreSQL mode stores conversations, messages and knowledge durably. Memory mode is a demo: it forgets everything when the API stops, and the chat window says so.",
    },
  ],
};

/** Tenants for fixtures of verified projects without a fixed tenant. */
export const FIXTURE_TENANTS: Record<string, string> = { review: "acme" };
