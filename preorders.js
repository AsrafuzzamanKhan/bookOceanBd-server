// Pre-order requests, quotes and settings.
//
// Flow: customer sends a request > admin sends a quote > customer accepts
// (with the rules) or declines > admin confirms > ordered > arrived >
// delivered. Payment code (bKash advance) lives in its own module so a
// payment gateway can replace manual checking later.
//
// Security rules followed throughout:
// - every /admin route uses verifyJWT + verifyAdmin (role read from the DB);
// - a customer reaches a pre-order only through their login email or a
//   short-lived pass earned with the pre-order number + phone;
// - every price, total and advance is calculated here, never taken from
//   the browser; the advance is always 20-50% of the book price (the
//   admin picks the percentage in each quote, the server checks it);
// - phone numbers and addresses never go into URLs or logs (search uses
//   a POST body; rate-limit keys are hashed).
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { ObjectId } = require("mongodb");
const { buildRules } = require("./preorderRules");
const { createPayments, paymentView } = require("./preorderPayments");
const { registerBackInStock } = require("./backInStock");
const mailer = require("./mailer");

// ---------- statuses ----------
const STATUSES = [
  "requested", "quoted", "accepted", "confirmed", "ordered", "arrived",
  "out_for_delivery", "delivered", "not_available", "declined", "expired", "cancelled",
];
const PAYMENT_STATUSES = [
  "not_required", "awaiting_payment", "under_review", "paid", "underpaid",
  "overpaid", "rejected", "expired", "refund_due", "refunded",
];
// every allowed change; anything else is refused
const TRANSITIONS = {
  requested: ["quoted", "not_available", "cancelled"],
  quoted: ["quoted", "accepted", "declined", "expired", "not_available", "cancelled"],
  expired: ["quoted", "not_available", "cancelled"],
  declined: ["quoted"],
  accepted: ["confirmed", "cancelled", "not_available"],
  confirmed: ["ordered", "cancelled", "not_available"],
  ordered: ["arrived", "not_available", "cancelled"],
  arrived: ["out_for_delivery"],
  out_for_delivery: ["delivered", "arrived"],
  delivered: [],
  not_available: [],
  cancelled: [],
};
// status changes an admin may make from the admin page (quote, accept and
// decline have their own routes)
const ADMIN_STATUS_TARGETS = ["confirmed", "ordered", "arrived", "out_for_delivery", "delivered", "not_available", "cancelled"];
// a note for the customer is required for these
const NOTE_REQUIRED = ["not_available", "cancelled"];
// customers cancel online, free, until the pre-order is confirmed (with an
// advance: once it is paid). After that: no cancel, exchange or switch,
// except the late rule below, "not available" and damaged/wrong returns.
const CUSTOMER_CANCELLABLE = ["requested", "quoted", "accepted"];
// rule 9: more than 14 days past the latest estimated date -> free cancel
const LATE_CANCEL_DAYS = 14;
const REFUND_DAYS = 10;
// payments that mean money was received and must be returned on cancel
const MONEY_RECEIVED = ["paid", "underpaid", "overpaid"];
const canMove = (from, to) => (TRANSITIONS[from] || []).includes(to);
const STATUS_TITLE = {
  confirmed: "confirmed", ordered: "ordered", arrived: "arrived in Bangladesh",
  out_for_delivery: "out for delivery", delivered: "delivered", not_available: "not available", cancelled: "cancelled",
};

// ---------- settings ----------
// owner's rule: an advance of 20-50% of the book price, by bKash or Nagad.
// The admin picks the exact % in each quote; the server never allows
// anything outside this range.
const ADVANCE_PERCENT_MIN = 20;
const ADVANCE_PERCENT_MAX = 50;
const clampAdvance = (v) => Math.min(Math.max(Number(v) || 0, ADVANCE_PERCENT_MIN), ADVANCE_PERCENT_MAX);
const DEFAULT_SETTINGS = {
  arrivalMinWeeks: 2, // owner's answer: usually 2-4 weeks
  arrivalMaxWeeks: 4,
  quoteValidDays: 3,
  advanceEnabled: true, // owner: customers pay the advance by bKash/Nagad on the site
  advancePercent: 20, // the starting value in each quote
  bkashNumber: "01601121746", // personal account, "Send Money"
  bkashAccountType: "personal",
  nagadNumber: "01601121746", // personal account, "Send Money"
  paymentTimeLimitHours: 24,
  paymentCheckingTime: "Any time",
  // pre-order requests one customer (phone or account) may send per day,
  // counted from midnight Bangladesh time. Customers with a delivered order
  // have no limit.
  maxRequestsPerDay: 5,
  // added to an advance paid by bKash/Nagad, to cover the shop's cash-out
  // fee (owner's rule: a round amount by the size of the payment). It is
  // not taken off the order total.
  cashOutChargeUnder500: 0, // payments under ৳500
  cashOutCharge500: 10, // ৳500 to ৳999
  cashOutCharge1000: 20, // ৳1,000 and more
};
const BKASH_ACCOUNT_TYPES = ["personal", "personal_retail", "merchant"];

// ---------- small helpers ----------
const FORMATS = ["paperback", "hardcover", "any"];
const AREAS = ["dhaka", "outside"];
const NUMBER_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
const newPreorderNumber = () => {
  let s = "PO-";
  for (let i = 0; i < 8; i++) s += NUMBER_ALPHABET[crypto.randomInt(NUMBER_ALPHABET.length)];
  return s;
};
const NUMBER_RE = /^PO-[A-HJ-NP-Z2-9]{8}$/;

// same rules as the checkout form: +880 / 880 / 00880 become a leading 0
const normalizeBdPhone = (raw) => {
  if (typeof raw !== "string") return "";
  let p = raw.replace(/[\s\-().]/g, "");
  if (p.startsWith("+880")) p = "0" + p.slice(4);
  else if (p.startsWith("00880")) p = "0" + p.slice(5);
  else if (p.startsWith("880")) p = "0" + p.slice(3);
  return p;
};
const BD_PHONE_RE = /^01[3-9]\d{8}$/;

const AMAZON_HOST_RE = /(^|\.)amazon\.(com|in|co\.uk|ca|de|fr|it|es|nl|se|pl|ae|sa|sg|eg|co\.jp|com\.au|com\.mx|com\.br|com\.tr|com\.be)$/i;
const SHORT_AMAZON_HOSTS = ["amzn.to", "amzn.eu", "amzn.in", "a.co"];
const URL_IN_TEXT_RE = /(https?:\/\/|www\.)\S+/i;
// Returns { ok, amazonUrl } - the link is stored as text only; the server
// never opens it or scrapes Amazon.
const checkBookText = (text) => {
  const match = text.match(URL_IN_TEXT_RE);
  if (!match) return { ok: true, amazonUrl: "" };
  let url;
  try {
    url = new URL(match[0].startsWith("www.") ? `https://${match[0]}` : match[0]);
  } catch {
    return { ok: false };
  }
  const host = url.hostname.toLowerCase();
  const isAmazon = AMAZON_HOST_RE.test(host) || SHORT_AMAZON_HOSTS.includes(host);
  if (!isAmazon || !["http:", "https:"].includes(url.protocol)) return { ok: false };
  return { ok: true, amazonUrl: url.toString().slice(0, 500) };
};

