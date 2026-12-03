const path = require("path");
const { Worker } = require("worker_threads");
const PageView = require("../models/PageView");

/**
 * Where a visitor is (country, state, city), from the internet address of
 * the page view, for the admin's Traffic page.
 *
 * - Only the place is saved, never the internet address.
 * - Looked up with a table that comes with the server (geoip-lite, GeoLite2
 *   data by MaxMind): nothing is sent to any other company.
 * - The table needs ~150 MB of memory, so it isn't kept loaded: every 2
 *   minutes, if there were visits, a helper thread loads it, looks up the
 *   batch, saves the places and ends.
 * - Mobile networks often show the city of the operator's hub (e.g. a Jio
 *   user in Lucknow may show as Lucknow or as a nearby big city): treat the
 *   city as a rough guide, the state and country as reliable enough.
 */
const BATCH_EVERY_MS = Number(process.env.GEO_BATCH_MS) || 2 * 60 * 1000;
const MAX_QUEUE = 5000;
const queue = new Map(); // page view id → internet address (in memory only)
let timer = null;
let running = false;

const PRIVATE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd|fe80|::ffff:127\.)/i;

/** Remember to look up where this page view came from. */
function queueLocation(viewId, ip) {
  const address = String(ip || "").replace(/^::ffff:/, "");
  if (!viewId || !address || PRIVATE.test(address) || queue.size >= MAX_QUEUE) return;
  queue.set(String(viewId), address);
  if (!timer) {
    timer = setTimeout(runBatch, BATCH_EVERY_MS);
    timer.unref?.();
  }
}

function lookUp(pairs) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "geoWorker.js"), { workerData: pairs });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => code !== 0 && reject(new Error(`location lookup stopped (${code})`)));
  });
}

async function runBatch() {
  timer = null;
  if (running || !queue.size) return;
  running = true;
  const pairs = [...queue.entries()];
  queue.clear();
  try {
    const results = await lookUp(pairs);
    const ops = results
      .filter(([, place]) => place && place.country)
      .map(([id, place]) => ({ updateOne: { filter: { _id: id }, update: { $set: place } } }));
    if (ops.length) await PageView.bulkWrite(ops, { ordered: false });
  } catch (error) {
    console.error("Visitor locations not saved:", error.message);
  } finally {
    running = false;
    if (queue.size && !timer) {
      timer = setTimeout(runBatch, BATCH_EVERY_MS);
      timer.unref?.();
    }
  }
}

// Indian states and union territories (codes the table uses) → names.
const INDIA_STATES = {
  AN: "Andaman and Nicobar", AP: "Andhra Pradesh", AR: "Arunachal Pradesh", AS: "Assam", BR: "Bihar",
  CH: "Chandigarh", CT: "Chhattisgarh", CG: "Chhattisgarh", DN: "Dadra and Nagar Haveli and Daman and Diu",
  DD: "Dadra and Nagar Haveli and Daman and Diu", DH: "Dadra and Nagar Haveli and Daman and Diu", DL: "Delhi",
  GA: "Goa", GJ: "Gujarat", HR: "Haryana", HP: "Himachal Pradesh", JK: "Jammu and Kashmir", JH: "Jharkhand",
  KA: "Karnataka", KL: "Kerala", LA: "Ladakh", LD: "Lakshadweep", MP: "Madhya Pradesh", MH: "Maharashtra",
  MN: "Manipur", ML: "Meghalaya", MZ: "Mizoram", NL: "Nagaland", OR: "Odisha", OD: "Odisha", PY: "Puducherry",
  PB: "Punjab", RJ: "Rajasthan", SK: "Sikkim", TN: "Tamil Nadu", TG: "Telangana", TS: "Telangana",
  TR: "Tripura", UP: "Uttar Pradesh", UT: "Uttarakhand", UK: "Uttarakhand", WB: "West Bengal",
};

function regionName(country, region) {
  if (!region) return "";
  return country === "IN" ? INDIA_STATES[region] || region : region;
}

module.exports = { queueLocation, runBatch, lookUp, regionName, INDIA_STATES };
