import { chromium } from 'playwright';
import dotenv from 'dotenv';
import fs from 'fs';

dotenv.config();

const APP_URL = process.env.APP_URL?.trim();
const NOTIFY_WEBHOOK = process.env.NOTIFY_WEBHOOK?.trim();
const IS_CI = process.env.CI === 'true';
const SESSION_STATE_B64 = process.env.SESSION_STATE_B64?.trim();
const SESSION_GH_TOKEN = process.env.SESSION_GH_TOKEN?.trim();
const GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY?.trim();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

const RARITY_META = {
  L: { order: 1, emoji: '🟨', label: 'L', color: 0xfacc15 },
  UR: { order: 2, emoji: '🟧', label: 'UR', color: 0xf97316 },
  SR: { order: 3, emoji: '🩷', label: 'SR', color: 0xec4899 }
};

function logStep(step, fields = {}) {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`);
  console.log(`[Task] step=${step}${parts.length ? ' ' + parts.join(' ') : ''}`);
}

async function sendWebhook(payload) {
  if (!NOTIFY_WEBHOOK) return;
  try {
    const res = await fetch(NOTIFY_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) logStep('notify_err', { http: res.status });
  } catch {
    logStep('notify_err', { http: 0 });
  }
}

async function sendAlert(content) {
  await sendWebhook({ content });
}

async function sendDropsSummary(hits, openedCount) {
  if (!hits.length) return;

  const sorted = [...hits].sort((a, b) => {
    const diff = RARITY_META[a.rarity].order - RARITY_META[b.rarity].order;
    if (diff !== 0) return diff;
    return Number(b.isShiny) - Number(a.isShiny);
  });

  const bestColor = RARITY_META[sorted[0].rarity].color;
  const lines = sorted.map((h) => {
    const meta = RARITY_META[h.rarity];
    const shinyTag = h.isShiny ? ' ✨ **SHINY**' : '';
    return `${meta.emoji} **[${meta.label}]** ${h.title}${shinyTag}`;
  });

  let description = lines.join('\n');
  if (description.length > 3900) {
    description = description.slice(0, 3880) + '\n…';
  }

  await sendWebhook({
    embeds: [
      {
        title: `Tirages notables (${sorted.length})`,
        description,
        color: bestColor,
        footer: { text: `${openedCount} paquet(s) ouvert(s)` },
        timestamp: new Date().toISOString()
      }
    ]
  });
}

function getRootDomain(urlStr) {
  return new URL(urlStr).hostname.toLowerCase().replace(/^www\./, '');
}

function filterStorageState(state, appUrl) {
  if (!state || typeof state !== 'object') return null;
  const rootDomain = getRootDomain(appUrl);

  const cookies = Array.isArray(state.cookies)
    ? state.cookies.filter((c) => {
        const d = String(c.domain || '').replace(/^\./, '').toLowerCase();
        return d === rootDomain || d.endsWith('.' + rootDomain);
      })
    : [];

  const origins = Array.isArray(state.origins)
    ? state.origins.filter((o) => {
        try {
          const oh = new URL(o.origin).hostname.toLowerCase();
          return oh === rootDomain || oh.endsWith('.' + rootDomain);
        } catch {
          return false;
        }
      })
    : [];

  return { cookies, origins };
}

function safePath(urlStr) {
  try {
    return new URL(urlStr).pathname || '/';
  } catch {
    return '?';
  }
}

async function isCloudflareChallenge(page) {
  try {
    const title = (await page.title()).toLowerCase();
    if (title.includes('just a moment') || title.includes('attention required')) {
      return true;
    }
    return await page.evaluate(() => {
      const html = document.documentElement?.innerHTML?.toLowerCase() || '';
      return (
        html.includes('challenges.cloudflare.com') ||
        html.includes('cf-turnstile') ||
        html.includes('cf-challenge')
      );
    });
  } catch {
    return false;
  }
}

async function readCounterFromDom(page) {
  try {
    return await page.evaluate(() => {
      const text = document.body?.innerText || '';
      const match = text.match(/(\d+)\s*\/\s*(\d+)\s*paquets?\s+disponibles?/i);
      if (match) return parseInt(match[1], 10);
      return null;
    });
  } catch {
    return null;
  }
}

async function getModalInfo(page) {
  try {
    return await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"], dialog[open]');
      if (!dialog) return { open: false, text: '', isVerify: false };
      const style = window.getComputedStyle(dialog);
      if (style.display === 'none' || style.visibility === 'hidden') {
        return { open: false, text: '', isVerify: false };
      }
      const text = (dialog.innerText || '').replace(/\s+/g, ' ').trim();
      const lower = text.toLowerCase();
      const html = (dialog.innerHTML || '').toLowerCase();
      const isVerify =
        html.includes('turnstile') ||
        html.includes('hcaptcha') ||
        html.includes('recaptcha') ||
        html.includes('challenges.cloudflare.com') ||
        lower.includes('humain') ||
        lower.includes('human') ||
        lower.includes('robot') ||
        lower.includes('captcha') ||
        lower.includes('vérif') ||
        lower.includes('verif');
      return { open: true, text: text.slice(0, 160), isVerify };
    });
  } catch {
    return { open: false, text: '', isVerify: false };
  }
}

async function dismissBlockingModal(page) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const info = await getModalInfo(page);
    if (!info.open) return { blocked: false, isVerify: false, text: '' };

    if (info.isVerify) {
      logStep('modal', { attempt, action: 'verify_detected' });
      return { blocked: true, isVerify: true, text: info.text };
    }

    const dialog = page.locator('[role="dialog"], dialog[open]').first();
    const dismissBtn = dialog
      .locator(
        [
          'button:has-text("Compris")',
          'button:has-text("Fermer")',
          'button:has-text("Continuer")',
          'button:has-text("OK")',
          'button:has-text("Accepter")',
          'button:has-text("Passer")',
          'button:has-text("Plus tard")',
          'button:has-text("Récupérer")',
          'button[aria-label*="Fermer" i]',
          'button[aria-label*="Close" i]',
          'button:has-text("×")',
          'button:has-text("✕")'
        ].join(', ')
      )
      .first();

    if (await dismissBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
      await dismissBtn.click({ timeout: 3000 }).catch(() => {});
      logStep('modal', { attempt, action: 'click_btn' });
    } else {
      await page.keyboard.press('Escape').catch(() => {});
      logStep('modal', { attempt, action: 'escape' });
    }

    await sleep(randInt(600, 1000));
  }

  const finalInfo = await getModalInfo(page);
  return {
    blocked: finalInfo.open,
    isVerify: finalInfo.isVerify,
    text: finalInfo.text
  };
}

async function inspectPageBlockers(page) {
  try {
    const modalInfo = await getModalInfo(page);
    const captcha = await page.evaluate(() => {
      const html = (document.documentElement?.innerHTML || '').toLowerCase();
      const text = (document.body?.innerText || '').toLowerCase();
      return (
        html.includes('challenges.cloudflare.com') ||
        html.includes('turnstile') ||
        html.includes('hcaptcha') ||
        html.includes('recaptcha') ||
        text.includes('vérifier que vous êtes humain') ||
        text.includes('vérification humaine') ||
        text.includes('captcha')
      );
    });
    return {
      captcha: captcha || modalInfo.isVerify,
      modal: modalInfo.open,
      modalText: modalInfo.text
    };
  } catch {
    return { captcha: false, modal: false, modalText: '' };
  }
}

function getOpenButton(page) {
  return page
    .locator(
      'button:has(img[alt*="Ouvrir"]), button:has-text("Ouvrir"), [role="button"]:has-text("Ouvrir")'
    )
    .first();
}

async function waitForPageReady(page, timeoutMs = 15000) {
  const start = Date.now();
  const openBtn = getOpenButton(page);

  while (Date.now() - start < timeoutMs) {
    const path = safePath(page.url());
    if (path.includes('/login') || path.includes('/auth')) {
      return { status: 'login', path, counter: null, btnVisible: false };
    }
    if (await isCloudflareChallenge(page)) {
      return { status: 'cf', path, counter: null, btnVisible: false };
    }

    const counter = await readCounterFromDom(page);
    const btnVisible = await openBtn.isVisible().catch(() => false);
    if (btnVisible || counter !== null) {
      return { status: 'ready', path, counter, btnVisible };
    }
    await sleep(500);
  }

  return {
    status: 'timeout',
    path: safePath(page.url()),
    counter: await readCounterFromDom(page),
    btnVisible: await openBtn.isVisible().catch(() => false)
  };
}

function normalizeNotableRarity(rawRarity) {
  const r = String(rawRarity || '').trim().toUpperCase();
  if (r === 'L' || r === 'LEG' || r.startsWith('LEGENDAIR') || r === 'LEGENDARY') return 'L';
  if (r === 'UR') return 'UR';
  if (r === 'SR') return 'SR';
  return null;
}

function extractNotableCards(apiData) {
  if (!apiData || !Array.isArray(apiData.cards)) return [];

  const ownedMap = new Map();
  if (Array.isArray(apiData.owned_copies)) {
    for (const oc of apiData.owned_copies) {
      if (oc?.id !== undefined) ownedMap.set(oc.id, oc);
      if (oc?.card_id !== undefined) ownedMap.set(oc.card_id, oc);
    }
  }

  const hits = [];
  for (const card of apiData.cards) {
    if (!card || typeof card !== 'object') continue;
    const rarity = normalizeNotableRarity(card.rarity);
    if (!rarity) continue;

    let isShiny = false;
    if (typeof card.is_shiny === 'boolean') {
      isShiny = card.is_shiny;
    } else if (typeof card.shiny === 'boolean') {
      isShiny = card.shiny;
    } else if (Array.isArray(card.owned_copies) && card.owned_copies.length > 0) {
      const latest = card.owned_copies[card.owned_copies.length - 1];
      isShiny = Boolean(latest?.is_shiny);
    } else {
      const owned = ownedMap.get(card.id) || ownedMap.get(card.user_card_id);
      isShiny = Boolean(owned?.is_shiny);
    }

    const titleKey = Object.keys(card).find(
      (k) => k.endsWith('_title') || k === 'title' || k === 'name'
    );
    const title = titleKey && card[titleKey] ? String(card[titleKey]) : 'Inconnu';

    hits.push({ rarity, title, isShiny });
  }
  return hits;
}

async function dismissRevealOrReload(page, targetUrl) {
  const revealBtn = page
    .locator('button:has-text("Tout révéler"), [role="button"]:has-text("Tout révéler")')
    .first();
  if (await revealBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await revealBtn.click().catch(() => {});
    await sleep(randInt(1200, 2200));
  }

  const closeBtn = page
    .locator(
      'button:has-text("Fermer"), button:has-text("Continuer"), button:has-text("Retour"), [role="button"]:has-text("Fermer")'
    )
    .first();
  if (await closeBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await closeBtn.click().catch(() => {});
    await sleep(randInt(1000, 1800));
  }

  const openBtn = getOpenButton(page);
  if (!(await openBtn.isVisible({ timeout: 3000 }).catch(() => false))) {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await waitForPageReady(page, 10000);
  }
}

async function updateGitHubSecret(b64Value) {
  if (!IS_CI || !SESSION_GH_TOKEN || !GITHUB_REPOSITORY) {
    logStep('session_sync', { status: 'skipped' });
    return;
  }

  let sodium;
  try {
    const mod = await import('libsodium-wrappers');
    sodium = mod.default || mod;
    await sodium.ready;
  } catch {
    logStep('session_sync', { status: 'missing_pkg' });
    return;
  }

  const headers = {
    Authorization: `Bearer ${SESSION_GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json'
  };

  try {
    const keyRes = await fetch(
      `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/secrets/public-key`,
      { headers }
    );
    if (!keyRes.ok) {
      logStep('session_sync', { status: `key_err_${keyRes.status}` });
      return;
    }

    const { key, key_id } = await keyRes.json();
    const binKey = sodium.from_base64(key, sodium.base64_variants.ORIGINAL);
    const binSec = sodium.from_string(b64Value);
    const encBytes = sodium.crypto_box_seal(binSec, binKey);
    const encrypted_value = sodium.to_base64(encBytes, sodium.base64_variants.ORIGINAL);

    const putRes = await fetch(
      `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/secrets/SESSION_STATE_B64`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({ encrypted_value, key_id })
      }
    );
    logStep('session_sync', { status: putRes.ok ? 'ok' : `put_err_${putRes.status}` });
  } catch {
    logStep('session_sync', { status: 'exception' });
  }
}

