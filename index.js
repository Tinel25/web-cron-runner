import { chromium } from 'patchright';
import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';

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

async function sendDebugScreenshot(page, clickPos, content) {
  if (!NOTIFY_WEBHOOK) return;
  try {
    if (clickPos && typeof clickPos.x === 'number' && typeof clickPos.y === 'number') {
      await page
        .evaluate(({ x, y }) => {
          const dot = document.createElement('div');
          dot.id = '__wm_click_marker';
          dot.style.cssText = `
            position: fixed;
            left: ${x - 8}px;
            top: ${y - 8}px;
            width: 16px;
            height: 16px;
            border-radius: 50%;
            border: 3px solid #ef4444;
            background: rgba(239, 68, 68, 0.35);
            z-index: 2147483647;
            pointer-events: none;
            box-sizing: border-box;
          `;
          document.body.appendChild(dot);
        }, clickPos)
        .catch(() => {});
    }

    const png = await page.screenshot({ type: 'png' }).catch(() => null);

    await page
      .evaluate(() => {
        document.getElementById('__wm_click_marker')?.remove();
      })
      .catch(() => {});

    if (!png) return;

    const form = new FormData();
    form.append('payload_json', JSON.stringify({ content }));
    form.append('files[0]', new Blob([png], { type: 'image/png' }), 'turnstile-debug.png');

    const res = await fetch(NOTIFY_WEBHOOK, { method: 'POST', body: form });
    if (!res.ok) logStep('notify_img_err', { http: res.status });
  } catch {
    logStep('notify_img_err', { http: 0 });
  }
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
    return title.includes('just a moment') || title.includes('attention required');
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
    const hasTurnstileFrame = page
      .frames()
      .some((f) => f.url().includes('challenges.cloudflare.com'));

    const domInfo = await page.evaluate(() => {
      const text = (document.body?.innerText || '').toLowerCase();
      const hasVerifyText =
        text.includes('vérification rapide') ||
        text.includes('on vérifie que tu es bien humain') ||
        text.includes('vérifiez que vous êtes humain');

      const dialog = document.querySelector('[role="dialog"], dialog[open]');
      if (dialog) {
        const style = window.getComputedStyle(dialog);
        if (style.display !== 'none' && style.visibility !== 'hidden') {
          const dText = (dialog.innerText || '').replace(/\s+/g, ' ').trim();
          const lower = dText.toLowerCase();
          const html = (dialog.innerHTML || '').toLowerCase();
          const isVerify =
            hasVerifyText ||
            html.includes('turnstile') ||
            html.includes('challenges.cloudflare.com') ||
            lower.includes('humain') ||
            lower.includes('human') ||
            lower.includes('captcha') ||
            lower.includes('vérif');
          return { open: true, text: dText.slice(0, 160), isVerify };
        }
      }

      const turnstileInput = document.querySelector('input[name="cf-turnstile-response"]');
      if (hasVerifyText || turnstileInput) {
        return {
          open: true,
          text: 'Vérification rapide (Turnstile)',
          isVerify: true
        };
      }

      return { open: false, text: '', isVerify: false };
    });

    if (hasTurnstileFrame) {
      return {
        open: true,
        text: domInfo.text || 'Vérification rapide (Turnstile)',
        isVerify: true
      };
    }
    return domInfo;
  } catch {
    return { open: false, text: '', isVerify: false };
  }
}

async function getTurnstileWidgetBox(page) {
  const iframeLoc = page
    .locator(
      'iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], iframe[title*="Cloudflare" i]'
    )
    .first();
  if (await iframeLoc.isVisible({ timeout: 1000 }).catch(() => false)) {
    const box = await iframeLoc.boundingBox().catch(() => null);
    if (box && box.width >= 100 && box.height >= 40) return { ...box, src: 'iframe' };
  }

  return await page
    .evaluate(() => {
      const input = document.querySelector('input[name="cf-turnstile-response"]');
      if (input) {
        let fallback = null;
        let el = input.parentElement;
        for (let depth = 0; depth < 5 && el; depth++) {
          const r = el.getBoundingClientRect();
          if (r.width >= 260 && r.width <= 340 && r.height >= 55 && r.height <= 85) {
            return { x: r.x, y: r.y, width: r.width, height: r.height, src: 'input_tight' };
          }
          if (!fallback && r.width >= 200 && r.width <= 420 && r.height >= 45 && r.height <= 110) {
            fallback = { x: r.x, y: r.y, width: r.width, height: r.height, src: 'input_loose' };
          }
          el = el.parentElement;
        }
        if (fallback) return fallback;
      }

      const candidates = Array.from(document.querySelectorAll('div, iframe'));
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (r.width < 240 || r.width > 380 || r.height < 50 || r.height > 95) continue;
        if (r.top < 80 || r.bottom > window.innerHeight - 40) continue;
        const attrs = `${el.id || ''} ${el.className || ''}`.toLowerCase();
        if (attrs.includes('turnstile') || el.querySelector('input[name="cf-turnstile-response"]')) {
          return { x: r.x, y: r.y, width: r.width, height: r.height, src: 'attr' };
        }
      }

      const verifyHeading = Array.from(document.querySelectorAll('h1, h2, h3, p, div')).find(
        (el) => (el.textContent || '').trim().toLowerCase() === 'vérification rapide'
      );
      if (verifyHeading) {
        let container = verifyHeading.parentElement;
        for (let depth = 0; depth < 3 && container; depth++) {
          const rC = container.getBoundingClientRect();
          if (rC.height > 140) break;
          container = container.parentElement;
        }
        if (container) {
          const innerDivs = Array.from(container.querySelectorAll('div'));
          for (const d of innerDivs) {
            const r = d.getBoundingClientRect();
            if (r.width >= 240 && r.width <= 360 && r.height >= 55 && r.height <= 85) {
              return { x: r.x, y: r.y, width: r.width, height: r.height, src: 'heading' };
            }
          }
        }
      }

      return null;
    })
    .catch(() => null);
}