const cleanText = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const cleanMultiline = (v, max) => (typeof v === "string" ? v.replace(/\r/g, "").trim().slice(0, max) : "");
const toInt = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
const isWholeIn = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const hashKey = (value) => crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 32);
const clientIp = (req) => (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").toString().split(",")[0].trim();
const parseDate = (v) => {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const DAY = 24 * 60 * 60 * 1000;

// All money is whole taka. The advance is rounded DOWN so it can never go
// over the chosen percentage (always 20-50%).
function calculateQuote({ unitPrice, quantity, deliveryCharge, advanceEnabled, advancePercent }) {
  const percent = advanceEnabled ? clampAdvance(advancePercent) : 0;
  const subtotal = unitPrice * quantity;
  const total = subtotal + deliveryCharge;
  const advance = Math.floor((subtotal * percent) / 100);
  return { unitPrice, quantity, subtotal, deliveryCharge, total, advancePercent: percent, advance, dueOnDelivery: total - advance };
}

// Requests for the same book: the catalogue book, else the Amazon ASIN,
// else the title with case, spaces and punctuation ignored.
const ASIN_RE = /\/(?:dp|gp\/product|gp\/aw\/d|d)\/([A-Z0-9]{10})(?=[/?#]|$)/i;
function groupKey(request) {
  if (request.bookRef?.id) return `book:${request.bookRef.id}`;
  const asin = request.amazonUrl && (request.amazonUrl.match(ASIN_RE) || [])[1];
  if (asin) return `asin:${asin.toUpperCase()}`;
  const text = String(request.bookText || "").toLowerCase().replace(/^(the|a|an)\s+/, "").replace(/[^a-z0-9\u0980-\u09ff]+/g, "");
  return `text:${text}`;
}
const groupTitle = (request) => request.bookRef?.name || (String(request.bookText || "").startsWith("http") ? "Amazon link" : request.bookText);

// midnight today in Bangladesh (UTC+6, no daylight saving)
const BD_OFFSET = 6 * 60 * 60 * 1000;
const startOfDayBD = (now = Date.now()) => new Date(Math.floor((now + BD_OFFSET) / 86400000) * 86400000 - BD_OFFSET);

// latest estimated arrival the customer was told (a delay replaces it)
const latestArrival = (p) => p.delay?.arrivalTo || p.accepted?.arrivalTo || p.quote?.arrivalTo || null;
// may the customer cancel online right now?
function customerCancel(p, now = new Date()) {
  // once the advance is paid the order is locked, even before an admin
  // presses "Confirm"
  if (CUSTOMER_CANCELLABLE.includes(p.status) && !MONEY_RECEIVED.includes(p.paymentStatus) && p.paymentStatus !== "under_review") return { allowed: true, reason: "free" };
  const latest = ["accepted", "confirmed", "ordered"].includes(p.status) && latestArrival(p);
  if (latest && now > new Date(new Date(latest).getTime() + LATE_CANCEL_DAYS * DAY)) return { allowed: true, reason: "late" };
  return { allowed: false };
}
// payment fields to set when a pre-order stops (cancelled / not available)
function paymentOnStop(p, now) {
  // a payment still being checked may be real money, so it is treated as
  // received: the admin checks it and refunds it
  if (MONEY_RECEIVED.includes(p.paymentStatus) || p.paymentStatus === "under_review") {
    return { paymentStatus: "refund_due", refund: { dueBy: new Date(now.getTime() + REFUND_DAYS * DAY), amount: null, trxId: null, refundedAt: null } };
  }
  if (["awaiting_payment", "expired", "rejected"].includes(p.paymentStatus)) return { paymentStatus: "not_required" };
  return {};
}

function registerPreorderRoutes(app, deps) {
  const {
    db, verifyJWT, verifyAdmin, usersCollection, ordersCollection, booksCollection,
    rateLimitsCollection, createNotification, notifyAdmins,
  } = deps;
  const preorders = db.collection("preorders");
  const settingsCollection = db.collection("preorderSettings");
  const settingsHistory = db.collection("preorderSettingsHistory");
  const PASS_SECRET = process.env.ACCESS_TOKEN_SECRET;
  // advance payments live in their own module (see preorderPayments.js)
  const pay = createPayments({ db, preorders });
  const bookDrafts = db.collection("bookDrafts");

  // Indexes. The unique one on `number` makes guessing collisions impossible
  // to store twice; the others keep the lists fast.
  Promise.all([
    preorders.createIndex({ number: 1 }, { unique: true }),
    preorders.createIndex({ "customer.email": 1, createdAt: -1 }),
    preorders.createIndex({ status: 1, createdAt: -1 }),
    preorders.createIndex({ "customer.phone": 1, status: 1 }),
    settingsHistory.createIndex({ changedAt: -1 }),
    bookDrafts.createIndex({ status: 1, createdAt: -1 }),
  ]).catch((err) => console.error("Failed to create pre-order indexes:", err));

  // Rate limit stored in MongoDB (each Vercel instance has its own memory).
  // Rows expire with the existing TTL index on emailRateLimits. The key is
  // hashed so phone numbers are not stored there.
  const isRateLimited = async (kind, key, req, { perKey, perIp }) => {
    const ip = clientIp(req);
    const hashed = hashKey(key);
    const since = new Date(Date.now() - 60 * 60 * 1000);
    const [byKey, byIp] = await Promise.all([
      rateLimitsCollection.countDocuments({ kind, email: hashed, createdAt: { $gt: since } }),
      rateLimitsCollection.countDocuments({ kind, ip, createdAt: { $gt: since } }),
    ]);
    if (byKey >= perKey || byIp >= perIp) return true;
    await rateLimitsCollection.insertOne({ kind, email: hashed, ip, createdAt: new Date() });
    return false;
  };

  const getSettings = async () => {
    const doc = await settingsCollection.findOne({ _id: "current" });
    const s = { ...DEFAULT_SETTINGS, ...(doc || {}) };
    delete s._id;
    s.advancePercent = clampAdvance(s.advancePercent);
    return s;
  };

  // A quote past its expiry date can no longer be accepted. Expiry is
  // applied whenever pre-orders are read, so no background job is needed.
  const expireOldQuotes = async (filter = {}) => {
    const now = new Date();
    const stale = await preorders.find({ ...filter, status: "quoted", "quote.expiresAt": { $lte: now } }, { projection: { _id: 1 } }).toArray();
    if (!stale.length) return;
    await preorders.updateMany(
      { _id: { $in: stale.map((p) => p._id) }, status: "quoted", "quote.expiresAt": { $lte: now } },
      {
        $set: { status: "expired", updatedAt: now },
        $push: { history: { from: "quoted", to: "expired", at: now, by: "system", note: "Quote expired" } },
      }
    );
  };

  // Optional login: a valid app JWT links the request to the account.
  // Anything else (no header, "Bearer null", expired) means guest.
  const optionalEmail = (req) => {
    const token = (req.headers.authorization || "").split(" ")[1];
    if (!token || token === "null" || token === "undefined") return null;
    try {
      const decoded = jwt.verify(token, PASS_SECRET);
      return typeof decoded?.email === "string" ? decoded.email.toLowerCase() : null;
    } catch {
      return null;
    }
  };

  // Is this request allowed to see/act on this pre-order?
  // 1) logged-in owner (email on the pre-order), or
  // 2) a pass header earned with number + phone (POST /preorders/access).
  const canAccess = (req, preorder) => {
    const pass = req.headers["x-preorder-pass"];
    if (typeof pass === "string" && pass) {
      try {
        const decoded = jwt.verify(pass, PASS_SECRET);
        if (decoded?.kind === "preorder-pass" && decoded.number === preorder.number) return "guest";
      } catch {
        // fall through to the login check
      }
    }
    const email = optionalEmail(req);
    if (email && preorder.customer?.email && preorder.customer.email === email) return email;
    return null;
  };

  // What a customer may see. Admin notes and internal history details are
  // left out.
  const customerView = (p, settings) => ({
    number: p.number,
    status: p.status,
    paymentStatus: p.paymentStatus,
    createdAt: p.createdAt,
    request: p.request,
    customer: {
      name: p.customer.name,
      phone: p.customer.phone,
      area: p.customer.area,
      address: p.customer.address || "",
      hasAddress: !!p.customer.address,
    },
    quote: p.quote
      ? {
          version: p.quote.version,
          ...p.quote.amounts,
          edition: p.quote.edition,
          format: p.quote.format,
          arrivalFrom: p.quote.arrivalFrom,
          arrivalTo: p.quote.arrivalTo,
          expiresAt: p.quote.expiresAt,
          note: p.quote.note,
          sentAt: p.quote.sentAt,
        }
      : null,
    accepted: p.accepted || null,
    declineReason: p.declineReason || "",
    // status notes are written for the customer; private notes live in adminNotes
    timeline: (p.history || []).map((h) => ({ status: h.to, at: h.at, note: h.note || "" })),
    delay: p.delay ? { arrivalFrom: p.delay.arrivalFrom, arrivalTo: p.delay.arrivalTo, note: p.delay.note, at: p.delay.at } : null,
    canCancel: customerCancel(p).allowed,
    cancelReason: customerCancel(p).reason || null,
    refundDueBy: p.paymentStatus === "refund_due" ? p.refund?.dueBy || null : null,
    refund: p.paymentStatus === "refunded" && p.refund ? { amount: p.refund.amount, method: p.refund.method, refundedAt: p.refund.refundedAt } : null,
    payment: paymentView(p, settings),
    rules: buildRules(p.quote?.amounts
      ? { quoteValidDays: settings.quoteValidDays, advanceEnabled: p.quote.amounts.advancePercent > 0, advancePercent: p.quote.amounts.advancePercent }
      : { ...settings, advancePercent: null }),
  });

  const findByNumber = async (number) => {
    if (typeof number !== "string" || !NUMBER_RE.test(number)) return null;
    await expireOldQuotes({ number });
    await pay.expireLatePayments({ number });
    return preorders.findOne({ number });
  };
  const notFound = (res) => res.status(404).send({ error: true, message: "We couldn't find a pre-order with those details." });

  // ================= public / customer routes =================

  // settings the request page needs (never the admin-only ones)
  app.get("/preorders/settings", async (req, res) => {
    const s = await getSettings();
    res.send({
      arrivalMinWeeks: s.arrivalMinWeeks,
      arrivalMaxWeeks: s.arrivalMaxWeeks,
      quoteValidDays: s.quoteValidDays,
      advanceEnabled: s.advanceEnabled,
      advancePercentMin: ADVANCE_PERCENT_MIN,
      advancePercentMax: ADVANCE_PERCENT_MAX,
      rules: buildRules({ ...s, advancePercent: null }),
    });
  });

  // send a request - guests allowed
  app.post("/preorders", async (req, res) => {
    const body = req.body || {};
    // simple spam trap: a hidden field people never see or fill in
    if (typeof body.website === "string" && body.website.trim() !== "") {
      return res.status(400).send({ error: true, message: "Please check the form and try again." });
    }

    const errors = {};
    const bookText = cleanText(body.bookText, 300);
    const author = cleanText(body.author, 120);
    const format = FORMATS.includes(body.format) ? body.format : "any";
    const quantity = toInt(body.quantity ?? 1);
    const name = cleanText(body.name, 80);
    const phone = normalizeBdPhone(body.phone);
    const area = body.area;
    const address = cleanMultiline(body.address, 300);
    const note = cleanMultiline(body.note, 500);

    let amazonUrl = "";
    if (bookText.length < 2) errors.bookText = "Enter the book name or an Amazon link.";
    else {
      const check = checkBookText(bookText);
      if (!check.ok) errors.bookText = "Only Amazon links are accepted. You can also type the book name.";
      else amazonUrl = check.amazonUrl;
    }
    if (!isWholeIn(quantity, 1, 10)) errors.quantity = "Quantity must be between 1 and 10.";
    if (name.length < 2) errors.name = "Enter your name.";
    if (!BD_PHONE_RE.test(phone)) errors.phone = "Enter a Bangladeshi mobile number, e.g. 01712345678.";
    if (!AREAS.includes(area)) errors.area = "Choose a delivery area.";
    if (address && address.length < 10) errors.address = "Enter the full address: house, road, area, thana, district.";
    if (Object.keys(errors).length) return res.status(400).send({ error: true, message: "Please fix the highlighted fields.", errors });

    // spam protection; set above the daily limit so it never blocks first
    if (await isRateLimited("preorder-request", phone, req, { perKey: 6, perIp: 15 })) {
      return res.status(429).send({ error: true, message: "Too many requests. Please try again in an hour, or message us." });
    }

    const email = optionalEmail(req);
    const settings = await getSettings();

    // a daily limit per customer (phone or account), from midnight in Bangladesh
    const who = [{ "customer.phone": phone }, ...(email ? [{ "customer.email": email }] : [])];
    const [delivered, deliveredOrder, today] = await Promise.all([
      preorders.countDocuments({ $or: who, status: "delivered" }),
      ordersCollection.countDocuments({ $or: [{ phone }, ...(email ? [{ email }] : [])], status: "delivered" }),
      preorders.countDocuments({ $or: who, createdAt: { $gte: startOfDayBD() } }),
    ]);
    if (!delivered && !deliveredOrder && today >= settings.maxRequestsPerDay) {
      return res.status(409).send({
        error: true,
        code: "daily_limit",
        message: `You've sent ${today} pre-order requests today, the most for one day. Please try again tomorrow, or message us.`,
      });
    }

    // linked catalogue book (when sent from an out-of-stock book page)
    let bookRef = null;
    if (typeof body.bookId === "string" && ObjectId.isValid(body.bookId)) {
      const book = await booksCollection.findOne({ _id: new ObjectId(body.bookId) }, { projection: { name: 1, author: 1 } });
      if (book) bookRef = { id: String(book._id), name: book.name };
    }

    const now = new Date();
    const doc = {
      status: "requested",
      paymentStatus: "not_required",
      request: { bookText, amazonUrl, author, format, quantity, note, bookRef },
      customer: { name, phone, area, address, email: email || null },
      quote: null,
      quotes: [],
      accepted: null,
      history: [{ from: null, to: "requested", at: now, by: email || "guest", note: "" }],
      adminNotes: [],
      createdAt: now,
      updatedAt: now,
    };
    // retry on the (very unlikely) chance the random number already exists
    for (let attempt = 0; attempt < 5; attempt++) {
      doc.number = newPreorderNumber();
      try {
        const result = await preorders.insertOne(doc);
        notifyAdmins({
          title: "New pre-order request",
          message: `${doc.number}: ${bookText.slice(0, 80)}`,
          type: "admin_preorder_request",
          link: `/dashboard/preorder/?id=${result.insertedId}`,
        });
        // a pass so the person who sent it can open the status page right away
        const pass = jwt.sign({ kind: "preorder-pass", number: doc.number }, PASS_SECRET, { expiresIn: "2h" });
        return res.send({ number: doc.number, pass });
      } catch (err) {
        if (err?.code !== 11000) throw err;
        delete doc._id;
      }
    }
    return res.status(500).send({ error: true, message: "Something went wrong. Please try again." });
  });

  // guest access: pre-order number + phone -> a pass valid for 2 hours
  app.post("/preorders/access", async (req, res) => {
    const number = typeof req.body?.number === "string" ? req.body.number.trim().toUpperCase() : "";
    const phone = normalizeBdPhone(req.body?.phone);
    if (await isRateLimited("preorder-access", number || "none", req, { perKey: 5, perIp: 20 })) {
      return res.status(429).send({ error: true, message: "Too many attempts. Please try again in an hour, or message us." });
    }
    const p = await findByNumber(number);
    if (!p || !BD_PHONE_RE.test(phone) || p.customer.phone !== phone) return notFound(res);
    const pass = jwt.sign({ kind: "preorder-pass", number: p.number }, PASS_SECRET, { expiresIn: "2h" });
    res.send({ pass, number: p.number });
  });

  // logged-in customer's own pre-orders
  app.get("/preorders/mine", verifyJWT, async (req, res) => {
    const email = req.decoded.email.toLowerCase();
    await expireOldQuotes({ "customer.email": email });
    await pay.expireLatePayments({ "customer.email": email });
    const list = await preorders
      .find({ "customer.email": email }, { projection: { number: 1, status: 1, paymentStatus: 1, createdAt: 1, "request.bookText": 1, "request.quantity": 1, "quote.amounts.total": 1, "quote.expiresAt": 1, "accepted.total": 1, delay: 1 } })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();
    res.send(list.map((p) => ({
      number: p.number,
      status: p.status,
      paymentStatus: p.paymentStatus,
      createdAt: p.createdAt,
      bookText: p.request.bookText,
      quantity: p.request.quantity,
      total: p.accepted?.total ?? p.quote?.amounts?.total ?? null,
      quoteExpiresAt: p.quote?.expiresAt ?? null,
      delayed: !!p.delay,
    })));
  });

  app.get("/preorders/:number", async (req, res) => {
    const p = await findByNumber(req.params.number);
    if (!p || !canAccess(req, p)) return notFound(res);
    res.send(customerView(p, await getSettings()));
  });

  // accept the current quote and the rules
  app.post("/preorders/:number/accept", async (req, res) => {
    const p = await findByNumber(req.params.number);
    const actor = p && canAccess(req, p);
    if (!actor) return notFound(res);
    if (req.body?.acceptRules !== true) {
      return res.status(400).send({ error: true, errors: { acceptRules: "Please tick “I accept the pre-order rules”." }, message: "Please accept the pre-order rules." });
    }
    if (p.status === "expired") return res.status(409).send({ error: true, code: "expired", message: "This quote has expired. We'll send you a new one if the book is still available." });
    if (p.status !== "quoted" || !p.quote) return res.status(409).send({ error: true, code: "not_quoted", message: "This pre-order has no quote waiting for you." });
    if (toInt(req.body?.quoteVersion) !== p.quote.version) {
      return res.status(409).send({ error: true, code: "quote_changed", message: "The quote has changed. Please check the new price." });
    }

    // a full address is required before accepting
    let address = p.customer.address || "";
    if (!address) {
      address = cleanMultiline(req.body?.address, 300);
      if (address.length < 10) {
        return res.status(400).send({ error: true, errors: { address: "Enter the full address: house, road, area, thana, district." }, message: "Please add your full address." });
      }
    }

    const now = new Date();
    const acceptSettings = await getSettings();
    const rules = buildRules({ quoteValidDays: acceptSettings.quoteValidDays, advanceEnabled: p.quote.amounts.advancePercent > 0, advancePercent: p.quote.amounts.advancePercent });
    // a snapshot of what was agreed; later quote or setting changes never touch it
    const accepted = {
      quoteVersion: p.quote.version,
      ...p.quote.amounts,
      edition: p.quote.edition,
      format: p.quote.format,
      arrivalFrom: p.quote.arrivalFrom,
      arrivalTo: p.quote.arrivalTo,
      rulesVersion: rules.version,
      acceptedAt: now,
      acceptedBy: actor,
      // the advance is due within the payment time limit (late ones still go to an admin)
      ...(p.quote.amounts.advance > 0 ? { paymentDueBy: new Date(now.getTime() + acceptSettings.paymentTimeLimitHours * 60 * 60 * 1000) } : {}),
    };
    const result = await preorders.findOneAndUpdate(
      // conditions repeated here so two clicks, or a quote that changed or
      // expired a moment ago, can't be accepted twice or by mistake
      { _id: p._id, status: "quoted", "quote.version": p.quote.version, "quote.expiresAt": { $gt: now } },
      {
        $set: {
          status: "accepted",
          paymentStatus: accepted.advance > 0 ? "awaiting_payment" : "not_required",
          accepted,
          "customer.address": address,
          updatedAt: now,
        },
        $push: { history: { from: "quoted", to: "accepted", at: now, by: actor, note: "" } },
      },
      { returnDocument: "after" }
    );
    if (!result) return res.status(409).send({ error: true, code: "expired", message: "This quote is no longer valid. Please refresh the page." });
    notifyAdmins({
      title: "Pre-order quote accepted",
      message: `${p.number}: ${p.request.bookText.slice(0, 60)}`,
      type: "admin_preorder_accepted",
      link: `/dashboard/preorder/?id=${p._id}`,
    });
    res.send(customerView(result, await getSettings()));
  });

  app.post("/preorders/:number/decline", async (req, res) => {
    const p = await findByNumber(req.params.number);
    const actor = p && canAccess(req, p);
    if (!actor) return notFound(res);
    if (p.status !== "quoted") return res.status(409).send({ error: true, message: "This quote can no longer be declined." });
    const now = new Date();
    const reason = cleanText(req.body?.reason, 300);
    const result = await preorders.findOneAndUpdate(
      { _id: p._id, status: "quoted" },
      {
        $set: { status: "declined", declineReason: reason, updatedAt: now },
        $push: { history: { from: "quoted", to: "declined", at: now, by: actor, note: reason } },
      },
      { returnDocument: "after" }
    );
    if (!result) return res.status(409).send({ error: true, message: "This quote can no longer be declined." });
    res.send(customerView(result, await getSettings()));
  });

  // cancel online: free until the book is ordered (or when it's very late)
  app.post("/preorders/:number/cancel", async (req, res) => {
    const p = await findByNumber(req.params.number);
    const actor = p && canAccess(req, p);
    if (!actor) return notFound(res);
    if (!customerCancel(p).allowed) {
      return res.status(409).send({ error: true, code: "contact_us", message: "This pre-order can't be cancelled online any more. Please contact us." });
    }
    const now = new Date();
    const reason = cleanText(req.body?.reason, 300);
    const result = await preorders.findOneAndUpdate(
      { _id: p._id, status: p.status },
      {
        $set: { status: "cancelled", cancelledBy: "customer", updatedAt: now, ...paymentOnStop(p, now) },
        $push: { history: { from: p.status, to: "cancelled", at: now, by: actor, note: reason ? `Cancelled by customer: ${reason}` : "Cancelled by customer" } },
      },
      { returnDocument: "after" }
    );
    if (!result) return res.status(409).send({ error: true, message: "This pre-order changed meanwhile. Please refresh the page." });
    notifyAdmins({
      title: "Pre-order cancelled by customer",
      message: `${p.number}: ${p.request.bookText.slice(0, 60)}`,
      type: "admin_preorder_cancelled",
      link: `/dashboard/preorder/?id=${p._id}`,
    });
    res.send(customerView(result, await getSettings()));
  });

  // ================= admin routes =================
  const adminOnly = [verifyJWT, verifyAdmin];
  const byId = (id) => (typeof id === "string" && ObjectId.isValid(id) ? new ObjectId(id) : null);
  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // list - POST so search text (which may be a phone number) stays out of URLs
  app.post("/admin/preorders/search", ...adminOnly, async (req, res) => {
    await expireOldQuotes();
    await pay.expireLatePayments();
    const q = cleanText(req.body?.q, 100);
    const status = STATUSES.includes(req.body?.status) ? req.body.status : null;
    const page = Math.max(1, Math.min(1000, toInt(req.body?.page) || 1));
    const PAGE_SIZE = 25;

    const filter = {};
    if (status) filter.status = status;
    if (q) {
      const phone = normalizeBdPhone(q);
      const rx = new RegExp(escapeRegex(q), "i");
      filter.$or = [
        { number: q.toUpperCase() },
        { "request.bookText": rx },
        { "request.author": rx },
        { "customer.name": rx },
        ...(BD_PHONE_RE.test(phone) ? [{ "customer.phone": phone }] : []),
      ];
    }
    const staleBefore = new Date(Date.now() - DAY);
    const [items, total, counts, staleCount, paymentsToCheck, backInStockReady] = await Promise.all([
      preorders
        .find(filter, { projection: { number: 1, status: 1, paymentStatus: 1, createdAt: 1, request: 1, "customer.name": 1, "customer.phone": 1, "customer.area": 1, "quote.amounts.total": 1, "quote.expiresAt": 1, "accepted.total": 1, delay: 1, "refund.dueBy": 1 } })
        .sort({ createdAt: -1 })
        .skip((page - 1) * PAGE_SIZE)
        .limit(PAGE_SIZE)
        .toArray(),
      preorders.countDocuments(filter),
      preorders.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]).toArray(),
      preorders.countDocuments({ status: "requested", createdAt: { $lt: staleBefore } }),
      pay.payments.countDocuments({ status: "pending" }),
      waitlist.countReady(),
    ]);
    res.send({
      page,
      pageSize: PAGE_SIZE,
      total,
      staleCount,
      paymentsToCheck,
      backInStockReady,
      counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
      items: items.map((p) => ({
        _id: p._id,
        number: p.number,
        status: p.status,
        paymentStatus: p.paymentStatus,
        createdAt: p.createdAt,
        bookText: p.request.bookText,
        quantity: p.request.quantity,
        customerName: p.customer.name,
        phone: p.customer.phone,
        area: p.customer.area,
        total: p.accepted?.total ?? p.quote?.amounts?.total ?? null,
        delayed: !!p.delay,
        refundOverdue: p.paymentStatus === "refund_due" && p.refund?.dueBy && p.refund.dueBy < new Date(),
        // a request waiting more than 24 hours for a quote
        stale: p.status === "requested" && p.createdAt < staleBefore,
      })),
    });
  });

  app.get("/admin/preorders/:id", ...adminOnly, async (req, res) => {
    const _id = byId(req.params.id);
    if (!_id) return res.status(404).send({ error: true, message: "Not found" });
    await expireOldQuotes({ _id });
    await pay.expireLatePayments({ _id });
    const p = await preorders.findOne({ _id });
    if (!p) return res.status(404).send({ error: true, message: "Not found" });
    res.send({ ...p, payments: await pay.listForPreorder(_id), allowedStatusChanges: (TRANSITIONS[p.status] || []).filter((s) => ADMIN_STATUS_TARGETS.includes(s)) });
  });

  // send (or replace) a quote; all amounts are worked out here
  app.post("/admin/preorders/:id/quote", ...adminOnly, async (req, res) => {
    const _id = byId(req.params.id);
    if (!_id) return res.status(404).send({ error: true, message: "Not found" });
    await expireOldQuotes({ _id });
    const p = await preorders.findOne({ _id });
    if (!p) return res.status(404).send({ error: true, message: "Not found" });
    if (!canMove(p.status, "quoted")) {
      return res.status(409).send({ error: true, message: `A quote can't be sent while the pre-order is "${p.status}".` });
    }

    const b = req.body || {};
    const errors = {};
    const unitPrice = toInt(b.unitPrice);
    const deliveryCharge = toInt(b.deliveryCharge);
    const edition = cleanText(b.edition, 120);
    const format = ["paperback", "hardcover", "other"].includes(b.format) ? b.format : null;
    const arrivalFrom = parseDate(b.arrivalFrom);
    const arrivalTo = parseDate(b.arrivalTo);
    const note = cleanMultiline(b.note, 500);
    const settings = await getSettings();
    // the admin picks 20-50% per quote; empty = the usual % from settings
    const advancePercent = b.advancePercent === undefined || b.advancePercent === "" || b.advancePercent === null
      ? settings.advancePercent
      : toInt(b.advancePercent);
    const now = new Date();
    const expiresAt = parseDate(b.expiresAt) || new Date(now.getTime() + settings.quoteValidDays * DAY);

    if (settings.advanceEnabled && !isWholeIn(advancePercent, ADVANCE_PERCENT_MIN, ADVANCE_PERCENT_MAX)) {
      errors.advancePercent = `The advance must be ${ADVANCE_PERCENT_MIN} to ${ADVANCE_PERCENT_MAX}% (whole number).`;
    }
    if (!isWholeIn(unitPrice, 1, 500000)) errors.unitPrice = "Enter the price per copy in taka (whole number).";
    if (!isWholeIn(deliveryCharge, 0, 5000)) errors.deliveryCharge = "Enter the delivery charge in taka (0 or more).";
    if (!format) errors.format = "Choose the format.";
    if (!arrivalFrom) errors.arrivalFrom = "Enter the earliest arrival date.";
    if (!arrivalTo) errors.arrivalTo = "Enter the latest arrival date.";
    if (arrivalFrom && arrivalTo && arrivalTo < arrivalFrom) errors.arrivalTo = "The latest date must be on or after the earliest date.";
    if (arrivalFrom && arrivalFrom < new Date(now.getTime() - DAY)) errors.arrivalFrom = "The arrival date can't be in the past.";
    if (expiresAt <= now) errors.expiresAt = "The expiry must be in the future.";
    if (expiresAt > new Date(now.getTime() + 30 * DAY)) errors.expiresAt = "A quote can be valid for 30 days at most.";
    if (Object.keys(errors).length) return res.status(400).send({ error: true, message: "Please fix the highlighted fields.", errors });

    const amounts = calculateQuote({
      unitPrice,
      quantity: p.request.quantity,
      deliveryCharge,
      advanceEnabled: settings.advanceEnabled,
      advancePercent,
    });
    const version = (p.quote?.version || 0) + 1;
    const quote = { version, amounts, edition, format, arrivalFrom, arrivalTo, expiresAt, note, sentAt: now, sentBy: req.decoded.email };

    const result = await preorders.findOneAndUpdate(
      { _id, status: p.status },
      {
        $set: { status: "quoted", quote, updatedAt: now },
        $push: {
          ...(p.quote ? { quotes: p.quote } : {}),
          history: { from: p.status, to: "quoted", at: now, by: req.decoded.email, note: version > 1 ? `Quote v${version}` : "" },
        },
      },
      { returnDocument: "after" }
    );
    if (!result) return res.status(409).send({ error: true, message: "The pre-order changed meanwhile. Please reload." });
    if (p.customer.email) {
      createNotification({
        email: p.customer.email,
        title: "Your pre-order quote is ready",
        message: `${p.number}: please check the price and accept it before it expires.`,
        type: "preorder_quote",
        link: `/pre-order/status/?n=${p.number}`,
      });
    }
    res.send(result);
  });

  // One status change, with the same checks for single and bulk changes.
  // Returns { result } or { status, body } for an error.
  const applyStatusChange = async (p, to, note, by) => {
    if (!ADMIN_STATUS_TARGETS.includes(to) || !canMove(p.status, to)) {
      return { status: 409, body: { error: true, message: `Can't change "${p.status}" to "${to}".` } };
    }
    if (NOTE_REQUIRED.includes(to) && !note) {
      return { status: 400, body: { error: true, errors: { note: "Add a short note for the customer." }, message: "A note is required." } };
    }
    // with an advance, a pre-order is confirmed only once the payment is approved
    // (overpaid: the extra is taken off the amount due on delivery)
    if (to === "confirmed" && !["not_required", "paid", "overpaid"].includes(p.paymentStatus)) {
      return { status: 409, body: { error: true, message: "The advance payment hasn't been approved yet." } };
    }
    const now = new Date();
    const set = { status: to, updatedAt: now, ...(["cancelled", "not_available"].includes(to) ? paymentOnStop(p, now) : {}) };
    const result = await preorders.findOneAndUpdate(
      { _id: p._id, status: p.status },
      { $set: set, $push: { history: { from: p.status, to, at: now, by, note } } },
      { returnDocument: "after" }
    );
    if (!result) return { status: 409, body: { error: true, message: "The pre-order changed meanwhile. Please reload." } };
    if (p.customer.email) {
      createNotification({
        email: p.customer.email,
        title: `Pre-order ${STATUS_TITLE[to] || "updated"}`,
        message: `${p.number}: ${p.request.bookText.slice(0, 60)}`,
        type: "preorder_status",
        link: `/pre-order/status/?n=${p.number}`,
      });
    }
    return { result };
  };

  app.post("/admin/preorders/:id/status", ...adminOnly, async (req, res) => {
    const _id = byId(req.params.id);
    if (!_id) return res.status(404).send({ error: true, message: "Not found" });
    const p = await preorders.findOne({ _id });
    if (!p) return res.status(404).send({ error: true, message: "Not found" });
    const out = await applyStatusChange(p, req.body?.to, cleanMultiline(req.body?.note, 500), req.decoded.email);
    if (!out.result) return res.status(out.status).send(out.body);
    res.send({ ...out.result, allowedStatusChanges: (TRANSITIONS[out.result.status] || []).filter((s) => ADMIN_STATUS_TARGETS.includes(s)) });
  });

  // ---------- grouping: requests for the same book, to order copies together ----------
  const GROUP_STATUSES = ["requested", "quoted", "accepted", "confirmed"];
  app.post("/admin/preorders/groups", ...adminOnly, async (req, res) => {
    await expireOldQuotes();
    const list = await preorders
      .find({ status: { $in: GROUP_STATUSES } }, { projection: { number: 1, status: 1, paymentStatus: 1, createdAt: 1, request: 1, "customer.name": 1, "accepted.unitPrice": 1, "quote.amounts.unitPrice": 1 } })
      .sort({ createdAt: -1 }) // newest first, inside each book too
      .limit(2000)
      .toArray();
    const groups = new Map();
    for (const p of list) {
      const key = groupKey(p.request);
      if (!groups.has(key)) groups.set(key, { key, title: groupTitle(p.request), amazonUrl: p.request.amazonUrl || "", bookRef: p.request.bookRef || null, copies: 0, counts: {}, items: [] });
      const g = groups.get(key);
      if (!g.amazonUrl && p.request.amazonUrl) g.amazonUrl = p.request.amazonUrl;
      g.copies += p.request.quantity || 1;
      g.counts[p.status] = (g.counts[p.status] || 0) + 1;
      g.items.push({
        _id: p._id, number: p.number, status: p.status, paymentStatus: p.paymentStatus, createdAt: p.createdAt,
        quantity: p.request.quantity || 1, format: p.request.format, customerName: p.customer.name, bookText: p.request.bookText,
        unitPrice: p.accepted?.unitPrice ?? p.quote?.amounts?.unitPrice ?? null,
      });
    }
    // the book with the latest pre-order first (items are newest first)
    const out = [...groups.values()].sort((a, b) => new Date(b.items[0].createdAt) - new Date(a.items[0].createdAt));
    res.send({ groups: out });
  });

  // mark several confirmed pre-orders as ordered at once (same rules as one by one)
  app.post("/admin/preorders/bulk-ordered", ...adminOnly, async (req, res) => {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(byId).filter(Boolean).slice(0, 200);
    if (!ids.length) return res.status(400).send({ error: true, message: "Choose the pre-orders you ordered." });
    const note = cleanMultiline(req.body?.note, 500);
    const docs = await preorders.find({ _id: { $in: ids } }).toArray();
    const done = [];
    const skipped = [];
    for (const p of docs) {
      const out = await applyStatusChange(p, "ordered", note, req.decoded.email);
      if (out.result) done.push(p.number);
      else skipped.push({ number: p.number, reason: out.body.message });
    }
    res.send({ done, skipped });
  });

  // ---------- "Add to catalogue": a draft book, never published by itself ----------
  // Drafts live in their own collection, which the shop never reads, so a
  // draft can't appear on the website. "Finish and publish" opens the
  // normal Add Book form filled in from the draft.
  app.post("/admin/preorders/:id/draft-book", ...adminOnly, async (req, res) => {
    const _id = byId(req.params.id);
    const p = _id && (await preorders.findOne({ _id }));
    if (!p) return res.status(404).send({ error: true, message: "Not found" });
    if (p.request.bookRef) return res.status(409).send({ error: true, message: "This book is already in the catalogue." });
    const existing = await bookDrafts.findOne({ "source.preorderId": p._id });
    if (existing) return res.send({ draft: existing, already: true });
    const q = p.accepted || (p.quote ? { ...p.quote.amounts, format: p.quote.format, edition: p.quote.edition } : null);
    const now = new Date();
    const draft = {
      name: p.request.amazonUrl && p.request.bookText.startsWith("http") ? "" : p.request.bookText,
      author: p.request.author || "",
      cover: ["paperback", "hardcover"].includes(q?.format) ? q.format : ["paperback", "hardcover"].includes(p.request.format) ? p.request.format : "",
      price: q?.unitPrice || null,
      edition: q?.edition || "",
      amazonUrl: p.request.amazonUrl || "",
      status: "draft",
      source: { preorderId: p._id, number: p.number },
      createdAt: now,
      createdBy: req.decoded.email,
    };
    const r = await bookDrafts.insertOne(draft);
    await preorders.updateOne({ _id: p._id }, { $set: { draftBookId: r.insertedId } });
    res.send({ draft: { ...draft, _id: r.insertedId } });
  });

  app.post("/admin/book-drafts/list", ...adminOnly, async (req, res) => {
    const status = ["draft", "published"].includes(req.body?.status) ? req.body.status : "draft";
    res.send({ drafts: await bookDrafts.find({ status }).sort({ createdAt: -1 }).limit(200).toArray() });
  });
  app.get("/admin/book-drafts/:id", ...adminOnly, async (req, res) => {
    const _id = byId(req.params.id);
    const d = _id && (await bookDrafts.findOne({ _id }));
    if (!d) return res.status(404).send({ error: true, message: "Not found" });
    res.send(d);
  });
  // called after the Add Book form saved the real book
  app.post("/admin/book-drafts/:id/published", ...adminOnly, async (req, res) => {
    const _id = byId(req.params.id);
    const bookId = byId(req.body?.bookId);
    if (!_id || !bookId) return res.status(400).send({ error: true, message: "Missing draft or book." });
    const book = await booksCollection.findOne({ _id: bookId }, { projection: { name: 1 } });
    if (!book) return res.status(404).send({ error: true, message: "Book not found." });
    const now = new Date();
    const d = await bookDrafts.findOneAndUpdate(
      { _id, status: "draft" },
      { $set: { status: "published", bookId, publishedAt: now, publishedBy: req.decoded.email } },
      { returnDocument: "after" }
    );
    if (!d) return res.status(409).send({ error: true, message: "This draft was already published or removed." });
    if (d.source?.preorderId) await preorders.updateOne({ _id: d.source.preorderId }, { $set: { catalogueBook: { id: String(bookId), name: book.name } } });
    res.send(d);
  });
  app.post("/admin/book-drafts/:id/delete", ...adminOnly, async (req, res) => {
    const _id = byId(req.params.id);
    if (!_id) return res.status(404).send({ error: true, message: "Not found" });
    const d = await bookDrafts.findOneAndDelete({ _id, status: "draft" });
    if (!d) return res.status(404).send({ error: true, message: "Not found" });
    if (d.source?.preorderId) await preorders.updateOne({ _id: d.source.preorderId }, { $unset: { draftBookId: "" } });
    res.send({ deleted: true });
  });

  // a delay: new estimated arrival dates shown to the customer. The accepted
  // snapshot keeps the original dates.
  app.post("/admin/preorders/:id/delay", ...adminOnly, async (req, res) => {
    const _id = byId(req.params.id);
    if (!_id) return res.status(404).send({ error: true, message: "Not found" });
    const p = await preorders.findOne({ _id });
    if (!p) return res.status(404).send({ error: true, message: "Not found" });
    if (!["accepted", "confirmed", "ordered"].includes(p.status)) {
      return res.status(409).send({ error: true, message: "A delay can be set only before the book arrives." });
    }
    const arrivalFrom = parseDate(req.body?.arrivalFrom);
    const arrivalTo = parseDate(req.body?.arrivalTo);
    const note = cleanMultiline(req.body?.note, 500);
    const errors = {};
    if (!arrivalFrom) errors.arrivalFrom = "Enter the new earliest date.";
    if (!arrivalTo) errors.arrivalTo = "Enter the new latest date.";
    if (arrivalFrom && arrivalTo && arrivalTo < arrivalFrom) errors.arrivalTo = "The latest date must be on or after the earliest date.";
    if (!note) errors.note = "Tell the customer why it's delayed.";
    if (Object.keys(errors).length) return res.status(400).send({ error: true, message: "Please fix the highlighted fields.", errors });
    const now = new Date();
    const delay = { arrivalFrom, arrivalTo, note, at: now, by: req.decoded.email };
    const result = await preorders.findOneAndUpdate(
      { _id },
      {
        $set: { delay, updatedAt: now },
        $push: { delays: delay, history: { from: p.status, to: p.status, at: now, by: req.decoded.email, note: `Delayed: ${note}`, kind: "delay" } },
      },
      { returnDocument: "after" }
    );
    if (p.customer.email) {
      createNotification({
        email: p.customer.email,
        title: "Your pre-order is delayed",
        message: `${p.number}: new estimated arrival dates are on the status page.`,
        type: "preorder_status",
        link: `/pre-order/status/?n=${p.number}`,
      });
    }
    res.send({ ...result, allowedStatusChanges: (TRANSITIONS[result.status] || []).filter((s) => ADMIN_STATUS_TARGETS.includes(s)) });
  });

  // private notes - never sent to customers
  app.post("/admin/preorders/:id/notes", ...adminOnly, async (req, res) => {
    const _id = byId(req.params.id);
    const text = cleanMultiline(req.body?.text, 1000);
    if (!_id) return res.status(404).send({ error: true, message: "Not found" });
    if (!text) return res.status(400).send({ error: true, errors: { text: "Write a note first." }, message: "Write a note first." });
    const result = await preorders.findOneAndUpdate(
      { _id },
      { $push: { adminNotes: { text, at: new Date(), by: req.decoded.email } } },
      { returnDocument: "after" }
    );
    if (!result) return res.status(404).send({ error: true, message: "Not found" });
    res.send(result);
  });

  // ---------- back in stock ("Tell me when it's back") ----------
  const waitlist = registerBackInStock(app, {
    db, booksCollection, adminOnly, isRateLimited, normalizeBdPhone, BD_PHONE_RE, optionalEmail, mailer,
  });

  // ---------- advance payments: submit, check, refund ----------
  pay.registerRoutes(app, {
    adminOnly, byId, findByNumber, canAccess, customerView, getSettings, isRateLimited, notFound, createNotification, notifyAdmins,
  });

  // ---------- settings (admins only, every change logged) ----------
  app.get("/admin/preorder-settings", ...adminOnly, async (req, res) => {
    const [settings, history] = await Promise.all([
      getSettings(),
      settingsHistory.find({}).sort({ changedAt: -1 }).limit(50).toArray(),
    ]);
    res.send({ settings, history, advancePercentMin: ADVANCE_PERCENT_MIN, advancePercentMax: ADVANCE_PERCENT_MAX });
  });

  app.put("/admin/preorder-settings", ...adminOnly, async (req, res) => {
    const b = req.body || {};
    const errors = {};
    const weeks = (v) => (v === null || v === "" || v === undefined ? null : toInt(v));
    // older forms don't send the newer fields: keep the saved values
    const saved = await getSettings();
    const next = {
      arrivalMinWeeks: weeks(b.arrivalMinWeeks),
      arrivalMaxWeeks: weeks(b.arrivalMaxWeeks),
      quoteValidDays: toInt(b.quoteValidDays),
      advanceEnabled: b.advanceEnabled === true,
      advancePercent: toInt(b.advancePercent),
      bkashNumber: normalizeBdPhone(b.bkashNumber || ""),
      nagadNumber: normalizeBdPhone(b.nagadNumber || ""),
      bkashAccountType: b.bkashAccountType,
      paymentTimeLimitHours: toInt(b.paymentTimeLimitHours),
      paymentCheckingTime: cleanText(b.paymentCheckingTime, 80),
      maxRequestsPerDay: b.maxRequestsPerDay === undefined ? saved.maxRequestsPerDay : toInt(b.maxRequestsPerDay),
      cashOutChargeUnder500: b.cashOutChargeUnder500 === undefined ? saved.cashOutChargeUnder500 : toInt(b.cashOutChargeUnder500),
      cashOutCharge500: b.cashOutCharge500 === undefined ? saved.cashOutCharge500 : toInt(b.cashOutCharge500),
      cashOutCharge1000: b.cashOutCharge1000 === undefined ? saved.cashOutCharge1000 : toInt(b.cashOutCharge1000),
    };
    if (next.arrivalMinWeeks !== null && !isWholeIn(next.arrivalMinWeeks, 1, 52)) errors.arrivalMinWeeks = "1 to 52 weeks.";
    if (next.arrivalMaxWeeks !== null && !isWholeIn(next.arrivalMaxWeeks, 1, 52)) errors.arrivalMaxWeeks = "1 to 52 weeks.";
    if ((next.arrivalMinWeeks === null) !== (next.arrivalMaxWeeks === null)) errors.arrivalMaxWeeks = "Fill in both, or leave both empty.";
    if (next.arrivalMinWeeks && next.arrivalMaxWeeks && next.arrivalMaxWeeks < next.arrivalMinWeeks) errors.arrivalMaxWeeks = "Must be at least the minimum.";
    if (!isWholeIn(next.quoteValidDays, 1, 30)) errors.quoteValidDays = "1 to 30 days.";
    if (!isWholeIn(next.advancePercent, ADVANCE_PERCENT_MIN, ADVANCE_PERCENT_MAX)) errors.advancePercent = `${ADVANCE_PERCENT_MIN} to ${ADVANCE_PERCENT_MAX}%.`;
    if (next.bkashNumber && !BD_PHONE_RE.test(next.bkashNumber)) errors.bkashNumber = "Enter a valid bKash number, e.g. 01712345678.";
    if (next.nagadNumber && !BD_PHONE_RE.test(next.nagadNumber)) errors.nagadNumber = "Enter a valid Nagad number, e.g. 01712345678.";
    if (next.advanceEnabled && !next.bkashNumber) errors.bkashNumber = "Add the bKash number before turning the advance on.";
    if (!BKASH_ACCOUNT_TYPES.includes(next.bkashAccountType)) errors.bkashAccountType = "Choose the account type.";
    if (!isWholeIn(next.paymentTimeLimitHours, 1, 168)) errors.paymentTimeLimitHours = "1 to 168 hours.";
    if (!next.paymentCheckingTime) errors.paymentCheckingTime = "Enter when payments are usually checked.";
    if (!isWholeIn(next.maxRequestsPerDay, 1, 50)) errors.maxRequestsPerDay = "1 to 50 a day.";
    for (const k of ["cashOutChargeUnder500", "cashOutCharge500", "cashOutCharge1000"]) {
      if (!isWholeIn(next[k], 0, 200)) errors[k] = "0 to 200 taka.";
    }
    if (Object.keys(errors).length) return res.status(400).send({ error: true, message: "Please fix the highlighted fields.", errors });

    const before = await getSettings();
    const changed = Object.keys(next).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(next[k]));
    if (!changed.length) return res.send({ settings: before, changed: [] });
    const now = new Date();
    await settingsCollection.updateOne({ _id: "current" }, { $set: { ...next, updatedAt: now, updatedBy: req.decoded.email } }, { upsert: true });
    await settingsHistory.insertOne({
      changedAt: now,
      changedBy: req.decoded.email,
      changes: changed.map((k) => ({ field: k, from: before[k], to: next[k] })),
    });
    res.send({ settings: await getSettings(), changed });
  });
}

module.exports = {
  registerPreorderRoutes,
  // exported for tests
  calculateQuote,
  checkBookText,
  normalizeBdPhone,
  TRANSITIONS,
  STATUSES,
  PAYMENT_STATUSES,
  ADVANCE_PERCENT_MIN,
  ADVANCE_PERCENT_MAX,
  customerCancel,
  paymentOnStop,
  groupKey,
};
