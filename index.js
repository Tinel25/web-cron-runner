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

// Mode anti-rafale : 3 paquets max par run (à coupler avec un cron toutes les 30 min)
const MAX_PACKS_PER_RUN = 3;
const PACK_COOLDOWN_MIN_MS = 25000;
const PACK_COOLDOWN_MAX_MS = 45000;
const NOTIFY_COMMON_SUMMARY = true; // Passe à false une fois vérifié si tu ne veux que les SR/UR/L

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

function formatRarityCounts(counts) {
  const entries = Object.entries(counts);
  if (!entries.length) return 'aucune carte lue';
  return entries.map(([r, n]) => `${n} ${r}`).join(', ');
}

async function sendDropsSummary(hits, openedCount, remaining, rarityCounts, unexpectedKeys) {
  if (openedCount <= 0) return;

  const remText = remaining === null || remaining === undefined ? '?' : remaining;

  if (hits.length > 0) {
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
          footer: { text: `${openedCount} paquet(s) ouvert(s) • reste ${remText}` },
          timestamp: new Date().toISOString()
        }
      ]
    });
    return;
  }

  if (unexpectedKeys) {
    await sendAlert(
      `⚠️ ${openedCount} paquet(s) ouvert(s), mais format API inattendu (clés : ${unexpectedKeys}).`
    );
    return;
  }

  if (NOTIFY_COMMON_SUMMARY) {
    await sendAlert(
      `📦 ${openedCount} paquet(s) ouvert(s) — aucune SR/UR/L (${formatRarityCounts(rarityCounts)} • reste ${remText}).`
    );
  }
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
        return { open: true, text: 'Vérification rapide (Turnstile)', isVerify: true };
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
    if (box && box.width >= 100 && box.height >= 40) return box;
  }
  return null;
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
      if (data) autoOpenData = data;
    }
  };
  page.on('response', onAutoOpen);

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
      const targetX = freshBox.x + randInt(24, 34);
      const targetY = freshBox.y + freshBox.height / 2 + randInt(-4, 4);

      await page.mouse.move(randInt(250, 900), randInt(150, 550), { steps: randInt(5, 10) });
      await sleep(randInt(150, 350));
      await page.mouse.move(targetX, targetY, { steps: randInt(18, 32) });
      await sleep(randInt(120, 280));
      await page.mouse.down();
      await sleep(randInt(65, 145));
      await page.mouse.up();

      logStep('turnstile', { attempt, status: 'clicked' });

      const pollStart = Date.now();
      while (Date.now() - pollStart < 12000) {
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

    logStep('turnstile', { status: 'failed' });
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
  return { blocked: finalInfo.open, isVerify: finalInfo.isVerify, text: finalInfo.text };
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
      return { status: 'cf', path: pathName, counter
