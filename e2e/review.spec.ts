import { expect, test } from "@playwright/test";
import { TINY_PNG, makePdf } from "../packages/server/test/fixtures/files";

// The local review sections run against the REAL API with fictional users signed by the dev IdP.
// Needs development keys (`npm run auth:dev-setup`); the Playwright web server runs it with --if-missing.
const SECTIONS = ["auth", "isolation", "documents", "revocation", "adapter", "queue", "lifecycle", "messages", "layouts", "rag", "files", "providers", "actions", "voice"];

for (const id of SECTIONS) {
  test(`review page: every ${id} check passes against the real API`, async ({ page }) => {
    const long = id === "queue" || id === "lifecycle"; // queue: a 30-second sign-in expiry scenario; lifecycle: clean-up retries
    test.setTimeout(long ? 240_000 : 60_000);
    await page.goto(`/review.html#${id}`);
    const section = page.getByTestId(`review-${id}`);
    await section.getByTestId(`run-${id}`).click();
    const total = await section.locator("[data-testid^=check-]").count();
    expect(total).toBeGreaterThan(0);
    await expect.poll(async () => section.locator("[data-state=pass], [data-state=fail]").count(), { timeout: long ? 230_000 : 50_000 }).toBe(total);
    const failed = await section.locator("[data-state=fail]").allInnerTexts();
    expect(failed, failed.join(" | ")).toEqual([]);
    await expect(section.getByTestId(`summary-${id}`)).toHaveText(`${total}/${total} passed`);
  });
}

