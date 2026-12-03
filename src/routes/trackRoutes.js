const express = require("express");
const router = express.Router();

const rateLimit = require("../middleware/rateLimit");
const { recordView, recordTime } = require("../services/trackingService");

/**
 * @swagger
 * /api/v1/track:
 *   post:
 *     summary: Count one page view on the store (for the admin Traffic page)
 *     tags: [Site]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               visitorId: { type: string, example: "k7f3a9c2e1b04d6f" }
 *               path: { type: string, example: "/category/gym-equipment" }
 *               referrer: { type: string, example: "https://www.google.com/" }
 *     responses:
 *       204:
 *         description: Counted (or quietly ignored).
 */
router.post(
  "/",
  rateLimit({ name: "track", max: 120, minutes: 1, message: "Too many requests." }),
  async (req, res) => {
    let id = null;
    try {
      id = await recordView(req.body || {}, { userAgent: req.get("user-agent") || "", ip: req.ip });
    } catch (error) {
      console.error("Page view not saved:", error.message);
    }
    // Always "fine": the website never waits on or reacts to tracking. The
    // id lets it send the time spent on the page afterwards.
    res.status(200).json({ id });
  }
);

/**
 * Time spent on a page: { id, visitorId, ms }. Sent with
 * navigator.sendBeacon as plain text (works while the tab is closing).
 */
router.post(
  "/time",
  express.text({ type: "*/*", limit: "2kb" }),
  rateLimit({ name: "track-time", max: 240, minutes: 1, message: "Too many requests." }),
  async (req, res) => {
    try {
      const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
      await recordTime(body);
    } catch {
      // bad body or database hiccup: ignore, tracking only
    }
    res.status(204).end();
  }
);

module.exports = router;
