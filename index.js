import { Camoucat } from 'camoucat';
import { execFile } from 'child_process';
import dotenv from 'dotenv';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

dotenv.config();

const execFileAsync = promisify(execFile);

const APP_URL = process.env.APP_URL?.trim();
const NOTIFY_WEBHOOK = process.env.NOTIFY_WEBHOOK?.trim();
const IS_CI = process.env.CI === 'true';
const SESSION_STATE_B64 = process.env.SESSION_STATE_B64?.trim();
const SESSION_GH_TOKEN = process.env.SESSION_GH_TOKEN?.trim();
const GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY?.trim();
const SESSION_SECRET_NAME = process.env.SESSION_SECRET_NAME?.trim() || 'SESSION_STATE_B64';
const ACCOUNT_LABEL = process.env.ACCOUNT_LABEL?.trim() || '';
const SUPPRESS_TURNSTILE_ALERT = process.env.SUPPRESS_TURNSTILE_ALERT === 'true';

const MAX_PACKS_PER_RUN = Number(process.env.MAX_PACKS_PER_RUN) || 10;
const PACK_COOLDOWN_MIN_MS = 12000;
const PACK_COOLDOWN_MAX_MS = 22000;
const NOTIFY_COMMON_SUMMARY = true;
const NOTIFY_DAILY_LIMIT = true;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const clamp = (val, min, max) => Math.max(min, Math.min(max, Math.round(val)));

const RARITY_META = {
  L: { order: 1, emoji: '🟨', label: 'L', color: 0xfacc15 },
  UR: { order: 2, emoji: '🟧', label: 'UR', color: 0xf97316 },
  SR: { order: 3, emoji: '🩷', label: 'SR', color: 0xec4899 }
};

function withPrefix(text) {
  return ACCOUNT_LABEL ? `[${ACCOUNT_LABEL}] ${text}` : text;
}

function logStep(step, fields = {}) {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`);
  console.log(`[Task] step=${step}${parts.length ? ' ' + parts.join(' ') : ''}`);
}

function setGitHubOutput(key, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  try {
    fs.appendFileSync(outputPath, `${key}=${value}\n`);
  } catch {}
}

let xdotoolChecked = false;
let xdotoolAvailable = false;

async function hasXdotool() {
  if (xdotoolChecked) return xdotoolAvailable;
  xdotoolChecked = true;
  if (process.platform !== 'linux' || !process.env.DISPLAY) {
    xdotoolAvailable = false;
    return false;
  }
  try {
    await execFileAsync('xdotool', ['--version'], { timeout: 2000 });
    xdotoolAvailable = true;
  } catch {
    xdotoolAvailable = false;
  }
  return xdotoolAvailable;
}

async function xdo(...args) {
  await execFileAsync('xdotool', args.map(String), { timeout: 3000 });
}

async function calibrateX11Offset(page) {
  if (!(await hasXdotool())) return null;

  try {
    const installed = await page
      .evaluate(() => {
        window.__wmProbePos = null;
        window.__wmProbeHandler = (e) => {
          window.__wmProbePos = { x: e.clientX, y: e.clientY };
        };
        window.addEventListener('mousemove', window.__wmProbeHandler, { capture: true });
        return true;
      })
      .catch(() => false);

    if (!installed) return null;

    const p1x = 340;
    const p1y = 430;
    const p2x = 348;
    const p2y = 438;

    await xdo('mousemove', '--sync', p1x, p1y);
    await sleep(60);
    await xdo('mousemove', '--sync', p2x, p2y);
    await sleep(120);

    const pos = await page
      .evaluate(() => {
        if (window.__wmProbeHandler) {
          window.removeEventListener('mousemove', window.__wmProbeHandler, { capture: true });
          delete window.__wmProbeHandler;
        }
        const out = window.__wmProbePos;
        delete window.__wmProbePos;
        return out;
      })
      .catch(() => null);

    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return null;

    const offsetX = Math.round(p2x - pos.x);
    const offsetY = Math.round(p2y - pos.y);

    if (Math.abs(offsetX) > 250 || offsetY < 0 || offsetY > 300) {
      return null;
    }

    return { offsetX, offsetY };
  } catch {
    return null;
  }
}

async function clickWithXdotool(page, targetX, targetY) {
  const cal = await calibrateX11Offset(page);
  if (!cal) return { used: false };

  try {
    const finalX = clamp(targetX + cal.offsetX, 1, 1919);
    const finalY = clamp(targetY + cal.offsetY, 1, 1079);

    const startX = clamp(finalX + randInt(-70, 70), 1, 1919);
    const startY = clamp(finalY + randInt(-50, 50), 1, 1079);

    const steps = randInt(6, 9);
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const jitterX = s < steps ? randInt(-3, 3) : 0;
      const jitterY = s < steps ? randInt(-3, 3) : 0;
      const curX = clamp(startX + (finalX - startX) * t + jitterX, 1, 1919);
      const curY = clamp(startY + (finalY - startY) * t + jitterY, 1, 1079);
      await xdo('mousemove', '--sync', curX, curY);
      await sleep(randInt(18, 42));
    }

    await sleep(randInt(110, 220));
    await xdo('mousedown', '1');
    await sleep(randInt(60, 115));
    await xdo('mouseup', '1');

    return {
      used: true,
      x11X: finalX,
      x11Y: finalY,
      offsetX: cal.offsetX,
      offsetY: cal.offsetY
    };
  } catch {
    return { used: false };
  }
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h${String(mins).padStart(2, '0')}`;
  if (mins > 0) return `${mins}min${secs > 0 ? ` ${secs}s` : ''}`;
  return `${secs}s`;
}

