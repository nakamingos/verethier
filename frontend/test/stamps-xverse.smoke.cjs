// Xverse shares Ordinals and Payment addresses for a Stamps rule: the address choice must be visible
// after connecting (step 2), and the chosen Payment address must be the one Bouncer challenges.
const { chromium } = require("playwright-core");
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const root = path.resolve(__dirname, "../dist/frontend/browser"), origin = "https://bouncer.test";
const nonce = "a".repeat(64), expiry = Math.floor(Date.now() / 1000) + 600;
const data = { userId: "111111111111111111", userTag: "Collector", discordId: "222222222222222222",
  discordName: "Stamps community", avatar: "", discordIcon: "", nonce, expiry, address: "" };
// Well-known example addresses, not anyone's wallet.
const ordinals = "bc1pss0zhytly75awhm6x2hhvd5lnzv3vssgrf9axfheq8ldyzn88ges79fler";
const payment = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";
const artifacts = fs.mkdtempSync("/tmp/bouncer-stamps-xverse-smoke-");
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || "/home/snep/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
    headless: true, args: ["--no-sandbox"],
  });
  try {
    for (const width of [1280, 393]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 800 });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      let challenged = null;
      await page.addInitScript(({ ordinals, payment }) => {
        const addresses = [
          { purpose: "ordinals", address: ordinals, publicKey: "", addressType: "p2tr" },
          { purpose: "payment", address: payment, publicKey: "", addressType: "p2sh" },
        ];
        window.XverseProviders = { BitcoinProvider: { request: async (method) => ({ jsonrpc: "2.0", id: "1",
          result: method === "wallet_connect" ? { id: "a", addresses, walletType: "software", network: { bitcoin: { name: "Mainnet" } } }
            : method === "getInfo" ? { version: "1", methods: [] } : { addresses } }) } };
      }, { ordinals, payment });
      await page.routeWebSocket("**", (socket) => socket.close());
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/verification-context")
          return route.fulfill({ json: { walletTypes: ["bitcoin"], bitcoinStamps: true, expiry, data } });
        if (url.pathname === "/api/bitcoin-challenge") {
          challenged = route.request().postDataJSON().address;
          return route.fulfill({ status: 400, json: { message: "Smoke test stops before signing." } });
        }
        if (url.origin === origin) {
          if (url.pathname.startsWith("/verify/")) return route.fulfill({ path: path.join(root, "index.html") });
          const file = path.resolve(root, "." + url.pathname);
          if (file.startsWith(root + "/") && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
        }
        return route.fulfill({ json: {} });
      });
      await page.goto(origin + "/verify/" + nonce);
      await page.locator(".step-1 button").filter({ hasText: /^Connect/ }).first().click();
      await page.waitForFunction(() => { const step = document.querySelector(".step-2.active"); return !!step && getComputedStyle(step).opacity === "1"; });
      const picker = page.locator(".step-2 app-pixel-select[name=stampAddress]");
      await picker.waitFor({ state: "visible" });
      await picker.click();
      await page.getByText("Payment address: " + payment).click();
      await page.getByRole("button", { name: "Sign Message", exact: true }).click();
      await page.waitForFunction(() => document.body.innerText.includes("Smoke test stops before signing."));
      assert.equal(challenged, payment, "the chosen Payment address is the one challenged");
      assert.deepEqual(errors, []);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Horizontal overflow");
      await page.screenshot({ path: path.join(artifacts, `${width}.png`), fullPage: true });
      console.log(JSON.stringify({ width, result: "passed", checked: "Payment address chosen in step 2" }));
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log("Artifacts: " + artifacts);
})().catch((error) => { console.error(error); process.exitCode = 1; });