test("review page: chat as a fictional user, queue a second question while the first streams", async ({ page }) => {
  await page.goto("/review.html#auth");
  const section = page.getByTestId("review-auth");
  await section.locator("summary").click();
  const panel = section.getByTestId("chatbot-panel");
  await expect(panel.getByTestId("chatbot-demo-identity")).toHaveCount(0); // verified project: no demo label
  await panel.getByTestId("chatbot-input").fill("What are the office hours?");
  await panel.getByTestId("chatbot-input").press("Enter");
  await panel.getByTestId("chatbot-input").fill("And who may read the handbook?");
  await panel.getByTestId("chatbot-input").press("Enter");
  await expect(panel.getByTestId("chatbot-turn-user")).toHaveCount(2, { timeout: 20_000 });
  await expect(panel.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  await expect(panel.getByTestId("chatbot-turn-assistant")).toHaveCount(2);
});

test("queue UI: Stop pauses, Resume continues, and a second tab and a reload show the same server queue", async ({ browser }) => {
  test.setTimeout(90_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  const open = async (p: typeof page) => {
    await p.goto("/review.html#queue");
    const section = p.getByTestId("review-queue");
    await section.locator("summary").click();
    return section.getByTestId("chatbot-panel");
  };
  const panel = await open(page);
  await panel.getByTestId("chatbot-new-chat").click();
  await panel.getByTestId("chatbot-input").fill("[slow] first, answered slowly");
  await panel.getByTestId("chatbot-input").press("Enter");
  await expect(panel.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "streaming", { timeout: 15_000 });
  await panel.getByTestId("chatbot-input").fill("second, waits");
  await panel.getByTestId("chatbot-input").press("Enter");
  await expect(panel.getByTestId("chatbot-queued-item")).toHaveAttribute("data-status", "queued");

  // a second tab (same browser, same fictional user) sees the same queue from the server
  const tab2 = await context.newPage();
  const panel2 = await open(tab2);
  await expect(panel2.getByTestId("chatbot-queued-text")).toHaveText("second, waits", { timeout: 15_000 });

  // Stop in tab 2: the answer in tab 1 becomes "cancelled" and the queue pauses in both tabs
  await panel2.getByTestId("chatbot-stop").click();
  await expect(panel.getByTestId("chatbot-paused")).toHaveAttribute("data-reason", "stopped", { timeout: 15_000 });
  await expect(panel.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "cancelled");
  await expect(panel2.getByTestId("chatbot-paused")).toBeVisible();

  // reload tab 1: still paused, the waiting message is still there (nothing was answered meanwhile)
  await page.reload();
  const again = await open(page);
  await expect(again.getByTestId("chatbot-paused")).toBeVisible({ timeout: 15_000 });
  await expect(again.getByTestId("chatbot-queued-text")).toHaveText("second, waits");
  await expect(again.getByTestId("chatbot-turn-user")).toHaveCount(1);

  await again.getByTestId("chatbot-resume").click();
  await expect(again.getByTestId("chatbot-turn-user")).toHaveCount(2, { timeout: 15_000 });
  await expect(again.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  await expect(panel2.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  await expect(again.getByTestId("chatbot-queue")).toHaveCount(0);
  await context.close();
});

test("queue UI: a failure offers Retry and Skip; nothing is retried on its own", async ({ page }) => {
  await page.goto("/review.html#queue");
  const section = page.getByTestId("review-queue");
  await section.locator("summary").click();
  const panel = section.getByTestId("chatbot-panel");
  await panel.getByTestId("chatbot-new-chat").click();
  await panel.getByTestId("chatbot-input").fill(`[fail-once] e2e ${Date.now()}`);
  await panel.getByTestId("chatbot-input").press("Enter");
  await panel.getByTestId("chatbot-input").fill("after the failure");
  await panel.getByTestId("chatbot-input").press("Enter");
  await expect(panel.getByTestId("chatbot-paused")).toHaveAttribute("data-reason", "failed", { timeout: 15_000 });
  await expect(panel.getByTestId("chatbot-attention-item")).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(panel.getByTestId("chatbot-turn-user")).toHaveCount(1); // "after the failure" did not start
  await panel.getByTestId("chatbot-retry").click();
  await expect(panel.getByTestId("chatbot-turn-user")).toHaveCount(2, { timeout: 20_000 });
  await expect(panel.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  await expect(panel.getByTestId("chatbot-paused")).toHaveCount(0);
});

test("lifecycle UI: export downloads a file, delete asks first and clears this tab and another tab", async ({ browser }) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({ acceptDownloads: true });
  const open = async () => {
    const p = await context.newPage();
    await p.goto("/review.html#lifecycle");
    const section = p.getByTestId("review-lifecycle");
    await section.locator("summary").click();
    return { p, panel: section.getByTestId("chatbot-panel") };
  };
  const { p: page, panel } = await open();
  await panel.getByTestId("chatbot-new-chat").click();
  await panel.getByTestId("chatbot-input").fill("What are the office hours?");
  await panel.getByTestId("chatbot-input").press("Enter");
  await expect(panel.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "complete", { timeout: 20_000 });

  await panel.getByTestId("chatbot-conversation-menu").click();
  const download = page.waitForEvent("download");
  await panel.getByTestId("chatbot-export-markdown").click();
  expect((await download).suggestedFilename()).toMatch(/^chatbot-conversation-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.md$/);
  await expect(panel.getByTestId("chatbot-exported")).toBeVisible();

  const { panel: panel2 } = await open(); // same fictional user, same conversation
  await expect(panel2.getByTestId("chatbot-turn-user")).toHaveCount(1, { timeout: 15_000 });

  await panel.getByTestId("chatbot-conversation-menu").click();
  await panel.getByTestId("chatbot-delete-conversation").click();
  await expect(panel.getByTestId("chatbot-delete-dialog")).toBeVisible();
  await panel.getByTestId("chatbot-delete-cancel").click();
  await expect(panel.getByTestId("chatbot-turn-user")).toHaveCount(1);
  await panel.getByTestId("chatbot-conversation-menu").click();
  await panel.getByTestId("chatbot-delete-conversation").click();
  await panel.getByTestId("chatbot-delete-confirm").click();
  await expect(panel.getByTestId("chatbot-deleted")).toHaveAttribute("data-kind", "deleted", { timeout: 15_000 });
  await expect(panel.getByTestId("chatbot-turn-user")).toHaveCount(0);
  await expect(panel2.getByTestId("chatbot-deleted")).toHaveAttribute("data-kind", "deleted_elsewhere", { timeout: 15_000 });
  await expect(panel2.getByTestId("chatbot-turn-user")).toHaveCount(0);
  await context.close();
});

test("messages UI: Markdown answer, edit as a branch, open the original (fictional user, mock model)", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/review.html#messages");
  const section = page.getByTestId("review-messages");
  await section.locator("summary").first().click();
  const panel = section.getByTestId("chatbot-panel");
  const input = panel.getByTestId("chatbot-input");
  await input.fill("Show me markdown");
  await input.press("Enter");
  const answer = panel.getByTestId("chatbot-turn-assistant").last();
  await expect(answer).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  await expect(answer.locator("table th").first()).toHaveText("Item");
  await expect(answer.getByTestId("chatbot-code-block")).toContainText("const total");
  await expect(answer.locator("script, img")).toHaveCount(0);
  await expect(answer.getByTestId("chatbot-image-blocked")).toBeVisible();

  await input.fill("second question");
  await input.press("Enter");
  await expect(panel.getByTestId("chatbot-turn-assistant")).toHaveCount(2, { timeout: 20_000 });
  await expect(panel.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  await panel.getByTestId("chatbot-turn-user").last().getByTestId("chatbot-edit-message").click();
  await panel.getByTestId("chatbot-message-edit-input").fill("second question, edited");
  await panel.getByTestId("chatbot-message-edit-send").click();
  await expect(panel.getByTestId("chatbot-branch-banner")).toHaveAttribute("data-kind", "edit", { timeout: 20_000 });
  await expect(panel.getByTestId("chatbot-turn-user").getByTestId("chatbot-message-text")).toHaveText(["Show me markdown", "second question, edited"], { timeout: 20_000 });
  await panel.getByTestId("chatbot-open-original").click();
  await expect(panel.getByTestId("chatbot-turn-user").getByTestId("chatbot-message-text")).toHaveText(["Show me markdown", "second question"], { timeout: 20_000 });
  // the list shows both, the branch marked
  await panel.getByTestId("chatbot-conversations-toggle").click();
  await expect(panel.getByTestId("chatbot-conversation-item").filter({ hasText: "↳" })).not.toHaveCount(0);
});

test("files UI: each attached file shows how it was read; a mismatched file is refused (fictional files)", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/review.html#files");
  const section = page.getByTestId("review-files");
  await section.locator("summary").first().click();
  const panel = section.getByTestId("chatbot-panel");
  const file = panel.getByTestId("chatbot-file");
  await file.setInputFiles({ name: "guide.pdf", mimeType: "application/pdf", buffer: Buffer.from(makePdf([["Kettle guide"], ["Descale monthly"]])) });
  const chips = panel.getByTestId("chatbot-attachment");
  await expect(chips).toHaveCount(1, { timeout: 20_000 });
  await expect(chips.first()).toHaveAttribute("data-reading", "read");
  await expect(chips.first().getByTestId("chatbot-attachment-reading")).toContainText("2 pages read");
  await file.setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG) });
  await expect(chips).toHaveCount(2, { timeout: 20_000 });
  await expect(chips.nth(1)).toHaveAttribute("data-reading", "read"); // FAKE OCR (declared local) for the review project
  await file.setInputFiles({ name: "fake.pdf", mimeType: "application/pdf", buffer: Buffer.from("MZ not a PDF") });
  await expect(panel.getByRole("alert")).toContainText("does not match its type", { timeout: 20_000 });
  await expect(chips).toHaveCount(2);
  // send with the readable PDF; the answer completes and the sent message lists the file
  await chips.nth(1).getByRole("button").click();
  const input = panel.getByTestId("chatbot-input");
  await input.fill("What does the guide say?");
  await input.press("Enter");
  await expect(panel.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  await expect(panel.getByTestId("chatbot-turn-user").last()).toContainText("guide.pdf");
});

test("providers UI: an answer from a fallback model says so (main model down on purpose)", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/review.html#providers");
  const section = page.getByTestId("review-providers");
  await section.locator("summary").first().click();
  const panel = section.getByTestId("chatbot-panel");
  const input = panel.getByTestId("chatbot-input");
  await input.fill("Hello, who is answering?");
  await input.press("Enter");
  const answer = panel.getByTestId("chatbot-turn-assistant").last();
  await expect(answer).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  // which fallback answers depends on whether the question retrieved knowledge (then only the local mock may answer;
  // the section's checks cover both cases); either way the answer must say a backup model gave it
  await expect(answer.getByTestId("chatbot-answered-by-backup")).toContainText("backup model");
  await expect(answer).toContainText(/FAKE cloud answer|Deterministic mock provider/);
});