function formatParisTime(date) {
  return new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Europe/Paris',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function parseResetValue(raw, { isRetryAfter = false } = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  const str = String(raw).trim();
  if (!str) return null;

  if (/^\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    if (!Number.isFinite(num) || num < 0) return null;
    if (isRetryAfter) return new Date(Date.now() + num * 1000);
    if (num > 1e12) return new Date(num);
    if (num > 1e9) return new Date(num * 1000);
    return new Date(Date.now() + num * 1000);
  }

  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) return parsed;
  return null;
}

function extractRateLimitInfo(apiRes, apiData) {
  let headers = {};
  try {
    headers = apiRes.headers() || {};
  } catch {}

  const retryAfterRaw = headers['retry-after'] ?? null;
  const resetHeaderRaw =
    headers['x-ratelimit-reset'] ??
    headers['ratelimit-reset'] ??
    headers['x-rate-limit-reset'] ??
    null;
  const limitHeader = headers['x-ratelimit-limit'] ?? headers['ratelimit-limit'] ?? null;
  const remHeader = headers['x-ratelimit-remaining'] ?? headers['ratelimit-remaining'] ?? null;

  const data = apiData && typeof apiData === 'object' ? apiData : {};
  const bodyRetryRaw =
    data.retry_after ?? data.retryAfter ?? data.retry_in ?? data.seconds_remaining ?? null;
  const bodyResetRaw =
    data.reset_at ??
    data.resetAt ??
    data.resets_at ??
    data.resetsAt ??
    data.next_reset ??
    data.available_at ??
    data.reset ??
    null;

  let resetDate = null;
  let source = 'none';

  if (retryAfterRaw !== null) {
    resetDate = parseResetValue(retryAfterRaw, { isRetryAfter: true });
    if (resetDate) source = 'header:retry-after';
  }
  if (!resetDate && resetHeaderRaw !== null) {
    resetDate = parseResetValue(resetHeaderRaw);
    if (resetDate) source = 'header:ratelimit-reset';
  }
  if (!resetDate && bodyRetryRaw !== null) {
    resetDate = parseResetValue(bodyRetryRaw, { isRetryAfter: true });
    if (resetDate) source = 'body:retry_after';
  }
  if (!resetDate && bodyResetRaw !== null) {
    resetDate = parseResetValue(bodyResetRaw);
    if (resetDate) source = 'body:reset_at';
  }

  const rlHeadersList = Object.entries(headers)
    .filter(([k]) => /retry|limit|reset|quota/i.test(k))
    .map(([k, v]) => `${k}=${String(v).replace(/\s+/g, '_')}`);

  const bodyKeys = Object.keys(data);
  const waitMs = resetDate ? Math.max(0, resetDate.getTime() - Date.now()) : null;

  return {
    source,
    retryAfterRaw: retryAfterRaw ?? 'none',
    resetHeaderRaw: resetHeaderRaw ?? 'none',
    limitHeader: limitHeader ?? undefined,
    remHeader: remHeader ?? undefined,
    resetIso: resetDate ? resetDate.toISOString() : 'unknown',
    resetParis: resetDate ? formatParisTime(resetDate) : null,
    waitHuman: waitMs !== null ? formatDuration(waitMs) : null,
    rlHeaders: rlHeadersList.length ? rlHeadersList.join(';') : 'none',
    bodyKeys: bodyKeys.length ? bodyKeys.join(',') : 'none'
  };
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
  await sendWebhook({ content: withPrefix(content) });
}

