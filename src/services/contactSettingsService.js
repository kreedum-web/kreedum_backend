const validator = require("validator");
const SiteSetting = require("../models/SiteSetting");
const HttpError = require("../utils/httpError");
const DEFAULTS = require("../data/defaultContact");

/**
 * The store's contact details (Website content › Contact details in the
 * admin): phone, WhatsApp, email, address, hours, stores, social links.
 * The website reads them from GET /site (contact).
 */
const KEY = "contact";
const SOCIAL = ["facebook", "instagram", "linkedin", "x", "youtube"];
const MAX_STORES = 6;

const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
// Keeps line breaks (opening hours on 2 lines).
const lines = (v, max) =>
  String(v ?? "").split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 4).join("\n").slice(0, max);

/** "+91 75700 02458", "07570002458", "7570002458" → "917570002458" (digits with country code). */
function phoneDigits(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  return digits;
}

function checkPhone(value, label, { required = false } = {}) {
  const shown = text(value, 30);
  if (!shown) {
    if (required) throw new HttpError(400, `Enter the ${label}.`);
    return "";
  }
  const digits = phoneDigits(shown);
  if (digits.length < 11 || digits.length > 13) throw new HttpError(400, `The ${label} "${shown}" doesn't look like a phone number.`);
  return shown;
}

function checkUrl(value, label) {
  const url = text(value, 500);
  if (!url) return "";
  if (!validator.isURL(url, { protocols: ["http", "https"], require_protocol: true })) {
    throw new HttpError(400, `${label}: enter a full web address starting with https://`);
  }
  return url;
}

const mapsFor = (address) =>
  address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}` : "";

/** Adds the forms the website needs: tel: and WhatsApp numbers. */
function withLinks(contact) {
  return {
    ...contact,
    phoneTel: contact.phone ? `+${phoneDigits(contact.phone)}` : "",
    whatsappNumber: phoneDigits(contact.whatsapp || contact.phone),
    mapsUrl: contact.mapsUrl || mapsFor(contact.address),
    stores: (contact.stores || []).map((s) => ({
      ...s,
      phoneTel: s.phone ? `+${phoneDigits(s.phone)}` : "",
      mapsUrl: s.mapsUrl || mapsFor(s.address),
    })),
  };
}

function clean(body = {}) {
  const email = text(body.email, 120).toLowerCase();
  if (!email || !validator.isEmail(email)) throw new HttpError(400, "Enter a valid email address.");
  const address = text(body.address, 300);
  const stores = (Array.isArray(body.stores) ? body.stores : [])
    .map((s, i) => {
      const store = {
        name: text(s?.name, 100),
        category: text(s?.category, 150),
        address: text(s?.address, 300),
        phone: checkPhone(s?.phone, `phone of store ${i + 1}`),
        hours: lines(s?.hours, 200),
        mapsUrl: checkUrl(s?.mapsUrl, `Map link of store ${i + 1}`),
      };
      if (!store.name && !store.address && !store.phone) return null; // empty row
      if (!store.name) throw new HttpError(400, `Give store ${i + 1} a name.`);
      return store;
    })
    .filter(Boolean);
  if (stores.length > MAX_STORES) throw new HttpError(400, `Up to ${MAX_STORES} stores.`);

  return {
    phone: checkPhone(body.phone, "phone number", { required: true }),
    whatsapp: checkPhone(body.whatsapp, "WhatsApp number"),
    email,
    address,
    mapsUrl: checkUrl(body.mapsUrl, "Map link"),
    hours: text(body.hours, 120),
    stores,
    social: Object.fromEntries(SOCIAL.map((k) => [k, checkUrl(body.social?.[k], `${k} link`)])),
  };
}

class ContactSettingsService {
  /** Saved details, or the ones the website always had. */
  async get() {
    const saved = await SiteSetting.findOne({ key: KEY }).lean();
    const value = saved?.value && Object.keys(saved.value).length ? saved.value : DEFAULTS;
    return { ...DEFAULTS, ...value, social: { ...DEFAULTS.social, ...(value.social || {}) } };
  }

  /** For the website (GET /site). */
  async forWebsite() {
    return withLinks(await this.get());
  }

  /** For the admin: the details, whether they were ever saved, and when. */
  async forAdmin() {
    const saved = await SiteSetting.findOne({ key: KEY }).lean();
    return { ...(await this.get()), saved: Boolean(saved), updatedAt: saved?.updatedAt || null, updatedBy: saved?.updatedBy || "" };
  }

  async save(body, adminEmail = "") {
    const value = clean(body);
    await SiteSetting.updateOne({ key: KEY }, { $set: { value, updatedBy: adminEmail } }, { upsert: true });
    return this.forAdmin();
  }
}

module.exports = new ContactSettingsService();
module.exports.phoneDigits = phoneDigits;
module.exports.clean = clean;
module.exports.withLinks = withLinks;
