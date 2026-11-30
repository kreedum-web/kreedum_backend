// Contact details edited in the admin. Run with: npm test
const test = require("node:test");
const assert = require("node:assert/strict");
const SiteSetting = require("../src/models/SiteSetting");
const contact = require("../src/services/contactSettingsService");
const { phoneDigits, clean, withLinks } = contact;

const valid = { phone: "075700 02458", email: " Sales@Kreedum.com ", address: "Krishna Plaza, Lucknow" };

test("phone numbers in any usual form", () => {
  for (const p of ["+91 75700 02458", "7570002458", "07570002458", "91-75700-02458"]) assert.equal(phoneDigits(p), "917570002458");
});

test("checks what's typed", () => {
  const c = clean({ ...valid, stores: [{ name: "Sports Line", phone: "80819 79754" }, { name: "", address: "", phone: "" }], social: { instagram: "https://instagram.com/k" } });
  assert.equal(c.email, "sales@kreedum.com");
  assert.equal(c.stores.length, 1, "empty store row dropped");
  assert.equal(c.social.facebook, "", "a social link can be left empty (hidden on the site)");
  assert.throws(() => clean({ ...valid, email: "nope" }), /valid email/);
  assert.throws(() => clean({ ...valid, phone: "12345" }), /doesn't look like a phone/);
  assert.throws(() => clean({ ...valid, phone: "" }), /Enter the phone/);
  assert.throws(() => clean({ ...valid, social: { x: "x.com/kreedum" } }), /https:\/\//);
  assert.throws(() => clean({ ...valid, stores: [{ phone: "7570002458" }] }), /Give store 1 a name/);
});

test("the website gets ready-to-use links", () => {
  const c = withLinks(clean({ ...valid, whatsapp: "" , stores: [{ name: "A", address: "Aminabad, Lucknow", phone: "8081979754" }] }));
  assert.equal(c.phoneTel, "+917570002458");
  assert.equal(c.whatsappNumber, "917570002458", "no WhatsApp number: the phone");
  assert.match(c.mapsUrl, /query=Krishna%20Plaza/);
  assert.equal(c.stores[0].phoneTel, "+918081979754");
});

test("until saved, the details the website always had", async (t) => {
  t.mock.method(SiteSetting, "findOne", () => ({ lean: async () => null }));
  const c = await contact.forWebsite();
  assert.equal(c.phone, "+91 75700 02458");
  assert.equal(c.whatsappNumber, "917570002458");
  assert.equal(c.stores.length, 2);
});