async function sendDebugScreenshot(page, clickPos, content) {
  if (!NOTIFY_WEBHOOK || SUPPRESS_TURNSTILE_ALERT) return;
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
    form.append('payload_json', JSON.stringify({ content: withPrefix(content) }));
    form.append('files[0]', new Blob([png], { type: 'image/png' }), 'camoucat-debug.png');

    const res = await fetch(NOTIFY_WEBHOOK, { method: 'POST', body: form });
    if (!res.ok) logStep('notify_img_err', { http: res.status });
  } catch {
    logStep('notify_img_err', { http: 0 });
  }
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
          title: withPrefix(`Tirages notables (${sorted.length})`),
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
      const match = text.match(/(\d+)\s*\/\s*(\d+)\s*(?:paquets?|packs?)\s+(?:disponibles?|available)/i);
      if (match) return parseInt(match[1], 10);
      return null;
    });
  } catch {
    return null;
  }
}

async function warmUpHumanMouse(page) {
  try {
    await page.mouse.move(randInt(300, 700), randInt(220, 420));
    await sleep(randInt(250, 550));
    await page.mouse.move(randInt(750, 1150), randInt(320, 540));
    await sleep(randInt(200, 450));
  } catch {}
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
        text.includes('quick verification') ||
        text.includes('on vérifie que tu es bien humain') ||
        text.includes('vérifiez que vous êtes humain') ||
        text.includes('verify you are human');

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
            lower.includes('vérif') ||
            lower.includes('verif');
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

async function getTurnstileWidgetBox(page, { allowGeomFallback = false } = {}) {
  const iframeLoc = page
    .locator(
      'iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], iframe[title*="Cloudflare" i]'
    )
    .first();
  if (await iframeLoc.isVisible({ timeout: 800 }).catch(() => false)) {
    const box = await iframeLoc.boundingBox().catch(() => null);
    if (box && box.width >= 100 && box.height >= 40) return { ...box, src: 'iframe' };
  }

  return await page
    .evaluate((useGeomFallback) => {
      const input = document.querySelector('input[name="cf-turnstile-response"]');
      if (input) {
        let el = input.parentElement;
        for (let depth = 0; depth < 5 && el; depth++) {
          const r = el.getBoundingClientRect();
          if (r.width >= 240 && r.width <= 360 && r.height >= 50 && r.height <= 95) {
            return { x: r.x, y: r.y, width: r.width, height: r.height, src: 'input_parent' };
          }
          for (const child of el.children) {
            const rc = child.getBoundingClientRect();
            if (rc.width >= 240 && rc.width <= 360 && rc.height >= 50 && rc.height <= 95) {
              return { x: rc.x, y: rc.y, width: rc.width, height: rc.height, src: 'input_sibling' };
            }
          }
          el = el.parentElement;
        }
      }

      const heading = Array.from(document.querySelectorAll('h1, h2, h3, h4, p, div')).find((el) => {
        const t = (el.textContent || '').trim().toLowerCase();
        return t === 'vérification rapide' || t === 'quick verification';
      });

      let modal = document.querySelector('[role="dialog"], dialog[open]');
      if (!modal && heading) {
        let p = heading.parentElement;
        for (let d = 0; d < 5 && p; d++) {
          const r = p.getBoundingClientRect();
          if (r.width >= 300 && r.width <= 600 && r.height >= 160 && r.height <= 450) {
            modal = p;
            break;
          }
          p = p.parentElement;
        }
      }

      if (modal) {
        const divs = Array.from(modal.querySelectorAll('div, iframe'));
        for (const d of divs) {
          const r = d.getBoundingClientRect();
          if (r.width >= 250 && r.width <= 350 && r.height >= 55 && r.height <= 85) {
            return { x: r.x, y: r.y, width: r.width, height: r.height, src: 'modal_div' };
          }
        }

        if (useGeomFallback) {
          const mr = modal.getBoundingClientRect();
          const cancelBtn = Array.from(modal.querySelectorAll('button')).find((b) => {
            const t = (b.textContent || '').trim().toLowerCase();
            return t === 'annuler' || t === 'cancel';
          });
          const topRef = heading ? heading.getBoundingClientRect().bottom + 32 : mr.top + 85;
          const botRef = cancelBtn ? cancelBtn.getBoundingClientRect().top - 8 : mr.bottom - 50;
          if (botRef > topRef + 30) {
            const h = 65;
            const w = 300;
            return {
              x: mr.left + (mr.width - w) / 2,
              y: (topRef + botRef) / 2 - h / 2,
              width: w,
              height: h,
              src: 'modal_geom'
            };
          }
        }
      }

      return null;
    }, allowGeomFallback)
    .catch(() => null);
}

async function waitForMountedWidget(page, maxMs = 9000) {
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    const info = await getModalInfo(page);
    if (!info.open) return { closed: true, box: null };
    const box = await getTurnstileWidgetBox(page, { allowGeomFallback: false });
    if (box) return { closed: false, box };
    await sleep(600);
  }
  return { closed: false, box: null };
}

