// Browser checks against the EXTERNAL consumer apps (installed from the packed tarballs, outside the repository).
// Run through `npm run external:check`, which installs and serves them first.
import { expect, test, type Locator, type Page } from "@playwright/test";

const REACT_APPS = [
  { label: "React 19", url: process.env.EXTERNAL_REACT_URL ?? "http://127.0.0.1:4510/" },
  { label: "React 18", url: process.env.EXTERNAL_REACT18_URL ?? "http://127.0.0.1:4530/" },
];
const HTML = process.env.EXTERNAL_HTML_URL ?? "http://127.0.0.1:4520/";
const lastAnswer = (scope: Locator) => scope.getByTestId("chatbot-turn-assistant").last();

async function ask(scope: Locator, text: string) {
  await scope.getByTestId("chatbot-input").fill(text);
  await scope.getByTestId("chatbot-send").click();
}

function collectErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // failed requests are reported by URL below, so the browser's generic "Failed to load resource" line is skipped
  page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
  page.on("response", (r) => r.status() >= 400 && !r.url().endsWith("/favicon.ico") && errors.push(`${r.status()} ${r.request().method()} ${r.url()}`));
  return errors;
}

for (const { label, url: REACT } of REACT_APPS)
test.describe(`${label} app (installed @triple-h/chatbot/react)`, () => {
  test("panel with a custom theme: authenticated streaming answer with citations", async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto(REACT);
    const panel = page.getByTestId("host-panel");
    await expect(panel.getByTestId("chatbot-panel")).toBeVisible();
    await expect(panel.getByText("Panel (custom theme)")).toBeVisible();
    await expect(panel.getByText("Hello from the external demo.")).toBeVisible(); // project greeting from the installed server
    // the project offers voice but this host did not turn it on: no microphone button (2.9)
    await expect(panel.getByTestId("chatbot-mic")).toHaveCount(0);

    // custom theme applied: primary colour, radius and font
    const send = panel.getByTestId("chatbot-send");
    await expect(send).toHaveCSS("background-color", "rgb(15, 118, 110)");
    await expect(panel.getByTestId("chatbot-panel")).toHaveCSS("font-family", /Georgia/);

    await ask(panel, "How long is the Lumen kettle warranty?");
    await expect(lastAnswer(panel)).toHaveAttribute("data-status", "streaming");
    const partial = await lastAnswer(panel).innerText();
    await expect(lastAnswer(panel)).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
    const full = await lastAnswer(panel).innerText();
    expect(full.length).toBeGreaterThan(partial.length);
    expect(full).toMatch(/three years/i);
    await panel.getByTestId("chatbot-sources").last().locator("summary").click();
    await expect(panel.getByTestId("chatbot-sources").last()).toContainText("Lumen kettle warranty");
    expect(errors).toEqual([]);
  });

  test("Stop pauses, queued messages wait, Resume continues in order", async ({ page }) => {
    await page.goto(REACT);
    const panel = page.getByTestId("host-panel");
    await panel.getByTestId("chatbot-new-chat").click();
    await ask(panel, "Give me a long answer about the kettle");
    await expect(lastAnswer(panel)).toHaveAttribute("data-status", "streaming");
    await ask(panel, "Second question: are repairs free?");
    await ask(panel, "Third question: thanks");
    await expect(panel.getByTestId("chatbot-queued-item")).toHaveCount(2);
    await expect(panel.getByTestId("chatbot-queue-count")).toContainText("2");

    await panel.getByTestId("chatbot-stop").click();
    await expect(panel.getByTestId("chatbot-turn-assistant").first()).toHaveAttribute("data-status", "cancelled");
    await expect(panel.getByTestId("chatbot-paused")).toHaveAttribute("data-reason", "stopped");
    await page.waitForTimeout(800);
    await expect(panel.getByTestId("chatbot-queued-item")).toHaveCount(2); // nothing started while paused

    await panel.getByTestId("chatbot-resume").click();
    await expect(panel.getByTestId("chatbot-turn-assistant")).toHaveCount(3, { timeout: 20_000 });
    await expect(panel.getByTestId("chatbot-turn-assistant").nth(2)).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
    await expect(panel.getByTestId("chatbot-queued-item")).toHaveCount(0);
    const users = await panel.getByTestId("chatbot-turn-user").getByTestId("chatbot-message-text").allInnerTexts();
    expect(users.map((u) => u.split("\n")[0])).toEqual(["Give me a long answer about the kettle", "Second question: are repairs free?", "Third question: thanks"]);

    // the conversation is server-side: a reload shows the same turns
    await page.reload();
    await expect(page.getByTestId("host-panel").getByTestId("chatbot-turn-user")).toHaveCount(3);
  });

  test("export downloads JSON; delete asks first, clears the view, and New chat stays separate", async ({ page }) => {
    await page.goto(REACT);
    const panel = page.getByTestId("host-panel");
    await panel.getByTestId("chatbot-new-chat").click();
    await ask(panel, "How long is the Lumen kettle warranty?");
    await expect(lastAnswer(panel)).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
    await panel.getByTestId("chatbot-conversation-menu").click();
    const download = page.waitForEvent("download");
    await panel.getByTestId("chatbot-export-json").click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^chatbot-conversation-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.json$/);
    await expect(panel.getByTestId("chatbot-exported")).toBeVisible();

    await panel.getByTestId("chatbot-conversation-menu").click();
    await panel.getByTestId("chatbot-delete-conversation").click();
    await expect(panel.getByTestId("chatbot-delete-dialog")).toContainText("cannot be undone");
    await panel.getByTestId("chatbot-delete-confirm").click();
    await expect(panel.getByTestId("chatbot-deleted")).toHaveAttribute("data-kind", "deleted");
    await expect(panel.getByTestId("chatbot-turn-user")).toHaveCount(0);
    await page.reload(); // stays gone: no conversation is restored
    await expect(page.getByTestId("host-panel").getByTestId("chatbot-turn-user")).toHaveCount(0);
  });

  test("actions are buttons; registered navigation and commands run only on click", async ({ page }) => {
    await page.goto(REACT);
    const panel = page.getByTestId("host-panel");
    await ask(panel, "open /orders and run command refresh_dashboard");
    await expect(lastAnswer(panel)).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
    await expect(page.getByTestId("host-route")).toHaveText("/");
    await expect(page.getByTestId("host-refreshes")).toHaveText("0");
    await panel.getByTestId("chatbot-action").filter({ hasText: "Open /orders" }).last().click();
    await expect(page.getByTestId("host-route")).toHaveText("/orders");
    expect(new URL(page.url()).pathname).toBe("/"); // handled by the host, no page navigation
    await panel.getByTestId("chatbot-action").filter({ hasText: "Run refresh_dashboard" }).last().click();
    await expect(page.getByTestId("host-refreshes")).toHaveText("1");
  });

  test("widget opens, answers, and closes", async ({ page }) => {
    await page.goto(REACT);
    const launcher = page.getByTestId("chatbot-launcher");
    await expect(launcher).toBeVisible();
    await launcher.click();
    const widgetPanel = page.getByTestId("chatbot-panel").filter({ hasText: "Widget" });
    await expect(widgetPanel).toBeVisible();
    await ask(widgetPanel, "help");
    await expect(lastAnswer(widgetPanel)).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
    await expect(lastAnswer(widgetPanel)).toContainText("Mock reply");
    await widgetPanel.getByTestId("chatbot-close").click();
    await expect(widgetPanel).toBeHidden();
    await expect(page.getByTestId("chatbot-launcher")).toBeVisible();
  });
});

