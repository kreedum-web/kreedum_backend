/**
 * Runs in its own short-lived thread (see visitorLocation.js): loads the
 * location table (~150 MB), looks up a batch of internet addresses, sends
 * back only country / state / city, and ends, giving the memory back.
 */
const { parentPort, workerData } = require("worker_threads");
const geoip = require("geoip-lite");

const results = (workerData || []).map(([id, ip]) => {
  const found = geoip.lookup(ip);
  return [id, found ? { country: found.country || "", region: found.region || "", city: found.city || "" } : null];
});
parentPort.postMessage(results);
