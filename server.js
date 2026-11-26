require("./src/config/bootstrap");

require("dotenv").config();
const app = require("./src/app");
const connectDatabase = require("./src/config/database");
const ensureCartIndexes = require("./src/utils/ensureCartIndexes");
const ensureUserIndexes = require("./src/utils/ensureUserIndexes");
const { phoneProvider } = require("./src/utils/phoneAuth");
const { cashfreeConfig } = require("./src/utils/cashfree");
const { expireUnpaidOrders } = require("./src/services/paymentService");
const { transportName } = require("./src/utils/mailer");

const PORT = process.env.PORT || 5000;

// console.log(":", process.env.MONGODB_URI);

// Right after a restart, prepare the answers every visitor needs (menu,
// brands, homepage), so the first visitor doesn't wait for them.
function warmUp() {
  const started = Date.now();
  Promise.all([
    require("./src/services/categoryService").getCategoryTree(),
    require("./src/services/brandService").getAllBrands(),
    require("./src/services/homepageService").getHomepageData(),
  ])
    .then(() => console.log(`🔥 Website menu, brands and homepage ready (${Date.now() - started} ms)`))
    .catch((error) => console.warn("Warm-up skipped:", error.message));
}

async function startServer() {
  await connectDatabase();
  await ensureCartIndexes();
  await ensureUserIndexes();

  // Every 10 minutes: cancel online orders that weren't paid within the hour.
  setInterval(() => {
    expireUnpaidOrders().catch((error) => console.error("Expiring unpaid orders failed:", error.message));
  }, 10 * 60 * 1000).unref();

  app.listen(PORT, () => {
    console.log(`🚀 Kreedum API running on port ${PORT}`);
    warmUp();
    // Which way emails go out (see src/utils/mailer.js).
    const mail = transportName();
    console.log(
      mail === "log"
        ? "📧 Email: not configured — codes and order emails are only printed here"
        : `📧 Email: ${mail}`
    );
    // Phone sign-in (see src/utils/phoneAuth.js).
    const phone = phoneProvider();
    console.log(phone ? `📱 Phone sign-in: ${phone}` : "📱 Phone sign-in: off (no Firebase or SMS settings)");
    // Online payments (src/utils/cashfree.js).
    const payments = cashfreeConfig();
    console.log(
      payments
        ? `💳 Online payments: Cashfree ${payments.mode}${payments.mode === "sandbox" ? " (test money)" : " (REAL money)"}`
        : "💳 Online payments: off (no Cashfree keys), cash on delivery only"
    );
  });
}

startServer();