test("actions UI: a server tool asks first with the exact values, Cancel runs nothing, confirming runs it once", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/review.html#actions");
  const section = page.getByTestId("review-actions");
  await section.locator("summary").first().click();
  const panel = section.getByTestId("chatbot-panel");
  const input = panel.getByTestId("chatbot-input");
  const title = `Printer jam e2e ${Date.now()}`;
  await input.fill(`use tool create_ticket {"title":"${title}","priority":"high"}`);
  await input.press("Enter");
  const answer = panel.getByTestId("chatbot-turn-assistant").last();
  await expect(answer).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  const button = answer.getByTestId("chatbot-action");
  await expect(button).toHaveAttribute("data-run", "server");
  await button.click();
  const dialog = panel.getByTestId("chatbot-action-confirm");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("chatbot-action-params")).toContainText(title);
  await expect(dialog.getByTestId("chatbot-action-params")).toContainText("high");
  await dialog.getByTestId("chatbot-action-cancel").click();
  await expect(dialog).toBeHidden();
  await expect(answer.getByTestId("chatbot-action-result")).toHaveCount(0); // Cancel ran nothing
  await button.click();
  await panel.getByTestId("chatbot-action-confirm-run").click();
  const result = answer.getByTestId("chatbot-action-result");
  await expect(result).toContainText(`FAKE ticket`, { timeout: 10_000 });
  await expect(result).toContainText(title);
  await expect(result).toHaveAttribute("data-kind", "ok");
  // a page the user may not open is never offered
  await input.fill("go to page admin");
  await input.press("Enter");
  const refused = panel.getByTestId("chatbot-turn-assistant").last();
  await expect(refused).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  await expect(panel.getByTestId("chatbot-turn-assistant")).toHaveCount(2);
  await expect(refused.getByTestId("chatbot-action")).toHaveCount(0);
});

test("layouts: the widget opens full screen on a phone-sized viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto("/review.html#layouts");
  await page.getByTestId("layout-widget-toggle").click();
  const panel = page.locator(".thcb-widget [data-testid='chatbot-panel']");
  await expect(panel).toBeVisible();
  const box = await panel.boundingBox();
  expect(Math.round(box!.width)).toBe(390);
  expect(Math.round(box!.height)).toBeGreaterThanOrEqual(770);
});