async function solveTurnstileModal(page) {
  let autoOpenData = null;
  let lastAutoOpenStatus = null;
  let cfErrCount = 0;

  const onResponse = async (res) => {
    const url = res.url();
    if (url.includes('/api/packs/open') && res.request().method() === 'POST') {
      lastAutoOpenStatus = res.status();
      if (res.ok()) {
        const data = await res.json().catch(() => null);
        if (data) autoOpenData = data;
      }
    } else if (url.includes('challenges.cloudflare.com') && res.status() >= 400) {
      cfErrCount++;
    }
  };
  const onReqFailed = (req) => {
    if (req.url().includes('challenges.cloudflare.com')) cfErrCount++;
  };

  page.on('response', onResponse);
  page.on('requestfailed', onReqFailed);

  const waitForPostModalAutoOpen = async (ms = 3500) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (autoOpenData) return true;
      await sleep(250);
    }
    return Boolean(autoOpenData);
  };

  const countCfFrames = () =>
    page.frames().filter((f) => f.url().includes('challenges.cloudflare.com')).length;

  let lastClick = null;
  let lastBox = null;

  try {
    const passiveStart = Date.now();
    let box = null;
    while (Date.now() - passiveStart < 9000) {
      if (autoOpenData) {
        logStep('turnstile', { status: 'invisible_auto_open' });
        return { solved: true, autoOpenData };
      }
      const info = await getModalInfo(page);
      if (!info.open) {
        const gotData = await waitForPostModalAutoOpen(3500);
        logStep('turnstile', { status: gotData ? 'invisible_auto_open' : 'invisible_passed' });
        return { solved: true, autoOpenData };
      }
      if (!box) box = await getTurnstileWidgetBox(page, { allowGeomFallback: false });
      await sleep(700);
    }

    if (!box) {
      const waitRes = await waitForMountedWidget(page, 8000);
      if (waitRes.closed || autoOpenData) {
        const gotData = autoOpenData ? true : await waitForPostModalAutoOpen(3500);
        logStep('turnstile', {
          status: gotData ? 'invisible_auto_open_late' : 'invisible_passed_late'
        });
        return { solved: true, autoOpenData };
      }
      box = waitRes.box;
    }

    if (!box) {
      logStep('turnstile', {
        status: 'box_not_found',
        cfFrames: countCfFrames(),
        cfErrs: cfErrCount
      });
      await sendDebugScreenshot(
        page,
        null,
        `Debug Camoucat : boîte introuvable (cfFrames=${countCfFrames()}, cfErrs=${cfErrCount}).`
      );
      return { solved: false, autoOpenData };
    }

    const clickOffsets = [
      { dx: randInt(25, 28), dy: randInt(-1, 1) },
      { dx: randInt(24, 27), dy: randInt(-1, 1) }
    ];

    for (let attempt = 1; attempt <= clickOffsets.length; attempt++) {
      const mounted = await waitForMountedWidget(page, 8000);
      if (mounted.closed || autoOpenData) {
        const gotData = autoOpenData ? true : await waitForPostModalAutoOpen(3500);
        logStep('turnstile', { attempt, status: gotData ? 'auto_passed_open' : 'auto_passed' });
        return { solved: true, autoOpenData };
      }
      if (!mounted.box) {
        logStep('turnstile', {
          attempt,
          status: 'widget_collapsed',
          cfFrames: countCfFrames(),
          cfErrs: cfErrCount
        });
        break;
      }

      const freshBox = mounted.box;
      lastBox = freshBox;
      const widgetHeight = Math.min(freshBox.height, 65);
      const offset = clickOffsets[attempt - 1];
      const targetX = freshBox.x + offset.dx;
      const targetY = freshBox.y + widgetHeight / 2 + offset.dy;
      lastClick = { x: targetX, y: targetY };

      const xdoRes = await clickWithXdotool(page, targetX, targetY);
      if (!xdoRes.used) {
        await page.mouse.move(targetX + randInt(-25, 25), targetY + randInt(-20, 20));
        await sleep(randInt(140, 280));
        await page.mouse.move(targetX, targetY);
        await sleep(randInt(120, 240));
        await page.mouse.click(targetX, targetY, { delay: randInt(55, 115) });
      }

      logStep('turnstile', {
        attempt,
        status: 'clicked',
        method: xdoRes.used ? 'xdotool' : 'playwright',
        src: freshBox.src || '?',
        cfFrames: countCfFrames(),
        bx: Math.round(freshBox.x),
        by: Math.round(freshBox.y),
        bw: Math.round(freshBox.width),
        bh: Math.round(freshBox.height),
        x: Math.round(targetX),
        y: Math.round(targetY),
        x11: xdoRes.used ? `${xdoRes.x11X}x${xdoRes.x11Y}(+${xdoRes.offsetX},+${xdoRes.offsetY})` : undefined
      });

      const pollStart = Date.now();
      while (Date.now() - pollStart < 15000) {
        await sleep(800);
        if (autoOpenData) {
          logStep('turnstile', { attempt, status: 'solved_auto_open' });
          return { solved: true, autoOpenData };
        }
        const check = await getModalInfo(page);
        if (!check.open) {
          const gotData = await waitForPostModalAutoOpen(3500);
          logStep('turnstile', { attempt, status: gotData ? 'solved_auto_open' : 'solved' });
          return { solved: true, autoOpenData };
        }
      }
    }

    const tokenLen = await page
      .evaluate(
        () => (document.querySelector('input[name="cf-turnstile-response"]')?.value || '').length
      )
      .catch(() => -1);

    logStep('turnstile', {
      status: 'failed',
      tokenLen,
      cfFrames: countCfFrames(),
      cfErrs: cfErrCount,
      autoOpenHttp: lastAutoOpenStatus ?? 'none'
    });

    const boxDesc = lastBox
      ? `${Math.round(lastBox.width)}x${Math.round(lastBox.height)} (${lastBox.src})`
      : 'inconnue';
    await sendDebugScreenshot(
      page,
      lastClick,
      `Debug Camoucat — clic x=${Math.round(lastClick?.x || 0)}, y=${Math.round(lastClick?.y || 0)}, boîte ${boxDesc}, tokenLen=${tokenLen}, cfFrames=${countCfFrames()}, cfErrs=${cfErrCount}`
    );
    return { solved: false, autoOpenData };
  } finally {
    page.off('response', onResponse);
    page.off('requestfailed', onReqFailed);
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
          'button:has-text("Got it")',
          'button:has-text("Fermer")',
          'button:has-text("Close")',
          'button:has-text("Continuer")',
          'button:has-text("Continue")',
          'button:has-text("OK")',
          'button:has-text("Accepter")',
          'button:has-text("Accept")',
          'button:has-text("Passer")',
          'button:has-text("Skip")',
          'button:has-text("Plus tard")',
          'button:has-text("Later")',
          'button:has-text("Récupérer")',
          'button:has-text("Claim")',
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
      [
        'button:has(img[alt*="Ouvrir" i])',
        'button:has(img[alt*="Open" i])',
        'button:has-text("Ouvrir")',
        'button:has-text("Open")',
        '[role="button"]:has-text("Ouvrir")',
        '[role="button"]:has-text("Open")'
      ].join(', ')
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
  if (r === 'UR' || r === 'ULTRA RARE' || r === 'ULTRA_RARE') return 'UR';
  if (r === 'SR' || r === 'SUPER RARE' || r === 'SUPER_RARE') return 'SR';
  return null;
}

