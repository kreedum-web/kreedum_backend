/**
 * A small in-memory cache for website answers that are the same for every
 * visitor (menu categories, brands, homepage).
 *
 *   const tree = await remember("categories:tree", 2 * 60 * 1000, () => buildTree());
 *
 * - The first visitor after the time runs out waits for the database; the
 *   others get the saved answer instantly.
 * - When many visitors ask at the same moment, the database is asked once
 *   and they all wait for that one answer.
 * - forgetAll() empties it: done after any change made in the admin
 *   (src/app.js), so edits show on the website straight away.
 */
const entries = new Map(); // key → { at, ms, value } or { pending }

async function remember(key, ms, compute) {
  const hit = entries.get(key);
  if (hit?.pending) return hit.pending;
  if (hit && Date.now() - hit.at < hit.ms) return hit.value;

  const pending = Promise.resolve()
    .then(compute)
    .then((value) => {
      if (entries.get(key)?.pending === pending) entries.set(key, { at: Date.now(), ms, value });
      return value;
    })
    .catch((error) => {
      if (entries.get(key)?.pending === pending) entries.delete(key);
      throw error;
    });
  entries.set(key, { pending });
  return pending;
}

function forgetAll() {
  entries.clear();
}

module.exports = { remember, forgetAll };