(async () => {
  if (!APP_URL) {
    logStep('error', { reason: 'missing_app_url' });
    process.exit(1);
  }

  let rawState = null;
  if (IS_CI) {
    if (!SESSION_STATE_B64) {
      logStep('error', { reason: 'missing_session_secret' });
      process.exit(1);
    }
    try {
      rawState = JSON.parse(Buffer.from(SESSION_STATE_B64, 'base64').toString('utf8'));
    } catch {
      logStep('error', { reason: 'invalid_session_b64' });
      process.exit(1);
    }
  } else if (fs.existsSync('session.json')) {
    try {
      rawState = JSON.parse(fs.readFileSync('session.json', 'utf8'));
    } catch {
      logStep('error', { reason: 'invalid_local_session' });
      process.exit(1);
    }
  }

  const initialState = filterStorageState(rawState, APP_URL);
  const initialStateSerialized = JSON.stringify(initialState || {});

  logStep('init', {
    ci: IS_CI,
    cookies: initialState?.cookies?.length || 0,
    origins: initialState?.origins?.length || 0
  });

  const browser = await chromium.launch({
    headless: true,
    channel: IS_CI ? 'chrome' : 'msedge',
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--disable-blink-features=AutomationControlled']
  });

  let stopReason = 'completed';
  let openedCount = 0;
  const sessionHits = [];

  try {
    const context = await browser.newContext({
      ...(initialState ? { storageState: initialState } : {}),
      locale: 'fr-FR',
      timezoneId: 'Europe/Paris',
      viewport: { width: 1366, height: 768 }
    });

    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const page = await context.newPage();
    const targetUrl = new URL('/pulls', APP_URL).toString();

    const navResponse = await page
      .goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
      .catch(() => null);

    const navStatus = navResponse ? navResponse.status() : 0;
    const ready = await waitForPageReady(page, 15000);

    logStep('ready', {
      http: navStatus,
      state: ready.status,
      path: ready.path,
      counter: ready.counter === null ? 'null' : ready.counter,
      btn: ready.btnVisible
    });

    if (navStatus === 401 || ready.status === 'login') {
      stopReason = 'auth_required';
      await sendAlert('Session expirée : renouvellement nécessaire.');
    } else if (navStatus === 403 || ready.status === 'cf') {
      stopReason = 'cf_blocked';
      await sendAlert('Blocage de sécurité détecté lors de la tâche planifiée.');
    } else if (ready.counter === 0) {
      stopReason = 'none_available';
    } else if (!ready.btnVisible) {
      stopReason = 'button_not_found';
    } else {
      await sleep(randInt(1500, 3500));

      const maxLoops = 25;
      let remaining = ready.counter;

      for (let i = 1; i <= maxLoops; i++) {
        if (remaining !== null && remaining <= 0) {
          stopReason = 'none_remaining';
          break;
        }

        const modalCheck = await dismissBlockingModal(page);
        if (modalCheck.blocked) {
          stopReason = modalCheck.isVerify ? 'modal_verify' : 'modal_blocked';
          const preview = modalCheck.text ? ` — "${modalCheck.text}"` : '';
          await sendAlert(
            modalCheck.isVerify
              ? `Vérification humaine demandée (${openedCount} paquet(s) ouvert(s))${preview}`
              : `Pop-up bloquante impossible à fermer (${openedCount} paquet(s) ouvert(s))${preview}`
          );
          break;
        }

        const openBtn = getOpenButton(page);
        const visible = await openBtn.isVisible({ timeout: 5000 }).catch(() => false);
        if (!visible) {
          stopReason = 'button_disappeared';
          break;
        }

        const postLog = [];
        const onRes = (res) => {
          if (res.request().method() === 'POST' && postLog.length < 5) {
            postLog.push(`${res.status()}:${safePath(res.url())}`);
          }
        };
        page.on('response', onRes);

        const apiPromise = page
          .waitForResponse(
            (res) =>
              res.url().includes('/api/packs/open') && res.request().method() === 'POST',
            { timeout: 15000 }
          )
          .catch(() => null);

        const btnDisabled = await openBtn.isDisabled().catch(() => false);
        let clickStatus = 'ok';
        try {
          await openBtn.click({ timeout: 5000 });
        } catch (err) {
          const msg = String(err?.message || err?.name || 'err').toLowerCase();
          if (msg.includes('intercepts pointer events')) clickStatus = 'intercepted';
          else if (msg.includes('timeout')) clickStatus = 'timeout';
          else clickStatus = 'error';
        }

        const apiRes = clickStatus === 'ok' ? await apiPromise : null;
        page.off('response', onRes);

        if (!apiRes) {
          const blockers = await inspectPageBlockers(page);
          const counterAfter = await readCounterFromDom(page);

          logStep('open', {
            idx: i,
            api: 'timeout',
            click: clickStatus,
            disabled: btnDisabled,
            modal: blockers.modal,
            captcha: blockers.captcha,
            counterAfter: counterAfter === null ? 'null' : counterAfter,
            posts: postLog.length ? postLog.join(',') : 'none'
          });

          stopReason = blockers.captcha ? 'captcha_detected' : 'api_timeout';
          const preview = blockers.modalText ? ` — "${blockers.modalText}"` : '';
          if (blockers.captcha) {
            await sendAlert(
              `Vérification humaine / captcha détecté sur la page (${openedCount} paquet(s) ouvert(s))${preview}`
            );
          } else {
            await sendAlert(
              `Ouverture bloquée sans réponse API (click=${clickStatus}, modal=${blockers.modal})${preview}`
            );
          }
          break;
        }

        const apiStatus = apiRes.status();
        const resHeaders = apiRes.headers();
        const contentType = (resHeaders['content-type'] || '').split(';')[0].trim();
        const apiText = await apiRes.text().catch(() => '');
        let apiData = null;
        try {
          apiData = JSON.parse(apiText);
        } catch {}

        if (!apiRes.ok() || !apiData) {
          const rawErr = apiData?.code || apiData?.error || apiData?.message || '';
          const cleanErr = rawErr
            ? String(rawErr).replace(/https?:\/\/\S+/gi, '[url]').replace(/\s+/g, '_').slice(0, 80)
            : `non_json_${apiText.length}`;

          logStep('open', {
            idx: i,
            api: apiStatus,
            ct: contentType || '?',
            srv: resHeaders['server'] || '?',
            cf: resHeaders['cf-mitigated'] || 'none',
            err: cleanErr
          });

          if (apiStatus === 401) {
            stopReason = 'api_auth_error';
            await sendAlert('Session expirée pendant le traitement : renouvellement nécessaire.');
          } else if (apiStatus === 403 && cleanErr.toLowerCase().includes('human_verification')) {
            stopReason = 'human_verification';
            await sendAlert(
              `Pause anti-bot demandée (${openedCount} paquet(s) ouvert(s)). Nouvelle tentative au prochain créneau.`
            );
          } else if (apiStatus === 403) {
            stopReason = 'api_forbidden';
            await sendAlert(`Refus serveur (403) : ${cleanErr}`);
          } else {
            stopReason = `api_http_${apiStatus}`;
            await sendAlert(`Erreur serveur (${apiStatus}) : ${cleanErr}`);
          }
          break;
        }

        openedCount++;
        if (typeof apiData.packs_remaining === 'number') {
          remaining = apiData.packs_remaining;
        } else if (remaining !== null) {
          remaining = Math.max(0, remaining - 1);
        }

        const hits = extractNotableCards(apiData);
        sessionHits.push(...hits);

        logStep('open', {
          idx: i,
          api: apiStatus,
          cards: Array.isArray(apiData.cards) ? apiData.cards.length : 0,
          remaining: remaining === null ? '?' : remaining,
          notable: hits.length
        });

        if (remaining !== null && remaining <= 0) {
          stopReason = 'all_opened';
          break;
        }

        await sleep(randInt(1800, 3200));
        await dismissRevealOrReload(page, targetUrl);

        const cooldownMs = randInt(10000, 20000);
        logStep('wait', { ms: cooldownMs });
        await sleep(cooldownMs);
      }
    }

    await sendDropsSummary(sessionHits, openedCount);

    const updatedRaw = await context.storageState();
    const updatedState = filterStorageState(updatedRaw, APP_URL);
    if (updatedState && updatedState.cookies.length > 0) {
      const updatedSerialized = JSON.stringify(updatedState);
      const changed = updatedSerialized !== initialStateSerialized;

      if (!IS_CI) {
        fs.writeFileSync('session.json', JSON.stringify(updatedState, null, 2));
        logStep('session_local', { saved: true, changed });
      } else if (changed) {
        const newB64 = Buffer.from(JSON.stringify(updatedState), 'utf8').toString('base64');
        await updateGitHubSecret(newB64);
      } else {
        logStep('session_sync', { status: 'unchanged' });
      }
    }
  } finally {
    await browser.close();
  }

  logStep('done', { opened: openedCount, notable: sessionHits.length, reason: stopReason });
})().catch((err) => {
  logStep('fatal', { name: err?.name || 'Error' });
  process.exit(1);
});
