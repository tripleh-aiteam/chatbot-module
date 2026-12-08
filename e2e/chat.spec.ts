import { expect, test } from "@playwright/test";

const assistant = (page: import("@playwright/test").Page) => page.getByTestId("chatbot-turn-assistant").last();

test("the showcase reaches the API and shows the persistence mode", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("status-bar")).toContainText("protocol v2");
  const mode = process.env.E2E_STORAGE === "postgres" ? "PostgreSQL (durable)" : "MEMORY DEMO";
  await expect(page.getByTestId("persistence-mode")).toContainText(mode);
  await expect(page.getByTestId("chatbot-persistence")).toContainText(process.env.E2E_STORAGE === "postgres" ? "Saved" : "not saved");
});

test("a mock-backed conversation streams token by token, cites sources, and survives a reload", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("Hi! Ask me about the chatbot platform.")).toBeVisible();
  await page.getByTestId("chatbot-input").fill("What persistence modes are there?");
  await page.getByTestId("chatbot-send").click();

  // While streaming, the answer is visible but incomplete.
  await expect(assistant(page)).toHaveAttribute("data-status", "streaming");
  const partial = await assistant(page).innerText();
  await expect(assistant(page)).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  const full = await assistant(page).innerText();
  expect(full.length).toBeGreaterThan(partial.length);
  expect(full).toContain("Persistence modes");
  expect(full).toContain("[1]");
  expect(full).toContain("Deterministic mock provider");
  await page.getByTestId("chatbot-sources").locator("summary").click();
  await expect(page.getByTestId("chatbot-sources")).toContainText("Persistence modes");

  // Reload: the conversation is loaded back from the API.
  await page.reload();
  await expect(assistant(page)).toContainText("Deterministic mock provider");
  await expect(page.getByTestId("chatbot-turn-user")).toContainText("What persistence modes are there?");
});

test("per-project knowledge and safe action buttons", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("project-select").selectOption("example-meetings");
  await expect(page.getByText("Ask me about decisions and action items from your meetings.")).toBeVisible();
  await page.getByTestId("chatbot-input").fill("What was decided about the beta launch? open /meetings");
  await page.getByTestId("chatbot-send").click();
  await expect(assistant(page)).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  await expect(assistant(page)).toContainText("Demo minutes: product planning");
  // the action is offered as a button; nothing ran on its own
  await expect(page.getByTestId("chatbot-action")).toHaveText("Open /meetings");
  expect(new URL(page.url()).pathname).toBe("/");
});

test("Stop ends a streaming answer, keeps what arrived, and pauses until Resume", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("chatbot-input").fill("Tell me something long");
  await page.getByTestId("chatbot-send").click();
  await expect(assistant(page)).toHaveAttribute("data-status", "streaming");
  await page.getByTestId("chatbot-stop").click();
  await expect(assistant(page)).toHaveAttribute("data-status", "cancelled");
  await expect(page.getByTestId("chatbot-paused")).toHaveAttribute("data-reason", "stopped");
  await expect(page.getByTestId("chatbot-send")).toBeVisible();
  await page.getByTestId("chatbot-resume").click();
  await expect(page.getByTestId("chatbot-paused")).toHaveCount(0);
});

test("the headless client streams without the React components", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("headless-run").click();
  await expect(page.getByTestId("headless-log")).toContainText("done  finish=stop", { timeout: 15_000 });
  await expect(page.getByTestId("headless-output")).toContainText("Mock reply from the Chatbot Showcase assistant");
});

test("the universal embed works on a plain HTML page", async ({ page, request }) => {
  const built = await request.get("/embed/chatbot-embed.js");
  test.skip(built.status() !== 200, "embed not built (npm run build -w @triple-h/chatbot)");
  await page.goto("/");
  const href = await page.getByTestId("embed-link").getAttribute("href");
  await page.goto(href!);
  const chat = page.locator("#chat");
  await expect(chat.getByTestId("chatbot-panel")).toBeVisible(); // Playwright pierces the open shadow root
  await chat.getByTestId("chatbot-input").fill("What was decided about the beta launch?");
  await chat.getByTestId("chatbot-send").click();
  await expect(chat.getByTestId("chatbot-turn-assistant")).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  await expect(chat.getByTestId("chatbot-turn-assistant")).toContainText("beta");
});