async function solveTurnstileModal(page) {
  let autoOpenData = null;
  const onAutoOpen = async (res) => {
    if (
      res.url().includes('/api/packs/open') &&
      res.request().method() === 'POST' &&
      res.ok()
    ) {
      const data = await res.json().catch(() => null);
      if (data && Array.isArray(data.cards)) autoOpenData = data;
    }
  };
  page.on('response', onAutoOpen);

  let lastClick = null;
  let lastBox = null;

  try {
    let box = null;
    const waitStart = Date.now();
    while (Date.now() - waitStart < 10000) {
      const info = await getModalInfo(page);
      if (!info.open) {
        logStep('turnstile', { status: 'already_closed' });
        return { solved: true, autoOpenData };
      }
      box = await getTurnstileWidgetBox(page);
      if (box) break;
      await sleep(500);
    }

    if (!box) {
      logStep('turnstile', { status: 'box_not_found' });
      await sendDebugScreenshot(page, null, 'Debug Turnstile : boîte introuvable sur la page.');
      return { solved: false, autoOpenData };
    }

    await sleep(randInt(1800, 3200));

    for (let attempt = 1; attempt <= 2; attempt++) {
      const preCheck = await getModalInfo(page);
      if (!preCheck.open || autoOpenData) {
        logStep('turnstile', { attempt, status: 'auto_passed' });
        return { solved: true, autoOpenData };
      }

      const freshBox = (await getTurnstileWidgetBox(page)) || box;
      lastBox = freshBox;

      const startX = randInt(250, 900);
      const startY = randInt(150, 550);
      const targetX = freshBox.x + randInt(24, 34);
      const targetY = freshBox.y + freshBox.height / 2 + randInt(-4, 4);
      lastClick = { x: targetX, y: targetY };

      await page.mouse.move(startX, startY, { steps: randInt(5, 10) });
      await sleep(randInt(150, 350));
      await page.mouse.move(targetX, targetY, { steps: randInt(18, 32) });
      await sleep(randInt(120, 280));
      await page.mouse.down();
      await sleep(randInt(65, 145));
      await page.mouse.up();

      logStep('turnstile', {
        attempt,
        status: 'clicked',
        src: freshBox.src || '?',
        bx: Math.round(freshBox.x),
        by: Math.round(freshBox.y),
        bw: Math.round(freshBox.width),
        bh: Math.round(freshBox.height),
        x: Math.round(targetX),
        y: Math.round(targetY)
      });

      const pollStart = Date.now();
      while (Date.now() - pollStart < 14000) {
        await sleep(800);
        if (autoOpenData) {
          logStep('turnstile', { attempt, status: 'solved_auto_open' });
          return { solved: true, autoOpenData };
        }
        const check = await getModalInfo(page);
        if (!check.open) {
          logStep('turnstile', { attempt, status: 'solved' });
          return { solved: true, autoOpenData };
        }
      }
    }

    const tokenLen = await page
      .evaluate(
        () => (document.querySelector('input[name="cf-turnstile-response"]')?.value || '').length
      )
      .catch(() => -1);

    logStep('turnstile', { status: 'failed', tokenLen });
    const boxDesc = lastBox
      ? `${Math.round(lastBox.width)}x${Math.round(lastBox.height)} (${lastBox.src})`
      : 'inconnue';
    const clickDesc = lastClick
      ? `x=${Math.round(lastClick.x)}, y=${Math.round(lastClick.y)}`
      : 'aucun';
    await sendDebugScreenshot(
      page,
      lastClick,
      `Debug Turnstile — clic ${clickDesc}, boîte ${boxDesc}, tokenLen=${tokenLen}`
    );

    return { solved: false, autoOpenData };
  } finally {
    page.off('response', onAutoOpen);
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
    return {
      captcha: modalInfo.isVerify,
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
    const pathName = safePath(page.url());
    if (pathName.includes('/login') || pathName.includes('/auth')) {
      return { status: 'login', path: pathName, counter: null, btnVisible: false };
    }
    if (await isCloudflareChallenge(page)) {
      return { status: 'cf', path: pathName, counter: null, btnVisible: false };
    }

    const counter = await readCounterFromDom(page);
    const btnVisible = await openBtn.isVisible().catch(() => false);
    if (btnVisible || counter !== null) {
      return { status: 'ready', path: pathName, counter, btnVisible };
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

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-runner-'));
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: IS_CI ? 'chrome' : 'msedge',
    headless: false,
    viewport: null,
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
    args: ['--window-size=1366,768']
  });

  let stopReason = 'completed';
  let openedCount = 0;
  const sessionHits = [];

  try {
    if (initialState?.cookies?.length) {
      await context.addCookies(initialState.cookies);
    }

    const page = context.pages()[0] || (await context.newPage());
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
      const maxTurnstileTries = 3;
      let turnstileTries = 0;
      let remaining = ready.counter;

      for (let i = 1; i <= maxLoops; i++) {
        if (remaining !== null && remaining <= 0) {
          stopReason = 'none_remaining';
          break;
        }

        const modalCheck = await dismissBlockingModal(page);
        if (modalCheck.blocked) {
          if (modalCheck.isVerify && turnstileTries < maxTurnstileTries) {
            turnstileTries++;
            const res = await solveTurnstileModal(page);
            if (res.solved) {
              if (res.autoOpenData) {
                openedCount++;
                if (typeof res.autoOpenData.packs_remaining === 'number') {
                  remaining = res.autoOpenData.packs_remaining;
                } else if (remaining !== null) {
                  remaining = Math.max(0, remaining - 1);
                }
                const hits = extractNotableCards(res.autoOpenData);
                sessionHits.push(...hits);
                logStep('open', {
                  idx: i,
                  api: 200,
                  via: 'turnstile_auto',
                  cards: res.autoOpenData.cards.length,
                  remaining: remaining === null ? '?' : remaining,
                  notable: hits.length
                });
                await sleep(randInt(1800, 3200));
                await dismissRevealOrReload(page, targetUrl);
              }
              await sleep(randInt(1500, 2800));
              continue;
            }
          }

          stopReason = modalCheck.isVerify ? 'modal_verify' : 'modal_blocked';
          const preview = modalCheck.text ? ` — "${modalCheck.text}"` : '';
          await sendAlert(
            modalCheck.isVerify
              ? `Vérification Cloudflare impossible à passer auto (${openedCount} paquet(s) ouvert(s))${preview}`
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
          if (blockers.captcha && turnstileTries < maxTurnstileTries) {
            turnstileTries++;
            const res = await solveTurnstileModal(page);
            if (res.solved) {
              if (res.autoOpenData) {
                openedCount++;
                if (typeof res.autoOpenData.packs_remaining === 'number') {
                  remaining = res.autoOpenData.packs_remaining;
                } else if (remaining !== null) {
                  remaining = Math.max(0, remaining - 1);
                }
                const hits = extractNotableCards(res.autoOpenData);
                sessionHits.push(...hits);
                logStep('open', {
                  idx: i,
                  api: 200,
                  via: 'turnstile_auto',
                  cards: res.autoOpenData.cards.length,
                  remaining: remaining === null ? '?' : remaining,
                  notable: hits.length
                });
                await sleep(randInt(1800, 3200));
                await dismissRevealOrReload(page, targetUrl);
              }
              await sleep(randInt(1500, 2800));
              continue;
            }
          }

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
          await sendAlert(
            blockers.captcha
              ? `Vérification Cloudflare impossible à passer auto (${openedCount} paquet(s) ouvert(s))${preview}`
              : `Ouverture bloquée sans réponse API (click=${clickStatus}, modal=${blockers.modal})${preview}`
          );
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

          if (
            apiStatus === 403 &&
            cleanErr.toLowerCase().includes('human_verification') &&
            turnstileTries < maxTurnstileTries
          ) {
            turnstileTries++;
            const res = await solveTurnstileModal(page);
            if (res.solved) {
              if (res.autoOpenData) {
                openedCount++;
                if (typeof res.autoOpenData.packs_remaining === 'number') {
                  remaining = res.autoOpenData.packs_remaining;
                } else if (remaining !== null) {
                  remaining = Math.max(0, remaining - 1);
                }
                const hits = extractNotableCards(res.autoOpenData);
                sessionHits.push(...hits);
                logStep('open', {
                  idx: i,
                  api: 200,
                  via: 'turnstile_auto',
                  cards: res.autoOpenData.cards.length,
                  remaining: remaining === null ? '?' : remaining,
                  notable: hits.length
                });
                await sleep(randInt(1800, 3200));
                await dismissRevealOrReload(page, targetUrl);
              }
              await sleep(randInt(1500, 2800));
              continue;
            }
          }

          if (apiStatus === 401) {
            stopReason = 'api_auth_error';
            await sendAlert('Session expirée pendant le traitement : renouvellement nécessaire.');
          } else if (apiStatus === 403 && cleanErr.toLowerCase().includes('human_verification')) {
            stopReason = 'human_verification';
            await sendAlert(
              `Vérification Cloudflare impossible à passer auto (${openedCount} paquet(s) ouvert(s)).`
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
    await context.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }

  logStep('done', { opened: openedCount, notable: sessionHits.length, reason: stopReason });
})().catch((err) => {
  logStep('fatal', { name: err?.name || 'Error' });
  process.exit(1);
});
