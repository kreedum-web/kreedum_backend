const mongoose = require("mongoose");
const PageView = require("../models/PageView");
const { queueLocation } = require("../utils/visitorLocation");

const BOT_PATTERN = /bot|crawl|spider|slurp|preview|headless|lighthouse|pingdom|uptime|facebookexternalhit|whatsapp/i;
const IST_OFFSET_MS = 330 * 60 * 1000; // India is UTC+5:30

/** "2026-11-18": the India date of a moment. */
function indiaDay(date = new Date()) {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Start of an India day ("2026-11-18") as a Date. */
function indiaDayStart(day) {
  return new Date(new Date(`${day}T00:00:00.000Z`).getTime() - IST_OFFSET_MS);
}

function deviceOf(userAgent = "") {
  if (/ipad|tablet|kindle|silk/i.test(userAgent)) return "tablet";
  if (/mobi|android|iphone/i.test(userAgent)) return "mobile";
  return "desktop";
}

/** "https://www.google.com/search?q=…" → "google.com"; our own site → "" (internal). */
function referrerHost(referrer = "") {
  try {
    const host = new URL(referrer).hostname.replace(/^www\./, "").toLowerCase();
    if (!host || /(^|\.)kreedum\.com$|vercel\.app$|localhost/.test(host)) return "";
    return host.slice(0, 120);
  } catch {
    return "";
  }
}

/** Keep only the page address: no domain, no query string (it can hold personal details). */
function cleanPath(path = "") {
  const text = String(path || "/").split(/[?#]/)[0].trim();
  return (text.startsWith("/") ? text : `/${text}`).slice(0, 300);
}

const ID = /^[\w-]{8,64}$/;

/**
 * Save one page view. Returns its id (the website sends the time spent on
 * it later), or null for bots and malformed requests: tracking must never
 * break the website.
 */
async function recordView({ visitorId, sessionId, path, referrer, signedIn }, { userAgent = "", ip = "" } = {}) {
  if (BOT_PATTERN.test(userAgent)) return null;
  const id = String(visitorId || "").trim();
  if (!ID.test(id)) return null;
  const session = String(sessionId || "").trim();

  const now = new Date();
  const view = await PageView.create({
    visitorId: id,
    sessionId: ID.test(session) ? session : "",
    path: cleanPath(path),
    referrer: referrerHost(referrer),
    device: deviceOf(userAgent),
    signedIn: Boolean(signedIn),
    day: indiaDay(now),
    at: now,
  });
  queueLocation(view._id, ip);
  return String(view._id);
}

// A page counts at most 30 minutes (a tab left open isn't reading).
const MAX_PAGE_MS = 30 * 60 * 1000;

/**
 * How long a page was on screen, sent by the website when the visitor
 * leaves it (or hides the tab). Sent again later with a bigger number if
 * they come back: the biggest counts. Only for the same visitor, within
 * 3 hours of opening the page.
 */
async function recordTime({ id, visitorId, ms }) {
  if (!mongoose.Types.ObjectId.isValid(String(id || "")) || !ID.test(String(visitorId || ""))) return false;
  const duration = Math.round(Number(ms));
  if (!Number.isFinite(duration) || duration < 500) return false;
  const result = await PageView.updateOne(
    { _id: id, visitorId: String(visitorId), at: { $gte: new Date(Date.now() - 3 * 60 * 60 * 1000) } },
    { $max: { durationMs: Math.min(duration, MAX_PAGE_MS) } }
  );
  return result.matchedCount > 0;
}

module.exports = { recordView, recordTime, MAX_PAGE_MS, indiaDay, indiaDayStart, deviceOf, referrerHost, cleanPath };
