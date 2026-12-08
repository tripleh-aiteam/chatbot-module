import { expect, test } from "@playwright/test";

// The five local review sections run against the REAL API with fictional users signed by the dev IdP.
// Needs development keys (`npm run auth:dev-setup`); the Playwright web server runs it with --if-missing.
const SECTIONS = ["auth", "isolation", "documents", "revocation", "adapter"];

for (const id of SECTIONS) {
  test(`review page: every ${id} check passes against the real API`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.goto(`/review.html#${id}`);
    const section = page.getByTestId(`review-${id}`);
    await section.getByTestId(`run-${id}`).click();
    const total = await section.locator("[data-testid^=check-]").count();
    expect(total).toBeGreaterThan(0);
    await expect.poll(async () => section.locator("[data-state=pass], [data-state=fail]").count(), { timeout: 50_000 }).toBe(total);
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
