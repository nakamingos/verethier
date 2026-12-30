// Tezos on the verify page: the Tezos option shows for a Tezos channel, and Connect loads Beacon
// in the browser (it needs a Buffer global and a crypto stand-in) and opens its window without errors.
// Offline: Beacon's relay servers are blocked, so its window opens and reports no server.
const { chromium } = require("playwright-core");
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const root = path.resolve(__dirname, "../dist/frontend/browser"), origin = "https://bouncer.test";
const nonce = "a".repeat(64), expiry = Math.floor(Date.now() / 1000) + 600;
const data = { userId: "111111111111111111", userTag: "Collector", discordId: "222222222222222222",
  discordName: "Tezos community", avatar: "", discordIcon: "", nonce, expiry, address: "" };
const artifacts = fs.mkdtempSync("/tmp/bouncer-tezos-wallet-smoke-");
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || "/home/snep/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
    headless: true, args: ["--no-sandbox"],
  });
  try {
    for (const width of [1280, 393]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 800 });
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error" && /ReferenceError|TypeError|is not defined/.test(message.text())) errors.push(message.text().slice(0, 200)); });
      await page.routeWebSocket("**", (socket) => socket.close());
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/verification-context")
          return route.fulfill({ json: { walletTypes: ["tezos"], expiry, data } });
        if (url.origin !== origin) return route.abort();
        if (url.pathname.startsWith("/verify/")) return route.fulfill({ path: path.join(root, "index.html") });
        const file = path.resolve(root, "." + url.pathname);
        if (file.startsWith(root + "/") && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
        return route.fulfill({ json: {} });
      });
      await page.goto(origin + "/verify/" + nonce);
      await page.getByText("Connect a Tezos wallet such as Temple or Kukai").waitFor();
      await page.locator(".step-1 button").filter({ hasText: /^Connect/ }).first().click();
      await page.locator("beacon-alert").waitFor({ state: "attached" });
      await page.waitForTimeout(1500);
      assert.deepEqual(errors, []);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Horizontal overflow");
      await page.screenshot({ path: path.join(artifacts, `${width}.png`) });
      console.log(JSON.stringify({ width, result: "passed", checked: "Tezos option shown; Beacon loaded and opened" }));
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log("Artifacts: " + artifacts);
})().catch((error) => { console.error(error); process.exitCode = 1; });