test.describe("plain HTML page (distributed embed artifact)", () => {
  test("hostile host styles do not break the widget; open, answer, close", async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto(HTML);
    const launcher = page.getByTestId("chatbot-launcher");
    await expect(launcher).toBeVisible(); // host CSS hides every <button> on the page, but not inside the Shadow DOM
    await expect(launcher).toHaveCSS("background-color", "rgb(124, 58, 237)"); // primaryColor option
    await launcher.click();
    const panel = page.getByTestId("chatbot-panel");
    await expect(panel).toBeVisible();
    // this host turned voice on (voice: true) and the project offers it: the microphone button is inside the Shadow DOM (2.9)
    await expect(panel.getByTestId("chatbot-mic")).toBeVisible();

    const input = panel.getByTestId("chatbot-input");
    // host rules ("input { font-size: 40px !important; color: magenta !important }", body font and uppercase)
    // must not reach the widget
    const font = await input.evaluate((el) => getComputedStyle(el).fontSize);
    expect(Number.parseFloat(font)).toBeLessThan(20);
    expect(await input.evaluate((el) => getComputedStyle(el).color)).not.toBe("rgb(255, 0, 255)");
    expect(await panel.evaluate((el) => getComputedStyle(el).textTransform)).toBe("none");
    expect(await panel.evaluate((el) => getComputedStyle(el).letterSpacing)).toMatch(/normal|0px/);
    const box = await panel.boundingBox();
    expect(box && box.width).toBeGreaterThan(250);
    expect(box && box.width).toBeLessThan(600);

    await ask(panel, "How long is the Lumen kettle warranty?");
    await expect(lastAnswer(panel)).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
    await expect(lastAnswer(panel)).toContainText(/three years/i); // bob is a project member: the project-wide document is visible
    await panel.getByTestId("chatbot-close").click();
    await expect(panel).toBeHidden();
    await expect(page.getByTestId("chatbot-launcher")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("registered actions run in the host page only on click; unmount removes the widget", async ({ page }) => {
    await page.goto(HTML);
    await page.getByTestId("chatbot-launcher").click();
    const panel = page.getByTestId("chatbot-panel");
    await ask(panel, "open /orders and run command refresh_dashboard");
    await expect(lastAnswer(panel)).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
    await expect(page.locator("#host-route")).toHaveText("/");
    await panel.getByTestId("chatbot-action").filter({ hasText: "Open /orders" }).last().click();
    await expect(page.locator("#host-route")).toHaveText("/orders");
    await panel.getByTestId("chatbot-action").filter({ hasText: "Run refresh_dashboard" }).last().click();
    await expect(page.locator("#host-help")).toHaveText("1");
    await page.locator("#unmount").click();
    await expect(page.getByTestId("chatbot-launcher")).toHaveCount(0);
  });
});
