import { chromium } from 'playwright';
import dotenv from 'dotenv';
import fs from 'fs';

dotenv.config();
const APP_URL = process.env.APP_URL;
const NOTIFY_WEBHOOK = process.env.NOTIFY_WEBHOOK;
const IS_CI = process.env.CI === 'true';
const SESSION_STATE_B64 = process.env.SESSION_STATE_B64;

const log = (msg) => {
  if (!IS_CI) console.log('[Runner] ' + msg);
  else console.log('[Task] Executing scheduled web operation...');
};

async function sendDiscordNotification(content) {
  if (!NOTIFY_WEBHOOK) return;
  try {
    await fetch(NOTIFY_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content })
    });
  } catch (e) {}
}

(async () => {
  log('Starting automation run...');
  let storageStateObj = undefined;
  if (IS_CI && SESSION_STATE_B64) {
    try {
      storageStateObj = JSON.parse(Buffer.from(SESSION_STATE_B64.trim(), 'base64').toString('utf8'));
    } catch (e) { log('Failed to parse session.'); }
  } else if (!IS_CI && fs.existsSync('session.json')) {
    try {
      storageStateObj = JSON.parse(fs.readFileSync('session.json', 'utf8'));
    } catch (e) {}
  }

  if (storageStateObj && storageStateObj.cookies && APP_URL) {
    try {
      const appDomain = new URL(APP_URL).hostname;
      storageStateObj.cookies = storageStateObj.cookies.filter(c => {
        const domain = c.domain.startsWith('.') ? c.domain.substring(1) : c.domain;
        return appDomain.endsWith(domain) || domain.endsWith(appDomain);
      });
      if (storageStateObj.origins) {
        storageStateObj.origins = storageStateObj.origins.filter(o => o.origin && o.origin.includes(appDomain));
      }
    } catch (e) {}
  }

  const browser = await chromium.launch({
    headless: true,
    channel: IS_CI ? 'chrome' : 'msedge',
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--disable-blink-features=AutomationControlled']
  });

  const context = await browser.newContext(storageStateObj ? { storageState: storageStateObj } : {});
  const page = await context.newPage();

  let targetUrl;
  try {
    targetUrl = new URL('/pulls', APP_URL).toString();
  } catch (e) {
    await browser.close();
    process.exit(1);
  }

  const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded' }).catch(() => null);
  if ((response && response.status() === 401) || page.url().includes('/login')) {
    await sendDiscordNotification('Session web expirée ou à renouveler.');
    await browser.close();
    process.exit(0);
  }

  const pageContent = await page.content().catch(() => '');
  if (pageContent.includes('challenges.cloudflare.com') || pageContent.includes('turnstile') || pageContent.includes('Just a moment')) {
    await sendDiscordNotification('Blocage de sécurité détecté sur le site distant.');
    await browser.close();
    process.exit(0);
  }

  let openedCount = 0;
  let maxLoops = 20;

  while (maxLoops > 0) {
    maxLoops--;
    const pullsRemainingText = await page.evaluate(() => {
      const el = document.querySelector('span.text-\\[var\\(--color-accent\\)\\]');
      return el ? el.innerText.trim() : null;
    }).catch(() => null);

    if (pullsRemainingText === '0') break;

    const openBtn = page.locator('button:has(img[alt="Ouvrir un paquet"]), button:has-text("Ouvrir"), [role="button"]:has-text("Ouvrir")').first();
    if (!(await openBtn.isVisible({ timeout: 4000 }).catch(() => false))) break;

    let apiData = null;
    const responsePromise = page.waitForResponse(
      res => res.url().includes('/api/packs/open') && res.request().method() === 'POST',
      { timeout: 10000 }
    ).catch(() => null);

    await openBtn.click().catch(() => {});
    const apiResponse = await responsePromise;
    if (apiResponse) apiData = await apiResponse.json().catch(() => null);

    await page.waitForTimeout(Math.floor(Math.random() * 1500) + 1000);

    if (apiData && apiData.cards && Array.isArray(apiData.cards)) {
      const ownedMap = new Map();
      if (apiData.owned_copies && Array.isArray(apiData.owned_copies)) {
        apiData.owned_copies.forEach(oc => {
          ownedMap.set(oc.id, oc);
          ownedMap.set(oc.card_id, oc);
        });
      }

      for (const card of apiData.cards) {
        const rarity = (card.rarity || '').toUpperCase();
        const owned = ownedMap.get(card.id) || ownedMap.get(card.user_card_id);
        const isShiny = owned ? !!owned.is_shiny : false;

        if (rarity === 'L' || rarity === 'LEGENDAIRE' || (rarity.includes('L') && isShiny)) {
          const title = card.wikipedia_title || 'Titre';
          const rarityLabel = isShiny ? 'Légendaire Shiny ✨' : 'Légendaire';
          await sendDiscordNotification('Tirage remarquable (' + rarityLabel + ') : **' + title + '** !');
        }
      }
    }

    openedCount++;
    await page.waitForTimeout(2000);
  }

  const updatedState = await context.storageState();
  if (updatedState && updatedState.cookies && APP_URL) {
    try {
      const appDomain = new URL(APP_URL).hostname;
      updatedState.cookies = updatedState.cookies.filter(c => {
        const domain = c.domain.startsWith('.') ? c.domain.substring(1) : c.domain;
        return appDomain.endsWith(domain) || domain.endsWith(appDomain);
      });
      if (updatedState.origins) {
        updatedState.origins = updatedState.origins.filter(o => o.origin && o.origin.includes(appDomain));
      }
    } catch (e) {}
  }

  if (!IS_CI) {
    fs.writeFileSync('session.json', JSON.stringify(updatedState, null, 2));
  }

  await browser.close();
  log('Automation completed successfully.');
})();
