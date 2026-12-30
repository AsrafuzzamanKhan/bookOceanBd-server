// "Tell me when it's back" for out-of-stock books.
//
// A customer leaves their name and phone (email optional) once per book.
// When the book is in stock again, the admin page lists who to contact.
// Whether a book is back is worked out when the list is read, so the
// existing stock code (edit book, Google Sheet sync, orders) is untouched.
// Emails go out only when an admin presses "Email the people waiting",
// using the existing Gmail sender; nothing is sent on its own.
const { ObjectId } = require("mongodb");

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const cleanText = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const inStock = (book) => !!book && book.available === "true" && Number(book.price) > 0;
const bookLink = (site, book) => `${site}/book/${encodeURIComponent(String(book.name || "book").replace(/\s/g, "_"))}/${book._id}`;

function registerBackInStock(app, deps) {
  const { db, booksCollection, adminOnly, isRateLimited, normalizeBdPhone, BD_PHONE_RE, optionalEmail, mailer } = deps;
  const waitlist = db.collection("backInStock");

  Promise.all([
    // once per book per phone number
    waitlist.createIndex({ bookId: 1, phone: 1 }, { unique: true }),
    waitlist.createIndex({ status: 1, createdAt: -1 }),
  ]).catch((err) => console.error("Failed to create back-in-stock indexes:", err));

  // ---------- customer ----------
  app.post("/books/:id/notify-me", async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) return res.status(404).send({ error: true, message: "Book not found." });
    const book = await booksCollection.findOne({ _id: new ObjectId(id) }, { projection: { name: 1, available: 1, price: 1 } });
    if (!book) return res.status(404).send({ error: true, message: "Book not found." });
    const b = req.body || {};
    // simple spam trap: real people never fill in the hidden "website" field
    if (cleanText(b.website, 200)) return res.send({ ok: true });
    if (inStock(book)) return res.status(409).send({ error: true, code: "in_stock", message: "Good news: this book is in stock now." });

    const name = cleanText(b.name, 60);
    const phone = normalizeBdPhone(typeof b.phone === "string" ? b.phone : "");
    const email = cleanText(b.email, 254).toLowerCase();
    const errors = {};
    if (name.length < 2) errors.name = "Enter your name.";
    if (!BD_PHONE_RE.test(phone)) errors.phone = "Enter a valid Bangladeshi mobile number, e.g. 01712345678.";
    if (email && !EMAIL_RE.test(email)) errors.email = "Enter a valid email address, or leave it empty.";
    if (Object.keys(errors).length) return res.status(400).send({ error: true, message: "Please fix the highlighted fields.", errors });

    if (await isRateLimited("back-in-stock", phone, req, { perKey: 10, perIp: 30 })) {
      return res.status(429).send({ error: true, message: "Too many tries. Please wait an hour." });
    }
    const now = new Date();
    try {
      await waitlist.insertOne({
        bookId: book._id,
        bookName: book.name,
        name,
        phone,
        email: email || null,
        account: optionalEmail(req),
        status: "waiting",
        createdAt: now,
      });
    } catch (err) {
      if (err?.code === 11000) return res.send({ ok: true, already: true });
      throw err;
    }
    res.send({ ok: true });
  });

  // ---------- admin ----------
  // grouped by book; books that are back in stock come first
  app.post("/admin/back-in-stock/list", ...adminOnly, async (req, res) => {
    const status = ["waiting", "contacted"].includes(req.body?.status) ? req.body.status : "waiting";
    const rows = await waitlist.find({ status }).sort({ createdAt: 1 }).limit(2000).toArray();
    const ids = [...new Set(rows.map((r) => String(r.bookId)))].map((x) => new ObjectId(x));
    const books = await booksCollection.find({ _id: { $in: ids } }, { projection: { name: 1, author: 1, available: 1, price: 1, quantity: 1, thumbnail: 1, image: 1 } }).toArray();
    const byId = new Map(books.map((bk) => [String(bk._id), bk]));
    const groups = new Map();
    for (const r of rows) {
      const key = String(r.bookId);
      if (!groups.has(key)) {
        const bk = byId.get(key);
        groups.set(key, {
          bookId: key,
          bookName: bk?.name || r.bookName,
          author: bk?.author || "",
          thumbnail: bk?.thumbnail || bk?.image || "",
          deleted: !bk,
          inStock: inStock(bk),
          quantity: typeof bk?.quantity === "number" ? bk.quantity : null,
          people: [],
        });
      }
      groups.get(key).people.push({ _id: r._id, name: r.name, phone: r.phone, email: r.email, createdAt: r.createdAt, emailedAt: r.emailedAt || null, contactedAt: r.contactedAt || null, contactedBy: r.contactedBy || null });
    }
    const list = [...groups.values()].sort((a, b) => Number(b.inStock) - Number(a.inStock) || b.people.length - a.people.length);
    res.send({ groups: list, emailReady: !!mailer.isEmailConfigured });
  });

  app.post("/admin/back-in-stock/contacted", ...adminOnly, async (req, res) => {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter((x) => typeof x === "string" && ObjectId.isValid(x)).slice(0, 500).map((x) => new ObjectId(x));
    if (!ids.length) return res.status(400).send({ error: true, message: "Choose who you contacted." });
    const now = new Date();
    const r = await waitlist.updateMany({ _id: { $in: ids }, status: "waiting" }, { $set: { status: "contacted", contactedAt: now, contactedBy: req.decoded.email } });
    res.send({ updated: r.modifiedCount });
  });

  // emails everyone waiting for this book who left an email and wasn't emailed yet
  app.post("/admin/back-in-stock/email", ...adminOnly, async (req, res) => {
    const id = req.body?.bookId;
    if (typeof id !== "string" || !ObjectId.isValid(id)) return res.status(404).send({ error: true, message: "Book not found." });
    if (!mailer.isEmailConfigured) return res.status(503).send({ error: true, message: "Email isn't set up on the server, so please contact them by phone." });
    const book = await booksCollection.findOne({ _id: new ObjectId(id) }, { projection: { name: 1, available: 1, price: 1 } });
    if (!book) return res.status(404).send({ error: true, message: "Book not found." });
    if (!inStock(book)) return res.status(409).send({ error: true, message: "This book isn't in stock yet." });
    const people = await waitlist.find({ bookId: book._id, status: "waiting", email: { $ne: null }, emailedAt: { $exists: false } }).limit(200).toArray();
    let sent = 0;
    let failed = 0;
    for (const person of people) {
      try {
        await mailer.sendBackInStockEmail(person.email, { name: person.name, bookName: book.name, bookUrl: bookLink(mailer.SITE_URL, book) });
        await waitlist.updateOne({ _id: person._id }, { $set: { emailedAt: new Date(), emailedBy: req.decoded.email } });
        sent += 1;
      } catch (err) {
        failed += 1;
        console.error("[back-in-stock] email failed:", err?.message); // no address in the log
      }
    }
    res.send({ sent, failed });
  });

  // how many books with people waiting are back in stock (for the admin banner)
  const countReady = async () => {
    // (aggregate, not distinct: the Stable API "strict" connection refuses distinct)
    const ids = (await waitlist.aggregate([{ $match: { status: "waiting" } }, { $group: { _id: "$bookId" } }]).toArray()).map((d) => d._id);
    if (!ids.length) return 0;
    const books = await booksCollection.find({ _id: { $in: ids } }, { projection: { available: 1, price: 1 } }).toArray();
    return books.filter(inStock).length;
  };

  return { countReady };
}

module.exports = { registerBackInStock };
