const express = require("express");
const cors = require("cors");
const compression = require("compression"); // Added for speed
const { ObjectId, MongoClient, ServerApiVersion } = require("mongodb");
const jwt = require("jsonwebtoken");
require("dotenv").config();
const { initFirebaseAdminLite, verifyFirebaseIdToken } = require("./firebaseAdminLite");
const { sendOrderStatusEmail, sendNewOrderAdminEmail, sendPasswordResetEmail, sendVerificationEmail, shortInvoiceId } = require("./mailer");
const { syncGoogleSheet, LOW_STOCK_THRESHOLD } = require("./googleSheetSync");
const { registerPreorderRoutes } = require("./preorders");

const BOOK_SHEET_URL = "https://docs.google.com/spreadsheets/d/1oJMLhYZrA4Rjiot65zuR75ZmTVrVqQmYDxUNwtNS3U4/edit?gid=0";

// Per-book discount replaced a site-wide fixed 5% - the frontend falls back
// to 5% for any book that predates this field (see BookCard.jsx/
// BookDetails.jsx), but whatever an admin actually submits gets clamped
// here so a typo (a negative number, "50%", 500) can't ever store a value
// that would make no sense as a percentage.
function clampDiscountPercent(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(100, Math.max(0, n));
}

// Used to generate password reset links server-side so we can email them
// ourselves (branded, via mailer.js) instead of relying on Firebase's own
// default email (generic sender, no branding, easily flagged as spam).
//
// NOTE: this intentionally does NOT use the `firebase-admin` npm package -
// that pulls in Firestore/Storage/google-gax/protobufjs, a dependency tree
// large enough to blow past Vercel's serverless bundle size limit and crash
// the ENTIRE server (every route, not just this one) on cold start. That
// happened once already; see firebaseAdminLite.js for the lightweight
// REST-based replacement. Don't reintroduce firebase-admin here.
//
// Needs FIREBASE_SERVICE_ACCOUNT_BASE64 in .env: the service account JSON
// downloaded from Firebase Console -> Project Settings -> Service Accounts ->
// Generate new private key, base64-encoded onto one line. Everything that
// depends on this (just /auth/forgot-password) no-ops safely if it isn't set.
let firebaseAuth = null;
// used to verify Firebase ID tokens in POST /jwt - taken from the service
// account if present, otherwise from FIREBASE_PROJECT_ID
let firebaseProjectId = process.env.FIREBASE_PROJECT_ID || null;
if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
  try {
    const serviceAccount = JSON.parse(
      Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, "base64").toString("utf8")
    );
    firebaseAuth = initFirebaseAdminLite(serviceAccount);
    firebaseProjectId = firebaseProjectId || serviceAccount.project_id;
  } catch (err) {
    console.error("[firebase-admin-lite] failed to parse FIREBASE_SERVICE_ACCOUNT_BASE64:", err.message);
  }
} else {
  console.warn("[firebase-admin] FIREBASE_SERVICE_ACCOUNT_BASE64 not set - custom password reset emails are disabled.");
}

const app = express();
const port = process.env.PORT || 5000;

// Express 4 doesn't catch errors thrown by async route handlers - one bad
// request (e.g. an invalid id passed to new ObjectId()) became an unhandled
// rejection, which crashes the whole Node 22 process. Wrap every handler so
// those errors go to the error handler at the bottom of this file instead.
const wrapAsync = (fn) =>
  typeof fn !== "function" || fn.length === 4
    ? fn
    : (req, res, next) => {
        try {
          const result = fn(req, res, next);
          if (result && typeof result.then === "function") result.catch(next);
        } catch (err) {
          next(err);
        }
      };
for (const method of ["get", "post", "put", "patch", "delete"]) {
  const original = app[method].bind(app);
  app[method] = (path, ...handlers) =>
    handlers.length === 0 ? original(path) : original(path, ...handlers.map(wrapAsync));
}

// Same calculation the frontend uses (BookCard.jsx / BookDetails.jsx), done
// here so an order's prices come from the database, not from the browser.
function bookDiscountPrice(book) {
  const price = Number(book?.price) || 0;
  const discountPercent = book?.discount ?? 5;
  return parseInt(price - (price * discountPercent) / 100);
}

// Copy of Checkout.jsx's delivery-charge logic, so the server decides the
// delivery charge instead of trusting the number the browser sent.
const NORMAL_DELIVERY_CHARGE = { dhaka: 80, outside: 100 };
const HEAVY_DELIVERY_CHARGE = { dhaka: 100, outside: 120 };
const HEAVY_ORDER_THRESHOLD_GRAMS = 2000;
const FALLBACK_BOOK_WEIGHT_GRAMS = 350;
function parseWeightToGrams(raw) {
  if (!raw) return 0;
  const text = raw.toString().replace(/[\u200e\u200f\u202a-\u202e]/g, "").trim();
  if (!text) return 0;
  if (/\bcm\b|\bmm\b|\bx\b/i.test(text)) return 0;
  let grams = 0;
  let matched = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*kg\b/gi)) { grams += parseFloat(m[1]) * 1000; matched = true; }
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*g\b/gi)) { grams += parseFloat(m[1]); matched = true; }
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*pounds?\b/gi)) { grams += parseFloat(m[1]) * 453.592; matched = true; }
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*ounces?\b/gi)) { grams += parseFloat(m[1]) * 28.3495; matched = true; }
  if (!matched) {
    const bare = text.match(/(\d+(?:\.\d+)?)/);
    if (bare) grams = parseFloat(bare[1]);
  }
  return grams;
}

