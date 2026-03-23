// ═══════════════════════════════════════════════════════════════════
// POE SNIPER — Chrome Console Edition
// Run on: https://www.pathofexile.com/trade/search/...
// ═══════════════════════════════════════════════════════════════════
// PASTE INTO CHROME DEVTOOLS CONSOLE (F12) WHILE ON pathofexile.com
// Cookies (POESESSID, cf_clearance) are sent automatically by browser.
// ═══════════════════════════════════════════════════════════════════
 
(() => {
'use strict';
 
// ── STOP PREVIOUS INSTANCE ────────────────────────────────────────
if (window.__POE_SNIPER_STOP) { window.__POE_SNIPER_STOP(); }
 
// ── CONFIG ────────────────────────────────────────────────────────
const SEARCH_ID = 'D68E6lgvS5';
const LEAGUE    = 'Mirage';
 
const BLOCK_MS          = 12000;
const TOKEN_MAX_AGE_MS  = 4.5 * 60 * 1000;
const LISTING_COOLDOWN  = 500;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const PRUNE_AGE_MS      = 10 * 60 * 1000;
const MAX_FETCHES       = 2;
const STANDBY_DELAY     = 2000;
const FETCH_TIMEOUT_MS  = 4000;
const WHISPER_TIMEOUT_MS = 3000;
 
// ── Precomputed ───────────────────────────────────────────────────
const FETCH_BASE = `/api/trade/fetch/`;
const FETCH_QS   = `?query=${SEARCH_ID}`;
const WS_URL     = `wss://www.pathofexile.com/api/trade/live/${LEAGUE}/${SEARCH_ID}`;
const WHISPER_URL = '/api/trade/whisper';
const COMMON_HEADERS = {
    'x-requested-with': 'XMLHttpRequest',
    'accept': 'application/json',
};
 
// ── STATE ─────────────────────────────────────────────────────────
const firedTokens     = new Map();
const firedListingIds = new Map();
const iatCache        = new Map();
 
let whisperBlockedUntil = 0;
let fetchBlockedUntil   = 0;
let activeFetches       = 0;
let primaryWs  = null;
let standbyWs  = null;
let stopped    = false;
const timers   = [];
 
const log = (m) => console.log(
    `%c[${new Date().toTimeString().slice(0,8)}]%c ${m}`,
    'color:#888;font-weight:bold', ''
);
 
// ── CLEANUP FUNCTION ──────────────────────────────────────────────
window.__POE_SNIPER_STOP = () => {
    stopped = true;
    timers.forEach(clearInterval);
    timers.length = 0;
    [primaryWs, standbyWs].forEach(ws => {
        if (ws && ws.readyState <= 1) ws.close();
    });
    primaryWs = standbyWs = null;
    log('🛑 SNIPER STOPPED');
};
 
// ── HELPERS ───────────────────────────────────────────────────────
 
// Fast JWT iat extraction — cache result, avoid repeated decode
function tokenAge(token) {
    let iat = iatCache.get(token);
    if (iat === undefined) {
        try {
            // Inline base64url → base64 without regex (faster)
            const part = token.split('.')[1];
            let b = '';
            for (let i = 0; i < part.length; i++) {
                const c = part.charCodeAt(i);
                b += c === 45 ? '+' : c === 95 ? '/' : part[i]; // '-'→'+', '_'→'/'
            }
            iat = JSON.parse(atob(b)).iat;
        } catch { iat = 0; }
        iatCache.set(token, iat);
    }
    return Date.now() - iat * 1000;
}
 
function listingCooledDown(id) {
    const t = firedListingIds.get(id);
    return !t || Date.now() - t >= LISTING_COOLDOWN;
}
 
// ── PRUNE (runs on interval) ──────────────────────────────────────
timers.push(setInterval(() => {
    const cutoff = Date.now() - PRUNE_AGE_MS;
    for (const [k, ts] of firedTokens)     if (ts < cutoff) firedTokens.delete(k);
    for (const [k, ts] of firedListingIds) if (ts < cutoff) firedListingIds.delete(k);
    for (const [k]     of iatCache)        if (!firedTokens.has(k)) iatCache.delete(k);
}, PRUNE_INTERVAL_MS));
 
// ── WHISPER ───────────────────────────────────────────────────────
async function sendWhisper(token, t0) {
    try {
        const res = await fetch(WHISPER_URL, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { ...COMMON_HEADERS, 'content-type': 'application/json' },
            body: `{"token":"${token}","continue":true}`,  // manual stringify — faster for known shape
            signal: AbortSignal.timeout(WHISPER_TIMEOUT_MS),
        });
 
        const ms = Math.round(performance.now() - t0);
 
        if (res.ok) {
            log(`✅ RESERVED [${ms}ms] 🚀 teleporting`);
        } else if (res.status === 429 || res.status === 503) {
            whisperBlockedUntil = Date.now() + BLOCK_MS;
            log(`⛔ ${res.status} — whisper blocked ${BLOCK_MS / 1000}s`);
        } else if (res.status === 404) {
            log('❌ 404 — item gone');
        } else {
            log(`❌ whisper ${res.status}`);
        }
    } catch (e) {
        if (e.name === 'TimeoutError') log('❌ whisper timeout');
        else log('❌ whisper: ' + e.message);
    }
}
 
// ── PROCESS ITEMS ─────────────────────────────────────────────────
function processItems(items, t0, src) {
    if (Date.now() < whisperBlockedUntil) {
        log(`⛔ whisper blocked ${Math.ceil((whisperBlockedUntil - Date.now()) / 1000)}s`);
        return false;
    }
    for (let i = 0; i < items.length; i++) {
        const l = items[i]?.listing;
        if (!l) continue;
 
        const hideout = l.hideout_token;
        const whisper = l.whisper_token;
        const token   = hideout || whisper;
        const p       = l.price;
        if (!token || !p) continue;
        if (firedTokens.has(token)) continue;
 
        const lid = `${l.account?.name || ''}|${p.amount || ''}|${p.currency || ''}`;
        if (!listingCooledDown(lid)) continue;
 
        const age = tokenAge(token);
        if (age > TOKEN_MAX_AGE_MS) { log(`⏩ stale ${Math.round(age / 1000)}s`); continue; }
 
        const now = Date.now();
        firedTokens.set(token, now);
        if (hideout) firedTokens.set(hideout, now);
        if (whisper) firedTokens.set(whisper, now);
        firedListingIds.set(lid, now);
 
        const name   = items[i].item?.name || items[i].item?.typeLine || '?';
        const seller = l.account?.name || '?';
        log(`★ SNIPE ${p.amount} ${p.currency} | ${name} | ${seller} [${src} +${Date.now() - t0}ms | age ${Math.round(age / 1000)}s]`);
 
        // Fire whisper(s) — dual token parallel when both exist
        if (hideout && whisper && hideout !== whisper) {
            log('🔥 dual token parallel');
            sendWhisper(hideout, t0);
            sendWhisper(whisper, t0);
        } else {
            sendWhisper(token, t0);
        }
        return true;
    }
    return false;
}
 
// ── FETCH ─────────────────────────────────────────────────────────
async function fetchItems(ids, t0) {
    if (Date.now() < fetchBlockedUntil) {
        log(`⛔ fetch blocked ${Math.ceil((fetchBlockedUntil - Date.now()) / 1000)}s`);
        return;
    }
    if (activeFetches >= MAX_FETCHES) return;
    activeFetches++;
 
    try {
        // Build URL directly — no .join overhead for small arrays
        const idStr = ids.length <= 20 ? ids.join(',') : ids.slice(0, 20).join(',');
        const res = await fetch(`${FETCH_BASE}${idStr}${FETCH_QS}`, {
            credentials: 'same-origin',
            headers: COMMON_HEADERS,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
 
        if (res.status === 429) {
            fetchBlockedUntil = Date.now() + BLOCK_MS;
            log(`⛔ fetch 429 — blocked ${BLOCK_MS / 1000}s`);
            return;
        }
        if (!res.ok) { log(`⛔ fetch ${res.status}`); return; }
 
        const j = await res.json();
        if (!j?.result?.length) return;
 
        log(`🟢 FETCH ${j.result.length} [${Date.now() - t0}ms]`);
        processItems(j.result, t0, 'FETCH');
    } catch (e) {
        if (e.name === 'TimeoutError') log('⚡ fetch timeout');
        else log('⚡ fetch: ' + e.message);
    } finally {
        activeFetches--;
    }
}
 
// ── WEBSOCKET ─────────────────────────────────────────────────────
// Browser WS: cookies sent automatically on same-origin.
// No custom headers needed when running on pathofexile.com.
 
function makeWs(label, onMsg) {
    if (stopped) return null;
    const ws = new WebSocket(WS_URL);
 
    ws.onopen = () => log(`🔌 ${label} connected`);
    ws.onerror = (e) => log(`❌ ${label} error`);
    ws.onmessage = (evt) => {
        try {
            const d = JSON.parse(evt.data);
            if (d.auth) { log(`🔑 ${label} auth`); return; }
            if (onMsg) onMsg(d);
        } catch (e) { log(`⚡ ${label} parse: ${e.message}`); }
    };
 
    return ws;
}
 
function handleWsData(d) {
    if (!d.count) return;
    const t0 = performance.now();
    const ids = typeof d.result === 'string' ? [d.result] : d.result;
    if (!ids?.length) return;
    log(`🟢 WS ${ids.length} ids`);
    fetchItems(ids, t0);
}
 
// ── HOT STANDBY LOGIC ────────────────────────────────────────────
 
function spawnStandby() {
    if (stopped) return;
    if (standbyWs && standbyWs.readyState <= 1) return;
 
    log('🌀 spawning standby WS...');
    standbyWs = makeWs('STANDBY', null); // silent — no message handler
 
    standbyWs.onclose = (e) => {
        log(`🌀 standby closed [${e.code}] — respawning in 3s`);
        standbyWs = null;
        if (!stopped) setTimeout(spawnStandby, 3000);
    };
}
 
function promoteStandby() {
    if (stopped) return;
 
    if (!standbyWs || standbyWs.readyState !== WebSocket.OPEN) {
        log('⚠️  no standby ready — reconnecting in 1s');
        setTimeout(spawnPrimary, 1000);
        return;
    }
 
    log('⚡ promoting standby → primary (0ms gap)');
    primaryWs = standbyWs;
    standbyWs = null;
 
    // Wire up message handler on promoted WS
    primaryWs.onmessage = (evt) => {
        try {
            const d = JSON.parse(evt.data);
            if (d.auth) { log('🔑 PRIMARY auth'); return; }
            handleWsData(d);
        } catch (e) { log(`⚡ WS parse: ${e.message}`); }
    };
 
    primaryWs.onclose = (e) => {
        log(`🔌 PRIMARY closed [${e.code}] — promoting standby`);
        primaryWs = null;
        promoteStandby();
        setTimeout(spawnStandby, STANDBY_DELAY);
    };
 
    setTimeout(spawnStandby, STANDBY_DELAY);
}
 
function spawnPrimary() {
    if (stopped) return;
    log('🔌 Connecting PRIMARY WS...');
 
    primaryWs = makeWs('PRIMARY', handleWsData);
 
    primaryWs.onclose = (e) => {
        log(`🔌 PRIMARY closed [${e.code}] — promoting standby`);
        primaryWs = null;
        promoteStandby();
        setTimeout(spawnStandby, STANDBY_DELAY);
    };
 
    // Once open, spawn standby
    const origOpen = primaryWs.onopen;
    primaryWs.onopen = () => {
        log('🔌 PRIMARY connected');
        setTimeout(spawnStandby, STANDBY_DELAY);
    };
}
 
// ── H2 KEEPALIVE (reuses browser connection pool) ─────────────────
timers.push(setInterval(() => {
    if (stopped) return;
    fetch('/api/trade/data/static', { credentials: 'same-origin' }).catch(() => {});
}, 60_000));
 
// ── START ─────────────────────────────────────────────────────────
console.log('%c━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━', 'color:#f80');
console.log('%c  POE SNIPER — Chrome Console Edition',    'color:#f80;font-weight:bold;font-size:14px');
console.log('%c  Search: ' + SEARCH_ID + ' | League: ' + LEAGUE, 'color:#888');
console.log('%c  Stop:   __POE_SNIPER_STOP()',            'color:#f44');
console.log('%c━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━', 'color:#f80');
 
spawnPrimary();
 
})();