function parsePackData(apiData) {
  const cards =
    (Array.isArray(apiData?.cards) && apiData.cards) ||
    (Array.isArray(apiData?.pull?.cards) && apiData.pull.cards) ||
    (Array.isArray(apiData?.pack?.cards) && apiData.pack.cards) ||
    null;

  if (!cards) {
    return {
      cards: null,
      rarities: [],
      hits: [],
      keys: Object.keys(apiData || {}).join(',') || 'empty'
    };
  }

  const ownedMap = new Map();
  if (Array.isArray(apiData.owned_copies)) {
    for (const oc of apiData.owned_copies) {
      if (oc?.id !== undefined) ownedMap.set(oc.id, oc);
      if (oc?.card_id !== undefined) ownedMap.set(oc.card_id, oc);
    }
  }

  const rarities = [];
  const hits = [];

  for (const card of cards) {
    if (!card || typeof card !== 'object') continue;
    const rawRarity = card.rarity ?? card.tier ?? '?';
    const cleanRarity = String(rawRarity).trim().toUpperCase() || '?';
    rarities.push(cleanRarity);

    const rarity = normalizeNotableRarity(rawRarity);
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

  return { cards, rarities, hits, keys: null };
}

async function dismissRevealOrReload(page, targetUrl) {
  const revealBtn = page
    .locator(
      [
        'button:has-text("Tout révéler")',
        'button:has-text("Reveal all")',
        '[role="button"]:has-text("Tout révéler")',
        '[role="button"]:has-text("Reveal all")'
      ].join(', ')
    )
    .first();
  if (await revealBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await revealBtn.click().catch(() => {});
    await sleep(randInt(1200, 2200));
  }

  const closeBtn = page
    .locator(
      [
        'button:has-text("Fermer")',
        'button:has-text("Close")',
        'button:has-text("Continuer")',
        'button:has-text("Continue")',
        'button:has-text("Retour")',
        'button:has-text("Back")',
        '[role="button"]:has-text("Fermer")'
      ].join(', ')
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
    logStep('session_sync', { secret: SESSION_SECRET_NAME, status: 'skipped' });
    return;
  }

  let sodium;
  try {
    const require = createRequire(import.meta.url);
    const mod = require('libsodium-wrappers');
    sodium = mod.default || mod;
    await sodium.ready;
  } catch (err) {
    try {
      const mod = await import('libsodium-wrappers');
      sodium = mod.default || mod;
      await sodium.ready;
    } catch (err2) {
      logStep('session_sync', {
        secret: SESSION_SECRET_NAME,
        status: 'pkg_err',
        code: err2?.code || err?.code || 'unknown'
      });
      return;
    }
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
      logStep('session_sync', { secret: SESSION_SECRET_NAME, status: `key_err_${keyRes.status}` });
      return;
    }

    const { key, key_id } = await keyRes.json();
    const binKey = sodium.from_base64(key, sodium.base64_variants.ORIGINAL);
    const binSec = sodium.from_string(b64Value);
    const encBytes = sodium.crypto_box_seal(binSec, binKey);
    const encrypted_value = sodium.to_base64(encBytes, sodium.base64_variants.ORIGINAL);

    const putRes = await fetch(
      `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/secrets/${SESSION_SECRET_NAME}`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({ encrypted_value, key_id })
      }
    );
    logStep('session_sync', {
      secret: SESSION_SECRET_NAME,
      status: putRes.ok ? 'ok' : `put_err_${putRes.status}`
    });
  } catch {
    logStep('session_sync', { secret: SESSION_SECRET_NAME, status: 'exception' });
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
      logStep('error', { reason: 'missing_session_secret', secret: SESSION_SECRET_NAME });
      process.exit(1);
    }
    try {
      rawState = JSON.parse(Buffer.from(SESSION_STATE_B64, 'base64').toString('utf8'));
    } catch {
      logStep('error', { reason: 'invalid_session_b64', secret: SESSION_SECRET_NAME });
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
  const xdoReady = await hasXdotool();

  logStep('init', {
    engine: 'camoucat',
    account: ACCOUNT_LABEL || 'default',
    ci: IS_CI,
    xdotool: xdoReady,
    cookies: initialState?.cookies?.length || 0,
    origins: initialState?.origins?.length || 0,
    maxPerRun: MAX_PACKS_PER_RUN
  });

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-camou-'));
  const context = await Camoucat({
    persistent_context: true,
    user_data_dir: profileDir,
    headless: false,
    humanize: true,
    os: 'linux',
    geoip: true,
    canvas_noise: false,
    i_know_what_im_doing: true,
    screen: { minWidth: 1280, maxWidth: 1920, minHeight: 720, maxHeight: 1080 },
    exclude_addons: ['UBO']
  });

  let stopReason = 'completed';
  let turnstileFailed = false;
  let openedCount = 0;
  let remaining = null;
  let unexpectedKeys = null;
  const sessionHits = [];
  const rarityCounts = {};

  function recordOpenedPack(apiData, idx, extraFields = {}) {
    openedCount++;
    if (typeof apiData.packs_remaining === 'number') {
      remaining = apiData.packs_remaining;
    } else if (remaining !== null) {
      remaining = Math.max(0, remaining - 1);
    }

    const parsed = parsePackData(apiData);
    if (!parsed.cards) {
      unexpectedKeys = parsed.keys;
    } else {
      for (const r of parsed.rarities) {
        rarityCounts[r] = (rarityCounts[r] || 0) + 1;
      }
      sessionHits.push(...parsed.hits);
    }

    logStep('open', {
      idx,
      api: 200,
      ...extraFields,
      cards: parsed.cards ? parsed.cards.length : 0,
      rarities: parsed.rarities.length ? parsed.rarities.join(',') : `keys:${parsed.keys}`,
      remaining: remaining === null ? '?' : remaining,
      notable: parsed.hits.length
    });
  }

  async function handleTurnstileFailure(reason) {
    stopReason = reason;
    turnstileFailed = true;
    const willRetryOnNewVm = SUPPRESS_TURNSTILE_ALERT && openedCount === 0;
    if (willRetryOnNewVm) {
      setGitHubOutput('retry_turnstile', 'true');
      logStep('turnstile_retry', { scheduled: true, reason });
      return;
    }
    await sendAlert(
      `Vérification Cloudflare bloquée même sous Camoucat (${openedCount} paquet(s) ouvert(s)).`
    );
  }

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
    remaining = ready.counter;

    const dims = await page
      .evaluate(() => ({
        vp: `${window.innerWidth}x${window.innerHeight}`,
        scr: `${window.screen.width}x${window.screen.height}`,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone || '?',
        lang: navigator.language || '?'
      }))
      .catch(() => ({ vp: '?', scr: '?', tz: '?', lang: '?' }));

    logStep('ready', {
      http: navStatus,
      state: ready.status,
      path: ready.path,
      counter: ready.counter === null ? 'null' : ready.counter,
      btn: ready.btnVisible,
      vp: dims.vp,
      scr: dims.scr,
      tz: dims.tz,
      lang: dims.lang
    });

    if (navStatus === 401 || ready.status === 'login') {
      stopReason = 'auth_required';
      await sendAlert('Session expirée : renouvellement nécessaire.');
    } else if (navStatus === 403 || ready.status === 'cf') {
      stopReason = 'cf_blocked';
      turnstileFailed = true;
      await sendAlert('Blocage de sécurité détecté lors de la tâche planifiée.');
    } else if (ready.counter === 0) {
      stopReason = 'none_available';
    } else if (!ready.btnVisible) {
      stopReason = 'button_not_found';
    } else {
      await warmUpHumanMouse(page);
      await sleep(randInt(1800, 3200));

      const maxLoops = MAX_PACKS_PER_RUN + 3;
      const maxTurnstileTries = 2;
      let turnstileTries = 0;

      for (let i = 1; i <= maxLoops; i++) {
        if (openedCount >= MAX_PACKS_PER_RUN) {
          stopReason = 'batch_limit';
          break;
        }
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
                recordOpenedPack(res.autoOpenData, i, { via: 'turnstile_auto' });
                if (remaining !== null && remaining <= 0) {
                  stopReason = 'all_opened';
                  break;
                }
                if (openedCount >= MAX_PACKS_PER_RUN) {
                  stopReason = 'batch_limit';
                  break;
                }
                await sleep(randInt(1800, 3200));
                await dismissRevealOrReload(page, targetUrl);
              } else {
                await sleep(randInt(1500, 2800));
                await dismissRevealOrReload(page, targetUrl);
              }
              await sleep(randInt(1500, 2800));
              continue;
            }
          }

          if (modalCheck.isVerify) {
            await handleTurnstileFailure('modal_verify');
          } else {
            stopReason = 'modal_blocked';
            await sendAlert(
              `Pop-up bloquante impossible à fermer (${openedCount} paquet(s) ouvert(s)).`
            );
          }
          break;
        }

        const openBtn = getOpenButton(page);
        const visible = await openBtn.isVisible({ timeout: 5000 }).catch(() => false);
        if (!visible) {
          stopReason = 'button_disappeared';
          break;
        }

        const apiPromise = page
          .waitForResponse(
            (res) =>
              res.url().includes('/api/packs/open') && res.request().method() === 'POST',
            { timeout: 15000 }
          )
          .catch(() => null);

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

        if (!apiRes) {
          const blockers = await getModalInfo(page);
          if (blockers.isVerify && turnstileTries < maxTurnstileTries) {
            turnstileTries++;
            const res = await solveTurnstileModal(page);
            if (res.solved) {
              if (res.autoOpenData) {
                recordOpenedPack(res.autoOpenData, i, { via: 'turnstile_auto' });
                if (remaining !== null && remaining <= 0) {
                  stopReason = 'all_opened';
                  break;
                }
                if (openedCount >= MAX_PACKS_PER_RUN) {
                  stopReason = 'batch_limit';
                  break;
                }
                await sleep(randInt(1800, 3200));
                await dismissRevealOrReload(page, targetUrl);
              } else {
                await sleep(randInt(1500, 2800));
                await dismissRevealOrReload(page, targetUrl);
              }
              await sleep(randInt(1500, 2800));
              continue;
            }
          }

          logStep('open', {
            idx: i,
            api: 'timeout',
            click: clickStatus,
            modal: blockers.open,
            captcha: blockers.isVerify
          });

          if (blockers.isVerify) {
            await handleTurnstileFailure('captcha_detected');
          } else {
            stopReason = 'api_timeout';
            await sendAlert(
              `Ouverture bloquée sans réponse API (click=${clickStatus}, modal=${blockers.open}).`
            );
          }
          break;
        }

        const apiStatus = apiRes.status();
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

          logStep('open', { idx: i, api: apiStatus, err: cleanErr });

          if (
            apiStatus === 403 &&
            cleanErr.toLowerCase().includes('human_verification') &&
            turnstileTries < maxTurnstileTries
          ) {
            turnstileTries++;
            const res = await solveTurnstileModal(page);
            if (res.solved) {
              if (res.autoOpenData) {
                recordOpenedPack(res.autoOpenData, i, { via: 'turnstile_auto' });
                if (remaining !== null && remaining <= 0) {
                  stopReason = 'all_opened';
                  break;
                }
                if (openedCount >= MAX_PACKS_PER_RUN) {
                  stopReason = 'batch_limit';
                  break;
                }
                await sleep(randInt(1800, 3200));
                await dismissRevealOrReload(page, targetUrl);
              } else {
                await sleep(randInt(1500, 2800));
                await dismissRevealOrReload(page, targetUrl);
              }
              await sleep(randInt(1500, 2800));
              continue;
            }
          }

          if (apiStatus === 401) {
            stopReason = 'api_auth_error';
            await sendAlert('Session expirée pendant le traitement : renouvellement nécessaire.');
          } else if (apiStatus === 429) {
            const rl = extractRateLimitInfo(apiRes, apiData);
            logStep('rate_limit', {
              idx: i,
              src: rl.source,
              retryAfter: rl.retryAfterRaw,
              resetHeader: rl.resetHeaderRaw,
              limit: rl.limitHeader,
              remaining: rl.remHeader,
              resetParis: rl.resetParis ? rl.resetParis.replace(/\s+/g, '_') : 'unknown',
              wait: rl.waitHuman || 'unknown',
              resetIso: rl.resetIso,
              rlHeaders: rl.rlHeaders,
              bodyKeys: rl.bodyKeys
            });
            stopReason = 'daily_limit';
            if (NOTIFY_DAILY_LIMIT) {
              const remText = remaining === null || remaining === undefined ? '?' : remaining;
              const resetText = rl.resetParis
                ? ` Réinitialisation estimée : ${rl.resetParis} (dans ${rl.waitHuman}).`
                : ' Aucune heure de réinitialisation indiquée par le serveur.';
              await sendAlert(
                `⏳ Limite quotidienne atteinte (${openedCount} paquet(s) ouvert(s) • reste ${remText}).${resetText}`
              );
            }
          } else if (apiStatus === 403 && cleanErr.toLowerCase().includes('human_verification')) {
            await handleTurnstileFailure('human_verification');
          } else {
            stopReason = `api_http_${apiStatus}`;
            await sendAlert(`Erreur serveur (${apiStatus}) : ${cleanErr}`);
          }
          break;
        }

        recordOpenedPack(apiData, i);

        if (remaining !== null && remaining <= 0) {
          stopReason = 'all_opened';
          break;
        }
        if (openedCount >= MAX_PACKS_PER_RUN) {
          stopReason = 'batch_limit';
          break;
        }

        await sleep(randInt(1800, 3200));
        await dismissRevealOrReload(page, targetUrl);

        const cooldownMs = randInt(PACK_COOLDOWN_MIN_MS, PACK_COOLDOWN_MAX_MS);
        logStep('wait', { ms: cooldownMs });
        await sleep(cooldownMs);
      }
    }

    await sendDropsSummary(sessionHits, openedCount, remaining, rarityCounts, unexpectedKeys);

    const skipSessionSync =
      turnstileFailed ||
      stopReason === 'auth_required' ||
      stopReason === 'api_auth_error' ||
      stopReason === 'cf_blocked';

    if (skipSessionSync) {
      logStep('session_sync', {
        secret: SESSION_SECRET_NAME,
        status: 'skipped_after_block',
        reason: stopReason
      });
    } else {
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
          logStep('session_sync', { secret: SESSION_SECRET_NAME, status: 'unchanged' });
        }
      }
    }
  } finally {
    await context.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }

  logStep('done', { opened: openedCount, notable: sessionHits.length, reason: stopReason });
})().catch((err) => {
  logStep('fatal', { name: err?.name || 'Error', msg: String(err?.message || '').slice(0, 120) });
  process.exit(1);
});