const isNonEmptyString = (v) => typeof v === "string" && v.trim() !== "";
const toObjectIds = (ids) =>
  (Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string" && ObjectId.isValid(id)).map((id) => new ObjectId(id));

// middleware
app.use(compression()); // Compresses JSON data for faster loading
app.use(cors());
// app.use(cors({ origin: process.env.CLIENBT_URL }));
app.use(express.json());

// connect mongodb 
// const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.6kqiq.mongodb.net/?retryWrites=true&w=majority`;
const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.vq5jqil.mongodb.net/?retryWrites=true&w=majority`;



// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

// jwt token
const verifyJWT = (req, res, next) => {
  const authorization = req.headers.authorization;
  if (!authorization) {
    return res
      .status(401)
      .send({ error: true, message: "unauthorized access" });
  }
  //  bearer token
  const token = authorization.split(" ")[1];
  // verify a token symmetric
  jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, (err, decoded) => {
    if (err || typeof decoded?.email !== "string") {
      return res
        .status(401)
        .send({ error: true, message: "unauthorized access" });
    }
    req.decoded = decoded;
    next();
  });
};




async function run() {
  try {
    // Connect the client to the server	(optional starting in v4.7)
    // await client.connect();
    client.connect();

    // Get the database and collection on which to run the operation
    const usersCollection = client.db("bookOceanBdDB").collection("users");
    const booksCollection = client.db("bookOceanBdDB").collection("books");
    const bannersCollection = client.db("bookOceanBdDB").collection("banners");
    const cartCollection = client.db("bookOceanBdDB").collection("carts");
    const ordersCollection = client.db("bookOceanBdDB").collection("orders");
    const reviewsCollection = client.db("bookOceanBdDB").collection("reviews");
    const notificationsCollection = client.db("bookOceanBdDB").collection("notifications");
    const emailRateLimitsCollection = client.db("bookOceanBdDB").collection("emailRateLimits");
    // rows delete themselves after an hour (MongoDB TTL index)
    emailRateLimitsCollection
      .createIndex({ createdAt: 1 }, { expireAfterSeconds: 3600 })
      .catch((err) => console.error("Failed to create emailRateLimits TTL index:", err));

    // Limits the public email endpoints so nobody can use them to flood an
    // inbox (or get our Gmail sending account suspended). Stored in MongoDB
    // rather than memory because each Vercel instance has its own memory.
    const EMAIL_LIMIT_PER_ADDRESS = 3; // per hour
    const EMAIL_LIMIT_PER_IP = 10; // per hour
    const isEmailRateLimited = async (kind, email, req) => {
      const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").toString().split(",")[0].trim();
      const since = new Date(Date.now() - 60 * 60 * 1000);
      const [byEmail, byIp] = await Promise.all([
        emailRateLimitsCollection.countDocuments({ kind, email, createdAt: { $gt: since } }),
        emailRateLimitsCollection.countDocuments({ kind, ip, createdAt: { $gt: since } }),
      ]);
      if (byEmail >= EMAIL_LIMIT_PER_ADDRESS || byIp >= EMAIL_LIMIT_PER_IP) return true;
      await emailRateLimitsCollection.insertOne({ kind, email, ip, createdAt: new Date() });
      return false;
    };

    // creates an in-app notification for the navbar bell (see GET /notifications
    // below). Best-effort - a failed insert must never fail the order-status
    // update (or book edit, or sheet sync) that triggered it, so callers
    // don't need to await/catch this. `link` is where the bell's dropdown
    // sends the user when they click the notification (e.g. an admin's "new
    // order" notification links to /dashboard/allOrders, a shopper's "order
    // approved" links to /dashboard/orderHistory).
    const createNotification = async ({ email, title, message, type, link }) => {
      if (!email) return;
      try {
        await notificationsCollection.insertOne({
          email,
          title,
          message,
          type,
          link,
          read: false,
          createdAt: new Date(),
        });
      } catch (err) {
        console.error(`Failed to create notification (${type}) for ${email}:`, err);
      }
    };

    // fans a notification out to every admin - used for events admins need
    // to act on (new order) or just be aware of (low stock), as opposed to
    // the per-customer notifications above which target a single email.
    const notifyAdmins = async ({ title, message, type, link }) => {
      try {
        const admins = await usersCollection.find({ role: "admin" }, { projection: { email: 1 } }).toArray();
        // de-duplicated - a duplicate user record must not mean a duplicate notification
        const adminEmails = [...new Set(admins.map((a) => a.email).filter(Boolean))];
        await Promise.all(
          adminEmails.map((email) => createNotification({ email, title, message, type, link }))
        );
      } catch (err) {
        console.error(`Failed to notify admins (${type}):`, err);
      }
    };

    // jwt
    // const age = 1000 * 60 * 60 * 24 * 7;
    // Exchanges a Firebase ID token for this app's own JWT. Used to sign
    // whatever email the client sent with no check at all - anyone could
    // POST { email: "<admin's email>" } and get a working admin token. Now
    // the browser must send its Firebase ID token (user.getIdToken()), which
    // is verified against Google's keys; the email comes from that token.
    app.post("/jwt", async (req, res) => {
      let decoded;
      try {
        decoded = await verifyFirebaseIdToken(req.body?.idToken, firebaseProjectId);
      } catch (err) {
        console.warn("[jwt] rejected id token:", err.message);
        return res.status(401).send({ error: true, message: "unauthorized access" });
      }
      const token = jwt.sign({ email: decoded.email }, process.env.ACCESS_TOKEN_SECRET, {
        expiresIn: "1h",
      });
      res.send({ token });
    });

    // forgot password - public (the whole point is the user isn't logged in
    // yet). Generates a real Firebase reset link server-side and emails it
    // ourselves via mailer.js instead of Firebase's own default email.
    //
    // Always responds with the same generic message regardless of outcome -
    // this must never reveal whether a given email has an account (that's an
    // account-enumeration security leak), so failures are only logged, not
    // surfaced to the caller.
    app.post("/auth/forgot-password", async (req, res) => {
      const { email } = req.body;
      const genericResponse = {
        success: true,
        message: "If an account exists for this email, a reset link has been sent.",
      };

      if (!isNonEmptyString(email)) {
        return res.status(400).send({ error: true, message: "email is required" });
      }
      if (await isEmailRateLimited("forgot-password", email.trim().toLowerCase(), req)) {
        return res.status(429).send({ error: true, message: "Too many requests. Please try again in an hour." });
      }
      if (!firebaseAuth) {
        console.error("[forgot-password] firebase-admin not configured, cannot generate reset link");
        return res.send(genericResponse);
      }

      try {
        const resetLink = await firebaseAuth.generatePasswordResetLink(email);
        await sendPasswordResetEmail(email, resetLink);
      } catch (err) {
        // e.g. auth/user-not-found - deliberately swallowed, see comment above
        console.error(`[forgot-password] failed for ${email}:`, err.message);
      }
      res.send(genericResponse);
    });

    // send/resend an email-verification link - public (called right after
    // signup, before the user necessarily has a working session, and again
    // from the "resend" button on the verify-email banner). Generates a real
    // Firebase verification link server-side and emails it ourselves via
    // mailer.js instead of Firebase's own default email (same reasoning as
    // /auth/forgot-password - branding + deliverability).
    app.post("/auth/send-verification-email", async (req, res) => {
      const { email } = req.body;
      const genericResponse = {
        success: true,
        message: "If an account exists for this email, a verification link has been sent.",
      };

      if (!isNonEmptyString(email)) {
        return res.status(400).send({ error: true, message: "email is required" });
      }
      if (await isEmailRateLimited("send-verification-email", email.trim().toLowerCase(), req)) {
        return res.status(429).send({ error: true, message: "Too many requests. Please try again in an hour." });
      }
      if (!firebaseAuth) {
        console.error("[send-verification-email] firebase-admin not configured, cannot generate verification link");
        return res.send(genericResponse);
      }

      try {
        const verifyLink = await firebaseAuth.generateEmailVerificationLink(email);
        await sendVerificationEmail(email, verifyLink);
      } catch (err) {
        console.error(`[send-verification-email] failed for ${email}:`, err.message);
      }
      res.send(genericResponse);
    });

    // Warning : use verifyJWT before middle were verify admin middlewere

    // email lookups ignore upper/lower case - Firebase always gives a
    // lowercase email, but older user records may have been saved as typed
    // (e.g. "Admin@Gmail.com"), which would otherwise never match
    const EMAIL_COLLATION = { locale: "en", strength: 2 };

    // Admin access is decided ONLY by role: "admin" on the user's record in
    // the database - never by anything the browser sends.
    const verifyAdmin = async (req, res, next) => {
      const email = req.decoded.email;
      const user = await usersCollection.findOne({ email }, { collation: EMAIL_COLLATION });
      if (user?.role !== "admin") {
        return res
          .status(403)
          .send({ error: true, message: "forbidden message" });
      }
      next();
    };

    // create user record - public/unauthenticated by design (called right
    // after signup, before this app's own JWT necessarily exists yet).
    // BUT: was inserting req.body verbatim, so anyone could POST
    // { email, role: "admin" } directly (bypassing the frontend entirely)
    // and grant themselves admin on a brand-new account. Whitelisted to
    // only the fields signup actually needs - role can never come from
    // the client; every new account starts as a regular user, promoted
    // only via PATCH /users/admin/:id (verifyAdmin-protected).
    app.post("/users", async (req, res) => {
      const { name, email, photoURL } = req.body;
      // must be a plain string - an object like { "$ne": null } would turn the
      // lookup below into a database query instead of an exact match
      if (!isNonEmptyString(email)) {
        return res.status(400).send({ error: true, message: "email is required" });
      }
      const existingUser = await usersCollection.findOne({ email });
      if (existingUser) {
        return res.send({ message: "User All ready exist" });
      }
      const result = await usersCollection.insertOne({ name, email, photoURL });
      res.send(result);
    });

    // get own profile - self-service, matched by the email in their JWT
    app.get("/users/profile", verifyJWT, async (req, res) => {
      const email = req.decoded.email;
      const result = await usersCollection.findOne({ email });
      res.send(result || {});
    });

    // update own profile (name/phone/address/gender) - self-service, any
    // logged-in user can update their own record, matched by the email in
    // their JWT (not the request body, so nobody can edit someone else's
    // profile by id/email)
    app.patch("/users/profile", verifyJWT, async (req, res) => {
      const email = req.decoded.email;
      const { name, phone, address, gender } = req.body;
      if (!name || !name.trim()) {
        return res.status(400).send({ error: true, message: "name is required" });
      }
      const filter = { email };
      const updateDoc = {
        $set: {
          name: name.trim(),
          phone: phone ?? "",
          address: address ?? "",
          gender: gender ?? "",
        },
      };
      const result = await usersCollection.updateOne(filter, updateDoc);
      res.send(result);
    });

    // get all users
    // 0. do not show secure link without admin
    // 1. use jwt token :verifyJWT
    // 2. use adminverify middlewere
    app.get("/users", verifyJWT, verifyAdmin, async (req, res) => {
      const result = await usersCollection.find().toArray();
      res.send(result);
    });

    // create user admin
    app.patch("/users/admin/:id", verifyJWT, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      console.log(id);
      const filter = { _id: new ObjectId(id) };
      const updateDoc = {
        $set: {
          role: "admin",
        },
      };
      const result = await usersCollection.updateOne(filter, updateDoc);
      res.send(result);
    });

    // get user admin
    // security layer: verify jawt
    // email same
    // check admin
    app.get("/users/admin/:email", verifyJWT, async (req, res) => {
      const email = req.params.email;
      if (req.decoded.email.toLowerCase() !== String(email).toLowerCase()) {
        return res.send({ admin: false });
      }
      const user = await usersCollection.findOne({ email: req.decoded.email }, { collation: EMAIL_COLLATION });
      const result = { admin: user?.role === "admin" };
      res.send(result);
    });
    // delete user - was verifyJWT only (any logged-in user, not just an
    // admin, could delete any other account by calling this directly - the
    // AllUsers.jsx page is admin-gated in the UI, but the API itself wasn't).
    // verifyAdmin matches every other admin-only mutation in this file.
    app.delete("/users/:id", verifyJWT, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await usersCollection.deleteOne(query);
      res.send(result);
    });

    // books
    //
    // The temporary limit(600) cap from the 2026-09-02 outage is gone now
    // that this collection lives on its own dedicated cluster (was
    // previously sharing a throttled free-tier cluster with unrelated
    // projects - see that migration). The field projection stays: it's a
    // legitimate optimization on its own, unrelated to the outage - this
    // list feeds book cards/search/category pages, none of which use
    // description/isbn/publisher/etc, only the individual book detail page
    // does (see GET /books/:id below, which fetches the full document).
    app.get("/books", async (req, res) => {
      const result = await booksCollection
        .find({}, {
          projection: {
            name: 1, author: 1, price: 1, image: 1, thumbnail: 1, available: 1,
            newBook: 1, category: 1, cover: 1, quantity: 1, best: 1, itemWeight: 1,
            discount: 1,
          }
        })
        .toArray();
      res.send(result);
    });
    // single book, WITH description - used by the book detail page and the
    // admin edit-book page, the only two places that actually need it
    app.get("/books/:id", async (req, res) => {
      const id = req.params.id;
      if (!ObjectId.isValid(id)) {
        return res.status(400).send({ error: true, message: "invalid id" });
      }
      const result = await booksCollection.findOne({ _id: new ObjectId(id) });
      if (!result) {
        return res.status(404).send({ error: true, message: "book not found" });
      }
      res.send(result);
    });
    // post  books
    app.post("/books", verifyJWT, verifyAdmin, async (req, res) => {
      const query = req.body;
      // quantity is the source of truth for stock - if it was sent, derive
      // available from it instead of trusting a separately-submitted value
      const hasQuantity = query.quantity !== undefined && query.quantity !== null && query.quantity !== "";
      if (hasQuantity) {
        query.quantity = Number(query.quantity);
        query.available = query.quantity > 0 ? "true" : "false";
      } else {
        delete query.quantity;
      }
      const clampedDiscount = clampDiscountPercent(query.discount);
      if (clampedDiscount !== undefined) query.discount = clampedDiscount;
      else delete query.discount;
      const result = await booksCollection.insertOne(query);
      // a book can be added already low/out of stock (e.g. only 2 copies in
      // hand) - worth flagging once immediately, no "previous" value needed
      // since this is the book's first-ever quantity
      if (hasQuantity && query.quantity <= LOW_STOCK_THRESHOLD) {
        await notifyAdmins({
          title: query.quantity === 0 ? "Book added out of stock" : "New book low on stock",
          message: query.quantity === 0
            ? `"${query.name}" was added with 0 in stock.`
            : `"${query.name}" was added with only ${query.quantity} in stock.`,
          type: query.quantity === 0 ? "book_out_of_stock" : "book_low_stock",
          link: `/dashboard/updateBook/${result.insertedId}`,
        });
      }
      res.send(result);
    });

    // delete books
    app.delete("/books/:id", verifyJWT, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await booksCollection.deleteOne(query);
      res.send(result);
    });

    // update Books information
    //  image: bookInfo.image,
    app.put("/books/:id", verifyJWT, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      const filter = { _id: new ObjectId(id) };
      const bookInfo = req.body;
      const option = { upsert: true };
      // quantity is the source of truth for stock - if it was sent, derive
      // available from it instead of trusting a separately-submitted value.
      // Only touches quantity in $set when actually provided, so an older
      // cached client that doesn't send it can't null out a real count.
      let available = bookInfo.available;
      const hasQuantity = bookInfo.quantity !== undefined && bookInfo.quantity !== null && bookInfo.quantity !== "";
      const quantity = hasQuantity ? Number(bookInfo.quantity) : undefined;
      if (hasQuantity) {
        available = quantity > 0 ? "true" : "false";
      }
      // fetched before the update so we can tell whether this edit just
      // crossed the low-stock line, rather than notifying on every save of
      // an already-low book
      const previousBook = hasQuantity
        ? await booksCollection.findOne(filter, { projection: { quantity: 1, name: 1 } })
        : null;
      const updatedBook = {
        $set: {
          name: bookInfo.name,
          author: bookInfo.author,
          category: bookInfo.category,
          price: bookInfo.price,
          cover: bookInfo.cover,
          available: available,
          // the schema's actual field is "newBook" (see GET /books'
          // projection and the sync's newBookDoc) - this used to write a
          // stray "new" field instead, so the "New" badge toggle on the
          // admin edit form never actually persisted
          newBook: bookInfo.newBook,
          best: bookInfo.best,
          description: bookInfo.description,
          dimensions: bookInfo.dimensions,
          isbn10: bookInfo.isbn10,
          isbn13: bookInfo.isbn13,
          itemWeight: bookInfo.itemWeight,
          language: bookInfo.language,
          page: bookInfo.page,
          publisher: bookInfo.publisher,
        },
      };
      if (hasQuantity) updatedBook.$set.quantity = quantity;
      // image/thumbnail are optional on update - only overwrite them when a
      // new one was actually uploaded, so leaving the file picker empty
      // keeps the book's existing cover instead of wiping it out
      if (bookInfo.image) updatedBook.$set.image = bookInfo.image;
      if (bookInfo.thumbnail) updatedBook.$set.thumbnail = bookInfo.thumbnail;
      // set conditionally, not unconditionally like the fields above - this
      // driver stores an explicit `undefined` in $set as a real null rather
      // than omitting the key (see the "New" field bug this same pattern
      // fixed elsewhere), so a missing/invalid discount must be left out of
      // $set entirely rather than risk nulling out a book's real value
      const clampedDiscount = clampDiscountPercent(bookInfo.discount);
      if (clampedDiscount !== undefined) updatedBook.$set.discount = clampedDiscount;
      const result = await booksCollection.updateOne(
        filter,
        updatedBook,
        option
      );
      if (hasQuantity && previousBook) {
        const wasLow = typeof previousBook.quantity === "number" && previousBook.quantity <= LOW_STOCK_THRESHOLD;
        const isLow = quantity <= LOW_STOCK_THRESHOLD;
        if (isLow && !wasLow) {
          const bookName = bookInfo.name || previousBook.name;
          await notifyAdmins({
            title: quantity === 0 ? "Book out of stock" : "Book low on stock",
            message: quantity === 0
              ? `"${bookName}" is now out of stock.`
              : `"${bookName}" has only ${quantity} left in stock.`,
            type: quantity === 0 ? "book_out_of_stock" : "book_low_stock",
            link: `/dashboard/updateBook/${id}`,
          });
        }
      }
      res.send(result);
    });

    // Quick in-stock/out-of-stock toggle from the Manage Books list, deliberately
    // separate from the full PUT above - that endpoint $sets every field from
    // req.body unconditionally, so sending just {available} through it would
    // wipe out the book's name/author/category/etc with undefined. This only
    // ever touches `available`, and never quantity - a manual override, not a
    // restock/sell-out event (the next Google Sheet sync still derives
    // availability from quantity as usual and will override this if it disagrees).
    app.patch("/books/availability/:id", verifyJWT, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      const available = req.body.available === "true" ? "true" : "false";
      const result = await booksCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { available } }
      );
      res.send(result);
    });

    // banner
    // How many banners of each type the home page keeps. Adding a new one
    // automatically removes the oldest of that type, so the hero slider
    // always has at most 5 slides and the promo column at most 2 tiles.
    const BANNER_LIMITS = { hero: 5, promo: 2 };

    // newest first, so a just-added banner is the first one shown
    app.get("/banners", async (req, res) => {
      const result = await bannersCollection.find().sort({ _id: -1 }).toArray();
      res.send(result);
    });
    // post banner - then trim that type back down to its limit, oldest first
    // (ObjectId _ids contain the creation time, so sorting by _id is
    // oldest-to-newest, including banners added before createdAt existed)
    app.post("/banners", verifyJWT, verifyAdmin, async (req, res) => {
      const banner = req.body || {};
      const limit = BANNER_LIMITS[banner.promo];
      if (!limit) {
        return res.status(400).send({ error: true, message: 'type must be "hero" or "promo"' });
      }
      const result = await bannersCollection.insertOne({ ...banner, createdAt: new Date() });

      const sameType = await bannersCollection
        .find({ promo: banner.promo }, { projection: { _id: 1, name: 1 } })
        .sort({ _id: -1 })
        .toArray();
      const toRemove = sameType.slice(limit);
      let removed = [];
      if (toRemove.length > 0) {
        await bannersCollection.deleteMany({ _id: { $in: toRemove.map((b) => b._id) } });
        removed = toRemove.map((b) => b.name);
      }
      res.send({ ...result, removed, limit });
    });

    // delete banner

    app.delete("/banner/:id", verifyJWT, verifyAdmin, async (req, res) => {
      const id = req.params.id;

      const query = { _id: new ObjectId(id) };
      const result = await bannersCollection.deleteOne(query);
      res.send(result);
    });

    // cart insart - adding a book that's already in this user's cart bumps
    // its quantity (capped at current stock) instead of creating a second,
    // duplicate line for the same book. Was unauthenticated with `email`
    // taken straight from the request body - anyone could POST a cart item
    // claiming to be any other customer's email, polluting their cart. Now
    // requires login and the item is always filed under the caller's own
    // email, ignoring whatever the client sent.
    app.post("/carts", verifyJWT, async (req, res) => {
      if (typeof req.body?.bookId !== "string" || !ObjectId.isValid(req.body.bookId)) {
        return res.status(400).send({ error: true, message: "invalid book id" });
      }
      const item = { ...req.body, email: req.decoded.email };
      const query = { bookId: item.bookId, email: item.email };
      const existing = await cartCollection.findOne(query);

      const book = await booksCollection.findOne({ _id: new ObjectId(item.bookId) });
      // if we can't verify stock for some reason, don't let quantity climb
      const maxQty = book?.quantity ?? 1;

      if (existing) {
        const quantity = Math.min((existing.quantity || 1) + 1, Math.max(maxQty, 1));
        const result = await cartCollection.updateOne(query, { $set: { quantity } });
        return res.send({ ...result, existed: true, quantity, maxQty });
      }

      const result = await cartCollection.insertOne({ ...item, quantity: 1 });
      res.send({ ...result, existed: false, quantity: 1, maxQty });
    });

    // update a cart item's quantity (the +/- stepper in the cart drawer) -
    // always clamped to [1, book's current stock], and only the item's own
    // owner can change it
    app.patch("/carts/:id", verifyJWT, async (req, res) => {
      const id = req.params.id;
      const requestedQty = parseInt(req.body.quantity, 10);
      if (!requestedQty || requestedQty < 1) {
        return res.status(400).send({ error: true, message: "Invalid quantity" });
      }

      const cartItem = await cartCollection.findOne({ _id: new ObjectId(id) });
      if (!cartItem) return res.status(404).send({ error: true, message: "Cart item not found" });
      if (cartItem.email !== req.decoded.email) {
        return res.status(403).send({ error: true, message: "Forbidden access" });
      }

      const book = await booksCollection.findOne({ _id: new ObjectId(cartItem.bookId) });
      const maxQty = book?.quantity ?? 1;
      const quantity = Math.max(1, Math.min(requestedQty, Math.max(maxQty, 1)));

      const result = await cartCollection.updateOne({ _id: new ObjectId(id) }, { $set: { quantity } });
      res.send({ ...result, quantity, maxQty });
    });

    // get cart by email
    app.get("/carts", verifyJWT, async (req, res) => {
      const email = req.query.email;
      if (!email) {
        return res.send([]);
      }

      const decodedEmail = req.decoded.email;
      if (email !== decodedEmail) {
        return res
          .status(403)
          .send({ error: true, message: "Forbidden access" });
      }
      const query = { email: email };

      const result = await cartCollection.find(query).toArray();
      res.send(result);
    });
    // delete cart item - was unauthenticated with no ownership check at all
    // (PATCH /carts/:id right above already does this correctly - this one
    // just never got the same treatment). Anyone could delete any other
    // customer's cart line by guessing its _id.
    app.delete("/carts/:id", verifyJWT, async (req, res) => {
      const id = req.params.id;
      const cartItem = await cartCollection.findOne({ _id: new ObjectId(id) });
      if (!cartItem) return res.status(404).send({ error: true, message: "Cart item not found" });
      if (cartItem.email !== req.decoded.email) {
        return res.status(403).send({ error: true, message: "Forbidden access" });
      }
      const result = await cartCollection.deleteOne({ _id: new ObjectId(id) });
      res.send(result);
    });

    // ---------------------------------------------------------------
    // MCP server (Model Context Protocol) for AI agents - read-only.
    // Streamable HTTP transport, stateless: every POST /mcp carries one
    // JSON-RPC message (or a batch) and gets a JSON reply. Exposes the same
    // catalogue lookups as the website's WebMCP tools. It can only READ
    // books and public store info - no orders, carts, users or emails.
    // Advertised by https://bookoceanbd.com/.well-known/mcp/server-card.json
    // ---------------------------------------------------------------
    const MCP_PROTOCOL_VERSION = "2025-06-18";
    const MCP_SITE = "https://bookoceanbd.com";
    const mcpSlug = (name) => String(name || "").replace(/\s/g, "_");
    const mcpBook = (b) => ({
      id: String(b._id),
      title: b.name,
      author: b.author,
      category: b.category,
      price_bdt: bookDiscountPrice(b),
      list_price_bdt: Number(b.price) || 0,
      in_stock: b.available !== "false" && bookDiscountPrice(b) > 0,
      url: `${MCP_SITE}/book/${mcpSlug(b.name)}/${b._id}/`,
    });
    // publisher is often pasted from Amazon as "Publisher : X Publication date : Y"
    const mcpPublisher = (value) => {
      const raw = String(value || "").replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/^\s*publisher\s*:\s*/i, "");
      const [publisher, published] = raw.split(/\s*publication date\s*:\s*/i);
      return { publisher: publisher?.trim() || undefined, published: published?.trim() || undefined };
    };
    const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const MCP_TOOLS = [
      {
        name: "search_books",
        description: "Search the Book Ocean BD catalogue (original print books sold in Bangladesh) by title, author or category. Returns books with price in BDT, stock status and page URL.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Words from the title or author, e.g. \"harry potter\"." },
            category: { type: "string", description: "Optional category, e.g. \"fantasy\", \"manga\", \"islamic\"." },
            in_stock_only: { type: "boolean", description: "Only books that can be ordered now." },
            limit: { type: "number", description: "Maximum results, 1-50 (default 10)." },
          },
          required: ["query"],
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      {
        name: "get_book_details",
        description: "Full details of one book by id (from search_books): description, publisher, pages, language, ISBN, price and stock.",
        inputSchema: { type: "object", properties: { id: { type: "string", description: "Book id" } }, required: ["id"] },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      {
        name: "list_categories",
        description: "All book categories with the number of books in each and the category page URL.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      {
        name: "get_store_info",
        description: "Store information: delivery areas and times, payment, returns, pre-orders and contact details.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
    ];
    const mcpText = (data, isError = false) => ({
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      structuredContent: Array.isArray(data) ? { items: data } : data,
      ...(isError ? { isError: true } : {}),
    });
    const mcpCallTool = async (name, args = {}) => {
      if (name === "search_books") {
        const words = String(args.query || "").trim().split(/\s+/).filter(Boolean).slice(0, 8);
        if (!words.length) return mcpText({ error: "query is required" }, true);
        const filter = { $and: words.map((w) => ({ $or: [{ name: { $regex: escapeRegex(w), $options: "i" } }, { author: { $regex: escapeRegex(w), $options: "i" } }] })) };
        if (args.category) filter.category = { $regex: `^${escapeRegex(String(args.category).trim())}$`, $options: "i" };
        const limit = Math.min(Math.max(parseInt(args.limit, 10) || 10, 1), 50);
        const found = await booksCollection
          .find(filter, { projection: { name: 1, author: 1, category: 1, price: 1, discount: 1, available: 1 } })
          .limit(200)
          .toArray();
        const results = found.map(mcpBook)
          .filter((b) => !args.in_stock_only || b.in_stock)
          .sort((a, b) => Number(b.in_stock) - Number(a.in_stock))
          .slice(0, limit);
        return mcpText({ count: results.length, results });
      }
      if (name === "get_book_details") {
        if (!ObjectId.isValid(String(args.id || ""))) return mcpText({ error: "invalid id" }, true);
        const b = await booksCollection.findOne({ _id: new ObjectId(String(args.id)) });
        if (!b) return mcpText({ error: "book not found" }, true);
        return mcpText({
          ...mcpBook(b),
          description: String(b.description || "").replace(/\s+/g, " ").trim().slice(0, 2000),
          format: b.cover, pages: b.page, language: b.language, ...mcpPublisher(b.publisher),
          isbn10: b.isbn10, isbn13: b.isbn13, quantity_available: b.quantity,
        });
      }
      if (name === "list_categories") {
        const rows = await booksCollection.aggregate([
          { $group: { _id: { $toLower: "$category" }, books: { $sum: 1 } } },
          { $sort: { books: -1 } },
        ]).toArray();
        return mcpText(rows.filter((r) => r._id).map((r) => ({ name: r._id, books: r.books, url: `${MCP_SITE}/books/${encodeURIComponent(r._id)}/` })));
      }
      if (name === "get_store_info") {
        return mcpText({
          name: "Book Ocean BD", website: MCP_SITE, country: "Bangladesh", currency: "BDT",
          payment: "Cash on delivery",
          delivery: "Nationwide. About 72 hours inside Dhaka, 3-4 days outside Dhaka.",
          returns: "Within 5 days if a book arrives damaged or the wrong item is received.",
          preorders: "Books not in stock can be pre-ordered from Amazon via Facebook Messenger (m.me/bookoceanbd).",
          address: "Ullon Bazar, Rampura, Dhaka, Bangladesh",
          contact: { phone: "+8801568175528", email: "info@bookoceanbd.com", messenger: "https://m.me/bookoceanbd" },
          pages: ["about", "contact", "terms", "privacy"].map((p) => `${MCP_SITE}/${p}/`),
        });
      }
      return null;
    };
    const mcpHandle = async (msg) => {
      const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
      const fail = (code, message) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
      if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid Request");
      const isNotification = msg.id === undefined;
      if (isNotification) return null; // e.g. notifications/initialized - nothing to send back
      switch (msg.method) {
        case "initialize":
          return reply({
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "bookoceanbd", title: "Book Ocean BD", version: "1.0.0" },
            instructions: "Read-only catalogue of Book Ocean BD, an online shop for original print books in Bangladesh. Prices are in BDT; orders are cash on delivery and are placed on https://bookoceanbd.com.",
          });
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: MCP_TOOLS });
        case "tools/call": {
          const result = await mcpCallTool(msg.params?.name, msg.params?.arguments || {});
          return result ? reply(result) : fail(-32602, `Unknown tool: ${msg.params?.name}`);
        }
        default:
          return fail(-32601, `Method not found: ${msg.method}`);
      }
    };
    app.post("/mcp", async (req, res) => {
      const body = req.body;
      const replies = (Array.isArray(body) ? await Promise.all(body.map(mcpHandle)) : [await mcpHandle(body)]).filter(Boolean);
      if (replies.length === 0) return res.status(202).end();
      res.set("MCP-Protocol-Version", MCP_PROTOCOL_VERSION);
      res.json(Array.isArray(body) ? replies : replies[0]);
    });
    // server card next to the endpoint (where SEP-2127 recommends it); the
    // website also publishes one at /.well-known/mcp/server-card.json
    app.get("/mcp/server-card", (req, res) => {
      res.json({
        name: "bookoceanbd",
        title: "Book Ocean BD",
        version: "1.0.0",
        description: "Read-only catalogue of Book Ocean BD, an online shop for original print books in Bangladesh: search books, book details with prices in BDT, categories and store policies.",
        websiteUrl: MCP_SITE,
        remotes: [{ type: "streamable-http", url: "https://book-ocean-bd-server.vercel.app/mcp" }],
        supportedProtocolVersions: [MCP_PROTOCOL_VERSION],
      });
    });
    // no server-to-client stream on this stateless server
    app.get("/mcp", (req, res) => res.status(405).set("Allow", "POST").send({ error: true, message: "Use POST" }));

    // reviews
    app.get("/reviews", async (req, res) => {
      const result = await reviewsCollection.find().toArray();
      res.send(result);
    });

    // payment / order

    // payment

    // payment collection

    // was inserting req.body.email verbatim - anyone logged in could place
    // an order "as" another customer's email (fraudulent order attributed
    // to a stranger, notification spam to their inbox, shows up in their
    // Order History). Forced to the caller's own email, same fix as the
    // cart-spoofing issue above.
    app.post("/orders", verifyJWT, async (req, res) => {
      const email = req.decoded.email;
      const body = req.body || {};

      // Retry protection: Checkout.jsx sends one clientOrderId per checkout.
      // If the same order arrives again (double click, network retry after
      // the first request already went through), return the existing order
      // instead of creating a second one and emailing everyone twice.
      const clientOrderId = isNonEmptyString(body.clientOrderId) ? body.clientOrderId.slice(0, 100) : null;
      if (clientOrderId) {
        const existingOrder = await ordersCollection.findOne({ clientOrderId, email });
        if (existingOrder) {
          return res.send({ insertResult: { insertedId: existingOrder._id }, duplicate: true });
        }
      }

      // only the 4 shipping fields, as strings
      const raw = body.data || {};
      const data = {
        name: isNonEmptyString(raw.name) ? raw.name.trim().slice(0, 200) : "",
        phone: isNonEmptyString(raw.phone) ? raw.phone.trim().slice(0, 30) : "",
        address: isNonEmptyString(raw.address) ? raw.address.trim().slice(0, 1000) : "",
        area: raw.area === "outside" ? "outside" : raw.area === "dhaka" ? "dhaka" : "",
      };
      if (!data.name || !data.phone || !data.address || !data.area) {
        return res.status(400).send({ error: true, message: "name, phone, address and delivery area are required" });
      }

      const cartIds = toObjectIds(body.cartItems);
      if (cartIds.length === 0) {
        return res.status(400).send({ error: true, message: "cart is empty" });
      }

      // Claim this user's cart lines for this order in one atomic step. If two
      // requests for the same cart arrive at once, each line can only be
      // claimed by one of them, so the second request gets nothing and stops
      // here - no second order, no second set of emails.
      const claimId = new ObjectId().toString();
      await cartCollection.updateMany(
        { _id: { $in: cartIds }, email, orderClaim: { $exists: false } },
        { $set: { orderClaim: claimId } }
      );
      const cartLines = await cartCollection.find({ orderClaim: claimId }).toArray();
      if (cartLines.length === 0) {
        return res.status(409).send({ error: true, message: "This order has already been placed." });
      }
      const releaseClaim = () =>
        cartCollection.updateMany({ orderClaim: claimId }, { $unset: { orderClaim: "" } }).catch(() => {});

      let insertResult;
      let order;
      try {
        // prices, names and weights come from the database, not the browser
        const books = await booksCollection
          .find({ _id: { $in: toObjectIds(cartLines.map((line) => line.bookId)) } })
          .toArray();
        const bookById = new Map(books.map((b) => [b._id.toString(), b]));

        const cart = [];
        for (const line of cartLines) {
          const book = bookById.get(String(line.bookId));
          if (!book) {
            await releaseClaim();
            return res.status(400).send({ error: true, message: `"${line.name || "A book"}" is no longer available.` });
          }
          // a book with no price set would otherwise be ordered for ৳0
          if (!(bookDiscountPrice(book) > 0)) {
            await releaseClaim();
            return res.status(400).send({ error: true, message: `"${book.name}" can't be ordered online right now. Please message us.` });
          }
          const { orderClaim, ...lineFields } = line;
          cart.push({
            ...lineFields,
            name: book.name,
            author: book.author,
            category: book.category,
            price: book.price,
            discountPrice: bookDiscountPrice(book),
            quantity: Math.max(1, parseInt(line.quantity, 10) || 1),
          });
        }

        const total = cart.reduce((sum, item) => sum + item.discountPrice * item.quantity, 0);
        const orderQuantity = cart.reduce((sum, item) => sum + item.quantity, 0);
        const totalWeightGrams = cart.reduce((sum, item) => {
          const perCopy = parseWeightToGrams(bookById.get(String(item.bookId))?.itemWeight) || FALLBACK_BOOK_WEIGHT_GRAMS;
          return sum + perCopy * item.quantity;
        }, 0);
        const isHeavyOrder = totalWeightGrams > HEAVY_ORDER_THRESHOLD_GRAMS;
        const deliveryCharge = (isHeavyOrder ? HEAVY_DELIVERY_CHARGE : NORMAL_DELIVERY_CHARGE)[data.area];

        // date is the customer's local time shown on invoices
        // ('yyyy-MM-dd HH:mm:ss'); fall back to server time if malformed
        const date =
          typeof body.date === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(body.date)
            ? body.date
            : new Date().toISOString().replace("T", " ").slice(0, 19);

        order = {
          cart,
          orderQuantity,
          total,
          deliveryCharge,
          totalAmount: total + deliveryCharge,
          data,
          date,
          email,
          totalWeightGrams,
          isHeavyOrder,
          cartItems: cart.map((item) => item._id.toString()),
          itemNames: cart.map((item) => item.name),
          bookItems: cart.map((item) => item.bookId),
          status: "pending", // always - a customer can't create an already-approved/delivered order
          createdAt: new Date(),
          ...(clientOrderId ? { clientOrderId } : {}),
        };
        insertResult = await ordersCollection.insertOne(order);
      } catch (err) {
        await releaseClaim();
        throw err;
      }

      const deleteResult = await cartCollection.deleteMany({ orderClaim: claimId });
      const placedOrder = { ...order, _id: insertResult.insertedId };

      // notify admins so they can review and approve/cancel the order -
      // looked up by role rather than a hardcoded address, so it automatically
      // covers anyone promoted to admin via AllUsers.jsx
      try {
        const admins = await usersCollection.find({ role: "admin" }, { projection: { email: 1 } }).toArray();
        const adminEmails = [...new Set(admins.map((a) => a.email).filter(Boolean))];
        await sendNewOrderAdminEmail(adminEmails, placedOrder);
      } catch (err) {
        console.error("Failed to send new-order admin email:", err);
      }

      await createNotification({
        email,
        title: "Order placed",
        message: `Your order #${shortInvoiceId(placedOrder)} has been received and is awaiting confirmation.`,
        type: "order_placed",
        link: "/dashboard/orderHistory",
      });
      // same event as the admin email above, but in-app so it shows up as an
      // unread badge on the bell instead of relying on admins checking inbox
      await notifyAdmins({
        title: "New order received",
        message: `Order #${shortInvoiceId(placedOrder)} needs your review.`,
        type: "admin_new_order",
        link: "/dashboard/allOrders",
      });

      res.send({ insertResult, deleteResult });
    });
    // get all orders (admin) - was completely unauthenticated: every
    // customer's name/phone/address/email and full order history was
    // fetchable by anyone on the internet with a single GET request, no
    // login required at all.
    app.get("/allOrders", verifyJWT, verifyAdmin, async (req, res) => {
      const result = await ordersCollection.find().toArray();
      res.send(result);
    });

    // get order by email
    app.get("/orders", verifyJWT, async (req, res) => {
      const email = req.query.email;
      if (!email) {
        return res.send([]);
      }

      const decodedEmail = req.decoded.email;
      if (email !== decodedEmail) {
        return res
          .status(403)
          .send({ error: true, message: "Forbidden access" });
      }
      const query = { email: email };

      const result = await ordersCollection.find(query).toArray();
      res.send(result);
    });
    // Sends a customer's status email (approve / canceled) at most once per
    // order, even if an admin clicks twice or flips the status back and forth.
    // The emailsSent.<status> flag is set atomically before sending, so two
    // simultaneous requests can't both send; it's removed again if sending
    // fails, so a later retry can still deliver it.
    const sendStatusEmailOnce = async (order, status) => {
      const flag = `emailsSent.${status}`;
      const claim = await ordersCollection.updateOne(
        { _id: order._id, [flag]: { $exists: false } },
        { $set: { [flag]: new Date() } }
      );
      if (claim.modifiedCount === 0) return;
      try {
        await sendOrderStatusEmail(order, status);
      } catch (err) {
        console.error(`Failed to send ${status} email:`, err);
        await ordersCollection.updateOne({ _id: order._id }, { $unset: { [flag]: "" } }).catch(() => {});
      }
    };

    // order approve - admin-only in the AllOrders.jsx UI, but that was never
    // enforced here: any logged-in customer could approve/cancel/deliver
    // *anyone's* order by calling these three endpoints directly.
    app.patch("/orders/approve-order/:id", verifyJWT, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      console.log(id);
      const filter = { _id: new ObjectId(id) };
      const updateDoc = {
        $set: {
          status: "approve",
        },
      };
      const result = await ordersCollection.updateOne(filter, updateDoc);
      if (result.modifiedCount > 0) {
        const order = await ordersCollection.findOne(filter);
        // awaited (not fire-and-forget) since this runs on a Vercel serverless
        // function - it can freeze right after the response is sent, killing
        // any un-awaited work. Failure here must not fail the status update itself.
        await sendStatusEmailOnce(order, "approve");
        await createNotification({
          email: order.email,
          title: "Order approved",
          message: `Your order #${shortInvoiceId(order)} has been approved and is being prepared.`,
          type: "order_approved",
          link: "/dashboard/orderHistory",
        });
      }
      res.send(result);
    });
    // order cancel (admin) - see the note on approve-order above
    app.patch("/orders/cancel-order/:id", verifyJWT, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      console.log(id);
      const filter = { _id: new ObjectId(id) };
      const updateDoc = {
        $set: {
          status: "canceled",
        },
      };
      const result = await ordersCollection.updateOne(filter, updateDoc);
      if (result.modifiedCount > 0) {
        const order = await ordersCollection.findOne(filter);
        await sendStatusEmailOnce(order, "canceled");
        await createNotification({
          email: order.email,
          title: "Order canceled",
          message: `Your order #${shortInvoiceId(order)} has been canceled.`,
          type: "order_canceled",
          link: "/dashboard/orderHistory",
        });
      }
      res.send(result);
    });
    // order delivery (admin) - see the note on approve-order above
    app.patch("/orders/delivery-order/:id", verifyJWT, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      console.log(id);
      const filter = { _id: new ObjectId(id) };
      const updateDoc = {
        $set: {
          status: "delivered",
        },
      };
      const result = await ordersCollection.updateOne(filter, updateDoc);
      // no email on delivery (see mailer.js SUBJECTS) - but it still gets an
      // in-app notification like approve/cancel do.
      if (result.modifiedCount > 0) {
        const order = await ordersCollection.findOne(filter);
        await createNotification({
          email: order.email,
          title: "Order delivered",
          message: `Your order #${shortInvoiceId(order)} has been delivered. Enjoy your books!`,
          type: "order_delivered",
          link: "/dashboard/orderHistory",
        });
      }
      res.send(result);
    });

    // get the logged-in user's notifications for the navbar bell, newest first
    app.get("/notifications", verifyJWT, async (req, res) => {
      const email = req.query.email;
      if (!email) {
        return res.send([]);
      }
      if (email !== req.decoded.email) {
        return res.status(403).send({ error: true, message: "Forbidden access" });
      }
      const result = await notificationsCollection
        .find({ email })
        .sort({ createdAt: -1 })
        .limit(30)
        .toArray();
      res.send(result);
    });

    // mark a single notification as read (filtering by email too, not just
    // _id, so a user can't mark another user's notification as read)
    app.patch("/notifications/:id/read", verifyJWT, async (req, res) => {
      const id = req.params.id;
      const result = await notificationsCollection.updateOne(
        { _id: new ObjectId(id), email: req.decoded.email },
        { $set: { read: true } }
      );
      res.send(result);
    });

    // mark all of the logged-in user's notifications as read
    app.patch("/notifications/mark-all-read", verifyJWT, async (req, res) => {
      const result = await notificationsCollection.updateMany(
        { email: req.decoded.email, read: false },
        { $set: { read: true } }
      );
      res.send(result);
    });

    // customer self-cancel of their own pending order (OrderHistory.jsx's
    // "Cancel order" button - deletes the record entirely, matching that
    // page's "Removed from History" confirmation copy, as opposed to the
    // admin PATCH /orders/cancel-order/:id above, which soft-cancels and
    // keeps the record). Was completely unauthenticated - anyone who knew
    // or guessed an order's _id could delete ANY order for ANY customer,
    // regardless of status. Now requires the order to belong to the caller
    // and still be pending.
    app.delete("/orders/:id", verifyJWT, async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const order = await ordersCollection.findOne(query);
      if (!order) {
        return res.status(404).send({ error: true, message: "Order not found" });
      }
      if (order.email !== req.decoded.email) {
        return res.status(403).send({ error: true, message: "Forbidden access" });
      }
      if (order.status !== "pending") {
        return res.status(400).send({ error: true, message: "Only a pending order can be canceled this way" });
      }
      const result = await ordersCollection.deleteOne(query);
      res.send(result);
    });

    // admin dashboard information
    app.get("/admin-stats", verifyJWT, verifyAdmin, async (req, res) => {
      const users = await usersCollection.estimatedDocumentCount();
      const products = await booksCollection.estimatedDocumentCount();
      const orders = await ordersCollection.estimatedDocumentCount();

      // Revenue = delivered orders only. This is Cash on Delivery - money
      // isn't actually collected until the book is delivered, so pending/
      // approved/canceled orders aren't real revenue yet (previously this
      // summed every order regardless of status, which overstated revenue).
      const revenueAgg = await ordersCollection.aggregate([
        { $match: { status: "delivered" } },
        { $group: { _id: null, total: { $sum: "$totalAmount" } } },
      ]).toArray();
      const revenue = revenueAgg[0]?.total || 0;

      res.send({
        users,
        products,
        orders,
        revenue,
      });
    });

    // manual trigger - admin dashboard's "Sync Now" button
    // turns syncGoogleSheet's lowStockAlerts (books that just crossed into
    // low/out-of-stock as a result of this sync) into admin notifications.
    // Shared by both sync routes below; a no-op for dryRun since nothing
    // actually changed in that case.
    const notifyLowStockAlerts = async (alerts) => {
      await Promise.all(
        (alerts || []).map(({ id, name, quantity }) =>
          notifyAdmins({
            title: quantity === 0 ? "Book out of stock" : "Book low on stock",
            message: quantity === 0
              ? `"${name}" is now out of stock (synced from the stock sheet).`
              : `"${name}" has only ${quantity} left in stock (synced from the stock sheet).`,
            type: quantity === 0 ? "book_out_of_stock" : "book_low_stock",
            link: `/dashboard/updateBook/${id}`,
          })
        )
      );
    };

    app.post("/admin/sync-google-sheet", verifyJWT, verifyAdmin, async (req, res) => {
      try {
        const dryRun = !!req.body?.dryRun;
        const result = await syncGoogleSheet(booksCollection, BOOK_SHEET_URL, { dryRun });
        if (!dryRun) await notifyLowStockAlerts(result.lowStockAlerts);
        res.send(result);
      } catch (err) {
        console.error("[sync-google-sheet] failed:", err);
        res.status(500).send({ error: true, message: err.message });
      }
    });

    // automatic trigger - called by Vercel Cron (see vercel.json). Not
    // admin-JWT protected since Vercel's scheduler doesn't carry a user
    // session; instead it must present the shared CRON_SECRET. No-ops
    // (403) for anyone else, so the sheet can't be synced by just knowing
    // this URL.
    app.get("/cron/sync-google-sheet", async (req, res) => {
      const authHeader = req.headers.authorization;
      if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
        return res.status(403).send({ error: true, message: "forbidden" });
      }
      try {
        const result = await syncGoogleSheet(booksCollection, BOOK_SHEET_URL);
        console.log("[cron sync-google-sheet]", result.totalRows, "rows,", result.updated, "updated,", result.created, "created");
        await notifyLowStockAlerts(result.lowStockAlerts);
        res.send(result);
      } catch (err) {
        console.error("[cron sync-google-sheet] failed:", err);
        res.status(500).send({ error: true, message: err.message });
      }
    });

    // pre-order requests, quotes and settings (see preorders.js)
    registerPreorderRoutes(app, {
      db: client.db("bookOceanBdDB"),
      verifyJWT,
      verifyAdmin,
      usersCollection,
      ordersCollection,
      booksCollection,
      rateLimitsCollection: emailRateLimitsCollection,
      createNotification,
      notifyAdmins,
    });

    // Send a ping to confirm a successful connection
    await client.db("admin").command({ ping: 1 });
    console.log(
      "Pinged your deployment. You successfully connected to MongoDB!"
    );
  } finally {
    // Ensures that the client will close when you finish/error
    // await client.close();
  }
}
run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("Book Ocean BD server running");
});

// Catches every error from the routes above (see wrapAsync near the top)
// so a bad request gets an error response instead of crashing the server.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err?.name === "BSONError" || err?.name === "BSONTypeError") {
    return res.status(400).send({ error: true, message: "invalid id" });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).send({ error: true, message: "invalid JSON" });
  }
  console.error(`[error] ${req.method} ${req.originalUrl}:`, err);
  if (res.headersSent) return;
  res.status(500).send({ error: true, message: "Something went wrong" });
});

// last line of defence - log instead of letting Node exit
process.on("unhandledRejection", (err) => {
  console.error("[unhandledRejection]", err);
});
app.listen(port, () => {
  console.log(`Book OCean BD server running ${port}`);
});
