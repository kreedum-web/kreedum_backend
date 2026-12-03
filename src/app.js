const swaggerUI = require("swagger-ui-express");
const swaggerSpec = require("./config/swagger");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const compression = require("compression");
const morgan = require("morgan");
const { forgetAll } = require("./utils/memoCache");
const { clearCache: clearHomeSections } = require("./services/homeSectionsService");

// Routes
const productRoutes = require("./routes/productRoutes");
const categoryRoutes = require("./routes/categoryRoutes");
const brandRoutes = require("./routes/brandRoutes");
const searchRoutes = require("./routes/searchRoutes");
const homepageRoutes = require("./routes/homepageRoutes");
const siteRoutes = require("./routes/siteRoutes");
const authRoutes = require("./routes/authRoutes");
const wishlistRoutes = require("./routes/wishlistRoutes");
const cartRoutes = require("./routes/cartRoutes");
const addressRoutes = require("./routes/addressRoutes");
const orderRoutes = require("./routes/orderRoutes");
const savedAddressRoutes = require("./routes/savedAddressRoutes");
const profileRoutes = require("./routes/profileRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const enquiryRoutes = require("./routes/enquiryRoutes");
const adminRoutes = require("./routes/adminRoutes");
const trackRoutes = require("./routes/trackRoutes");

const app = express();

// ===============================
// Global Middleware
// ===============================

// Render puts one proxy in front of the app: trust it so req.ip is the
// visitor's address (used by the sign-in rate limits).
app.set("trust proxy", 1);

app.use(cors());

app.use(helmet());

app.use(compression());

app.use(
  express.json({
    limit: "10mb",
    // Keep the exact text too: Cashfree's webhook signature is checked on it.
    verify: (req, res, buffer) => {
      if (req.originalUrl.startsWith("/api/v1/payments/cashfree/webhook")) req.rawBody = buffer.toString("utf8");
    },
  })
);

app.use(express.urlencoded({ extended: true }));

// Request log (what PM2 logs shows). Requests that repeat all day by design
// and went fine are left out, so the log shows what matters: the admin's
// new-order check (every 15 s while the dashboard is open), page-view
// counting, search suggestions while typing and the health check. Errors
// (status 400+) and anything slower than 1 second are always shown.
// LOG_REQUESTS=all in .env shows every request again.
const QUIET = [/^\/api\/v1\/admin\/notifications(\?|$)/, /^\/api\/v1\/track(\/time)?(\?|$)/, /^\/api\/v1\/search\/suggestions(\?|$)/, /^\/health(\?|$)/];
app.use(
  morgan("dev", {
    skip: (req, res) => {
      if (process.env.LOG_REQUESTS === "all") return false;
      if (res.statusCode >= 400) return false;
      const ms = Number(morgan["response-time"](req, res));
      if (ms > 1000) return false;
      return QUIET.some((pattern) => pattern.test(req.originalUrl));
    },
  })
);

// Any change made in the admin (add, edit, hide, delete…): forget the saved
// website answers (menu, brands, homepage), so the change shows at once.
app.use("/api/v1/admin", (req, res, next) => {
  if (req.method !== "GET") {
    res.on("finish", () => {
      if (res.statusCode < 400) {
        forgetAll();
        clearHomeSections();
      }
    });
  }
  next();
});

// ===============================
// Health Check
// ===============================

app.get("/health", (req, res) => {
  res.json({
    success: true,
    service: "Kreedum API",
    version: "8.1.0",
    status: "running",
  });
});

app.use(
  "/api/docs",
  swaggerUI.serve,
   swaggerUI.setup(swaggerSpec, {
    explorer: true,
    customSiteTitle: "Kreedum Sports API Documentation",
    customfavIcon:
      "https://kreedum.com/favicon.ico",
    customCss: `
      .swagger-ui .topbar {
        background-color: #0057B8;
      }

      .swagger-ui .topbar-wrapper img {
        display:none;
      }

      .swagger-ui .topbar-wrapper::after{
        content:"KREEDUM SPORTS API";
        color:white;
        font-size:24px;
        font-weight:bold;
      }
    `,
  })
);


// ===============================
// API Routes
// ===============================

app.use("/api/v1/products", productRoutes);
app.use("/api/v1/categories", categoryRoutes);
app.use("/api/v1/brands", brandRoutes);
app.use("/api/v1/search", searchRoutes);
app.use("/api/v1/homepage", homepageRoutes);
app.use("/api/v1/site", siteRoutes);
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/wishlist", wishlistRoutes);
app.use("/api/v1/cart", cartRoutes);
app.use("/api/v1/address", addressRoutes);
app.use("/api/v1/orders", orderRoutes);
app.use("/api/v1/addresses", savedAddressRoutes)
app.use("/api/v1/profile", profileRoutes);
app.use("/api/v1/payments", paymentRoutes);
app.use("/api/v1/enquiries", enquiryRoutes);
app.use("/api/v1/track", trackRoutes);
app.use("/api/v1/admin", adminRoutes);

// ===============================
// 404 Handler
// ===============================

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "API route not found.",
  });
});

// ===============================
// Global Error Handler
// ===============================

app.use((err, req, res, next) => {
  console.error("API Error:", err);

  res.status(err.statusCode || 500).json({
    success: false,
    message: err.message || "Internal Server Error",
  });
});

module.exports = app;