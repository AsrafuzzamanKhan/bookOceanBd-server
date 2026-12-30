// Pre-order advance payments (bKash / Nagad "Send Money"), checked by hand.
//
// Kept apart from preorders.js on purpose: today an admin checks each
// payment in the shop's bKash/Nagad app ("manual" provider). The official
// bKash payment gateway can later replace the submit + check steps here
// without touching the pre-order flow.
//
// Rules followed here:
// - the website never sends money; refunds are only recorded by an admin;
// - never ask for or store PINs, OTPs or card numbers (only the TrxID and
//   the last 4 digits of the sender's number);
// - TrxIDs never go into URLs, notifications or logs;
// - each TrxID can be used once: a unique index on (method, trxId) for
//   every submission that still "holds" its TrxID (locked: true);
// - amounts expected are worked out on the server from the accepted quote.
const { ObjectId } = require("mongodb");

const METHODS = ["bkash", "nagad"];
const METHOD_LABEL = { bkash: "bKash", nagad: "Nagad" };
// trimmed, capital letters, letters and numbers only
const TRX_RE = /^[A-Z0-9]{6,20}$/;
const normalizeTrxId = (v) => (typeof v === "string" ? v.trim().toUpperCase() : "");
const LAST4_RE = /^\d{4}$/;
// payment states in which the customer may (re)send a payment
const CAN_PAY = ["awaiting_payment", "expired", "rejected", "underpaid"];
const REFUND_METHODS = ["bkash", "nagad", "cash"];
const DAY = 24 * 60 * 60 * 1000;

const received = (p) => p.payment?.received || 0;
const advanceDue = (p) => Math.max(0, (p.accepted?.advance || 0) - received(p));

// The cash-out charge added on top of a payment (owner's rule, round
// amounts set in Pre-order settings). Same for bKash and Nagad. It covers
// the shop's cash-out fee and is never counted toward the order.
function cashOutCharge(amount, settings) {
  if (!(amount > 0)) return 0;
  const pick = amount >= 1000 ? settings.cashOutCharge1000 : amount >= 500 ? settings.cashOutCharge500 : settings.cashOutChargeUnder500;
  return Number.isInteger(pick) && pick > 0 ? pick : 0;
}
// what counts toward the order out of an amount received
const towardOrder = (amount, pay) => Math.max(0, amount - (pay.charge || 0));

// What the customer sees about paying. The shop's numbers are shown only
// here, to someone who can already open this pre-order, and only while a
// payment is needed.
function paymentView(p, settings) {
  if (!p.accepted || !(p.accepted.advance > 0)) return null;
  const canPay = p.status === "accepted" && CAN_PAY.includes(p.paymentStatus);
  const sendAction = settings.bkashAccountType === "merchant" ? "Payment" : "Send Money";
  const due = advanceDue(p);
  const charge = canPay ? cashOutCharge(due, settings) : 0;
  return {
    advance: p.accepted.advance,
    received: received(p),
    due,
    charge,
    toSend: due + charge,
    dueOnDelivery: p.accepted.total - received(p),
    dueBy: p.accepted.paymentDueBy || null,
    late: !!(p.accepted.paymentDueBy && new Date() > new Date(p.accepted.paymentDueBy)),
    canPay,
    checkingTime: settings.paymentCheckingTime,
    note: p.payment?.note || "",
    methods: canPay
      ? [
          settings.bkashNumber && { method: "bkash", label: "bKash", number: settings.bkashNumber, action: sendAction },
          settings.nagadNumber && { method: "nagad", label: "Nagad", number: settings.nagadNumber, action: "Send Money" },
        ].filter(Boolean)
      : [],
  };
}

function createPayments({ db, preorders }) {
  const payments = db.collection("preorderPayments");

  Promise.all([
    // the "each TrxID once" rule. A submission sent back for correction
    // releases its TrxID (locked removed) so the customer can fix a typo.
    payments.createIndex(
      { method: 1, trxId: 1 },
      { unique: true, partialFilterExpression: { locked: true }, name: "trxId_once" }
    ),
    payments.createIndex({ status: 1, submittedAt: 1 }),
    payments.createIndex({ preorderId: 1, submittedAt: -1 }),
  ]).catch((err) => console.error("Failed to create pre-order payment indexes:", err));

  // An unpaid advance past its time limit shows as "Expired". The customer
  // can still send it: late payments go to an admin, never auto-rejected.
  const expireLatePayments = async (filter = {}) => {
    const now = new Date();
    await preorders.updateMany(
      { ...filter, status: "accepted", paymentStatus: "awaiting_payment", "accepted.paymentDueBy": { $lte: now } },
      {
        $set: { paymentStatus: "expired", updatedAt: now },
        $push: { paymentEvents: { at: now, by: "system", from: "awaiting_payment", to: "expired", note: "Payment time limit passed" } },
      }
    );
  };

  const listForPreorder = (preorderId) =>
    payments.find({ preorderId }).sort({ submittedAt: -1 }).limit(50).toArray();

  function registerRoutes(app, h) {
    const { adminOnly, byId, findByNumber, canAccess, customerView, getSettings, isRateLimited, notFound, createNotification, notifyAdmins } = h;

    const notifyCustomer = (p, title, message) => {
      if (!p.customer?.email) return;
      createNotification({ email: p.customer.email, title, message: `${p.number}: ${message}`, type: "preorder_payment", link: `/pre-order/status/?n=${p.number}` });
    };

    // ---------- customer: send the TrxID ----------
    app.post("/preorders/:number/payments", async (req, res) => {
      const p = await findByNumber(req.params.number);
      const actor = p && canAccess(req, p);
      if (!actor) return notFound(res);
      const settings = await getSettings();
      if (!p.accepted || !(p.accepted.advance > 0) || p.status !== "accepted") {
        return res.status(409).send({ error: true, message: "No payment is needed for this pre-order right now." });
      }
      if (!CAN_PAY.includes(p.paymentStatus)) {
        const msg = p.paymentStatus === "under_review"
          ? "We already have your payment details and are checking them."
          : "No payment is needed for this pre-order right now.";
        return res.status(409).send({ error: true, code: p.paymentStatus, message: msg });
      }

      const b = req.body || {};
      const method = METHODS.includes(b.method) ? b.method : null;
      const trxId = normalizeTrxId(b.trxId);
      const senderLast4 = typeof b.senderLast4 === "string" ? b.senderLast4.trim() : "";
      // the amount to send is fixed by the server (advance + cash-out
      // charge); the customer can't change it. Any amount in the request is
      // ignored. The admin enters what actually arrived, and that sets the
      // amount due on delivery.
      const due = advanceDue(p);
      const charge = cashOutCharge(due, settings);
      const amountSent = due + charge;
      const errors = {};
      if (!method || !(method === "bkash" ? settings.bkashNumber : settings.nagadNumber)) errors.method = "Choose bKash or Nagad.";
      if (!TRX_RE.test(trxId)) errors.trxId = "Enter the TrxID from your payment message: letters and numbers only.";
      if (!LAST4_RE.test(senderLast4)) errors.senderLast4 = "Enter the last 4 digits of the number you paid from.";
      if (Object.keys(errors).length) return res.status(400).send({ error: true, message: "Please fix the highlighted fields.", errors });

      if (await isRateLimited("preorder-payment", p.number, req, { perKey: 5, perIp: 20 })) {
        return res.status(429).send({ error: true, message: "Too many tries. Please wait an hour or contact us." });
      }

      const now = new Date();
      const late = !!(p.accepted.paymentDueBy && now > new Date(p.accepted.paymentDueBy));
      const doc = {
        preorderId: p._id,
        number: p.number,
        provider: "manual",
        method,
        trxId,
        senderLast4,
        amountSent,
        expected: due, // the advance part only
        charge, // cash-out charge on top
        toSend: due + charge,
        orderTotal: p.accepted.total,
        receivedBefore: received(p),
        status: "pending",
        locked: true,
        late,
        submittedAt: now,
        submittedBy: actor,
      };
      let inserted;
      try {
        inserted = await payments.insertOne(doc);
      } catch (err) {
        if (err?.code === 11000) {
          return res.status(409).send({ error: true, code: "duplicate_trx", errors: { trxId: "This TrxID has already been used. Please check it and try again." }, message: "This TrxID has already been used." });
        }
        throw err;
      }
      const result = await preorders.findOneAndUpdate(
        { _id: p._id, status: "accepted", paymentStatus: { $in: CAN_PAY } },
        {
          $set: { paymentStatus: "under_review", "payment.note": "", updatedAt: now },
          $push: { paymentEvents: { at: now, by: actor, from: p.paymentStatus, to: "under_review", note: late ? "Payment sent after the time limit" : "Payment sent" } },
        },
        { returnDocument: "after" }
      );
      if (!result) {
        // someone else changed it a moment ago (e.g. a second submission)
        await payments.deleteOne({ _id: inserted.insertedId });
        return res.status(409).send({ error: true, message: "This pre-order changed meanwhile. Please refresh the page." });
      }
      notifyAdmins({
        title: late ? "Late pre-order payment to check" : "Pre-order payment to check",
        message: `${p.number}: ${METHOD_LABEL[method]} ৳${amountSent.toLocaleString("en-US")} (advance ৳${due.toLocaleString("en-US")}${charge ? ` + charge ৳${charge}` : ""})`,
        type: "admin_preorder_payment",
        link: "/dashboard/preorderPayments",
      });
      res.send(customerView(result, settings));
    });

    // ---------- admin: payments to check ----------
    app.post("/admin/preorder-payments/list", ...adminOnly, async (req, res) => {
      const status = ["pending", "approved", "mismatch", "rejected", "correction"].includes(req.body?.status) ? req.body.status : "pending";
      // newest first on every tab (owner's choice)
      const items = await payments.find({ status }).sort({ submittedAt: -1 }).limit(200).toArray();
      const pos = await preorders
        .find({ _id: { $in: items.map((i) => i.preorderId) } }, { projection: { number: 1, status: 1, paymentStatus: 1, "customer.name": 1, "accepted.advance": 1 } })
        .toArray();
      const byPo = new Map(pos.map((x) => [String(x._id), x]));
      res.send({
        items: items.map((i) => {
          const po = byPo.get(String(i.preorderId));
          return { ...i, customerName: po?.customer?.name || "", preorderStatus: po?.status, paymentStatus: po?.paymentStatus };
        }),
      });
    });

    // load a pending payment and its pre-order, both still waiting for a check
    const loadPending = async (req, res) => {
      const _id = byId(req.params.id);
      const pay = _id && (await payments.findOne({ _id }));
      if (!pay) { res.status(404).send({ error: true, message: "Not found" }); return null; }
      const p = await preorders.findOne({ _id: pay.preorderId });
      if (!p) { res.status(404).send({ error: true, message: "Not found" }); return null; }
      return { pay, p };
    };
    const amountChecks = (b) => {
      const errors = {};
      const amount = typeof b.amountReceived === "number" ? b.amountReceived : Number(String(b.amountReceived ?? "").trim() || NaN);
      if (!Number.isInteger(amount) || amount < 1 || amount > 500000) errors.amountReceived = "Enter the amount you received, in whole taka.";
      if (b.foundInAccount !== true) errors.foundInAccount = "Tick this after you've found the payment in our account.";
      return { amount, errors };
    };
    const stillWaiting = (pay, p) => pay.status === "pending" && p.status === "accepted" && p.paymentStatus === "under_review";

    app.post("/admin/preorder-payments/:id/approve", ...adminOnly, async (req, res) => {
      const loaded = await loadPending(req, res);
      if (!loaded) return;
      const { pay, p } = loaded;
      // approving twice has no extra effect
      if (pay.status === "approved") return res.send({ already: true, payment: pay, preorder: p });
      const { amount, errors } = amountChecks(req.body || {});
      if (Object.keys(errors).length) return res.status(400).send({ error: true, message: "Please fix the highlighted fields.", errors });
      if (!stillWaiting(pay, p)) return res.status(409).send({ error: true, message: "This payment is no longer waiting for a check. Please reload." });
      // the owner's rule: confirm with what was actually received and take it
      // off the total; the rest is paid on delivery. It can't be more than
      // what is left of the total.
      // the cash-out charge is kept by the shop, not counted toward the order
      const credited = towardOrder(amount, pay);
      const left = Math.max(0, p.accepted.total - received(p));
      if (credited > left) {
        return res.status(400).send({ error: true, errors: { amountReceived: `That's more than the order total. At most ৳${(left + (pay.charge || 0)).toLocaleString("en-US")} can be received${pay.charge ? `, including the ৳${pay.charge} charge` : ""}.` }, message: "Please fix the highlighted fields." });
      }
      const now = new Date();
      const by = req.decoded.email;
      const updatedPay = await payments.findOneAndUpdate(
        { _id: pay._id, status: "pending" },
        { $set: { status: "approved", amountReceived: amount, credited, foundInAccount: true, reviewedAt: now, reviewedBy: by } },
        { returnDocument: "after" }
      );
      if (!updatedPay) {
        const again = await payments.findOne({ _id: pay._id });
        if (again?.status === "approved") return res.send({ already: true, payment: again, preorder: await preorders.findOne({ _id: p._id }) });
        return res.status(409).send({ error: true, message: "This payment changed meanwhile. Please reload." });
      }
      const result = await preorders.findOneAndUpdate(
        { _id: p._id, status: "accepted", paymentStatus: "under_review" },
        {
          $set: { status: "confirmed", paymentStatus: "paid", "payment.note": "", updatedAt: now },
          $inc: { "payment.received": credited },
          $push: {
            history: { from: "accepted", to: "confirmed", at: now, by, note: "Advance received" },
            paymentEvents: { at: now, by, from: "under_review", to: "paid", note: `Approved ৳${amount.toLocaleString("en-US")} (${METHOD_LABEL[pay.method]})${pay.charge ? `, ৳${credited.toLocaleString("en-US")} after the ৳${pay.charge} charge` : ""}${credited !== pay.expected ? `; advance was ৳${pay.expected.toLocaleString("en-US")}` : ""}` },
          },
        },
        { returnDocument: "after" }
      );
      if (!result) {
        await payments.updateOne({ _id: pay._id }, { $set: { status: "pending" }, $unset: { amountReceived: "", credited: "", foundInAccount: "", reviewedAt: "", reviewedBy: "" } });
        return res.status(409).send({ error: true, message: "The pre-order changed meanwhile. Please reload." });
      }
      const onDelivery = Math.max(0, p.accepted.total - received(p) - credited);
      const chargeNote = pay.charge && amount > credited ? ` (including the ৳${amount - credited} cash-out charge)` : "";
      notifyCustomer(p, "Payment received: pre-order confirmed", `we received ৳${amount.toLocaleString("en-US")}${chargeNote} and confirmed your pre-order. Pay ৳${onDelivery.toLocaleString("en-US")} on delivery.`);
      res.send({ payment: updatedPay, preorder: result });
    });

    // less than the advance and the admin wants the rest first: record what
    // came in and ask the customer to send the remainder (not confirmed yet).
    // Any other amount is confirmed with Approve.
    app.post("/admin/preorder-payments/:id/mismatch", ...adminOnly, async (req, res) => {
      const loaded = await loadPending(req, res);
      if (!loaded) return;
      const { pay, p } = loaded;
      const { amount, errors } = amountChecks(req.body || {});
      const credited = towardOrder(amount, pay);
      if (!errors.amountReceived && credited >= pay.expected) errors.amountReceived = "This covers the advance. Use Confirm instead.";
      if (Object.keys(errors).length) return res.status(400).send({ error: true, message: "Please fix the highlighted fields.", errors });
      if (!stillWaiting(pay, p)) return res.status(409).send({ error: true, message: "This payment is no longer waiting for a check. Please reload." });
      const now = new Date();
      const by = req.decoded.email;
      const to = credited < pay.expected ? "underpaid" : "overpaid";
      const short = pay.expected - credited;
      const restCharge = to === "underpaid" ? cashOutCharge(short, await getSettings()) : 0;
      const note = to === "underpaid"
        ? `We received ৳${amount.toLocaleString("en-US")}${pay.charge ? ` (৳${credited.toLocaleString("en-US")} after the ৳${pay.charge} cash-out charge)` : ""}. Please send the remaining ৳${short.toLocaleString("en-US")}${restCharge ? ` plus the ৳${restCharge} cash-out charge: ৳${(short + restCharge).toLocaleString("en-US")} in all` : ""}.`
        : `We received ৳${amount.toLocaleString("en-US")}, ৳${(-short).toLocaleString("en-US")} more than the advance. We'll take it off the amount due on delivery.`;
      const updatedPay = await payments.findOneAndUpdate(
        { _id: pay._id, status: "pending" },
        { $set: { status: "mismatch", amountReceived: amount, credited, foundInAccount: true, reviewedAt: now, reviewedBy: by } },
        { returnDocument: "after" }
      );
      if (!updatedPay) return res.status(409).send({ error: true, message: "This payment changed meanwhile. Please reload." });
      const result = await preorders.findOneAndUpdate(
        { _id: p._id, status: "accepted", paymentStatus: "under_review" },
        {
          $set: { paymentStatus: to, "payment.note": note, updatedAt: now },
          $inc: { "payment.received": credited },
          $push: { paymentEvents: { at: now, by, from: "under_review", to, note: `Received ৳${amount.toLocaleString("en-US")}${pay.charge ? ` (৳${credited.toLocaleString("en-US")} after the ৳${pay.charge} charge)` : ""}, expected ৳${pay.expected.toLocaleString("en-US")}` } },
        },
        { returnDocument: "after" }
      );
      if (!result) {
        await payments.updateOne({ _id: pay._id }, { $set: { status: "pending" }, $unset: { amountReceived: "", credited: "", foundInAccount: "", reviewedAt: "", reviewedBy: "" } });
        return res.status(409).send({ error: true, message: "The pre-order changed meanwhile. Please reload." });
      }
      notifyCustomer(p, to === "underpaid" ? "Please send the rest of the advance" : "We received more than the advance", note);
      res.send({ payment: updatedPay, preorder: result });
    });

    // reject (reason required): the TrxID stays used; the customer may send a new payment
    // correct (note required): the TrxID is released so the customer can fix it
    const closeWith = (kind) => async (req, res) => {
      const loaded = await loadPending(req, res);
      if (!loaded) return;
      const { pay, p } = loaded;
      const note = typeof req.body?.note === "string" ? req.body.note.replace(/\s+/g, " ").trim().slice(0, 300) : "";
      if (!note) {
        return res.status(400).send({ error: true, errors: { note: kind === "reject" ? "Give the reason for the customer." : "Tell the customer what to correct." }, message: "A note is required." });
      }
      if (!stillWaiting(pay, p)) return res.status(409).send({ error: true, message: "This payment is no longer waiting for a check. Please reload." });
      const now = new Date();
      const by = req.decoded.email;
      const updatedPay = await payments.findOneAndUpdate(
        { _id: pay._id, status: "pending" },
        kind === "reject"
          ? { $set: { status: "rejected", reason: note, reviewedAt: now, reviewedBy: by } }
          : { $set: { status: "correction", reason: note, reviewedAt: now, reviewedBy: by }, $unset: { locked: "" } },
        { returnDocument: "after" }
      );
      if (!updatedPay) return res.status(409).send({ error: true, message: "This payment changed meanwhile. Please reload." });
      const to = kind === "reject" ? "rejected" : "awaiting_payment";
      const result = await preorders.findOneAndUpdate(
        { _id: p._id, status: "accepted", paymentStatus: "under_review" },
        {
          $set: { paymentStatus: to, "payment.note": note, updatedAt: now },
          $push: { paymentEvents: { at: now, by, from: "under_review", to, note: kind === "reject" ? `Rejected: ${note}` : `Correction asked: ${note}` } },
        },
        { returnDocument: "after" }
      );
      if (!result) {
        await payments.updateOne({ _id: pay._id }, { $set: { status: "pending", locked: true }, $unset: { reason: "", reviewedAt: "", reviewedBy: "" } });
        return res.status(409).send({ error: true, message: "The pre-order changed meanwhile. Please reload." });
      }
      notifyCustomer(p, kind === "reject" ? "Payment not accepted" : "Please check your payment details", note);
      res.send({ payment: updatedPay, preorder: result });
    };
    app.post("/admin/preorder-payments/:id/reject", ...adminOnly, closeWith("reject"));
    app.post("/admin/preorder-payments/:id/correction", ...adminOnly, closeWith("correction"));

    // ---------- admin: record a refund (money is sent by hand, never by the website) ----------
    app.post("/admin/preorders/:id/refund", ...adminOnly, async (req, res) => {
      const _id = byId(req.params.id);
      const p = _id && (await preorders.findOne({ _id }));
      if (!p) return res.status(404).send({ error: true, message: "Not found" });
      if (p.paymentStatus !== "refund_due") return res.status(409).send({ error: true, message: "No refund is due for this pre-order." });
      const b = req.body || {};
      const max = received(p) || p.accepted?.advance || 0;
      const amount = typeof b.amount === "number" ? b.amount : Number(String(b.amount ?? "").trim() || NaN);
      const method = REFUND_METHODS.includes(b.method) ? b.method : null;
      const trxId = normalizeTrxId(b.trxId);
      const refundedAt = typeof b.refundedAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.refundedAt) ? new Date(`${b.refundedAt}T00:00:00Z`) : null;
      const errors = {};
      if (!Number.isInteger(amount) || amount < 1 || amount > max) errors.amount = `Enter the amount refunded: ৳1 to ৳${max.toLocaleString("en-US")}.`;
      if (!method) errors.method = "Choose how you refunded.";
      if (method && method !== "cash" && !TRX_RE.test(trxId)) errors.trxId = "Enter the refund TrxID: letters and numbers only.";
      if (!refundedAt || Number.isNaN(refundedAt.getTime()) || refundedAt > new Date(Date.now() + DAY)) errors.refundedAt = "Enter the date you sent the refund (not in the future).";
      if (Object.keys(errors).length) return res.status(400).send({ error: true, message: "Please fix the highlighted fields.", errors });
      const now = new Date();
      const by = req.decoded.email;
      const result = await preorders.findOneAndUpdate(
        { _id, paymentStatus: "refund_due" },
        {
          $set: {
            paymentStatus: "refunded",
            "refund.amount": amount,
            "refund.method": method,
            "refund.trxId": method === "cash" ? null : trxId,
            "refund.refundedAt": refundedAt,
            "refund.recordedBy": by,
            "refund.recordedAt": now,
            updatedAt: now,
          },
          $push: { paymentEvents: { at: now, by, from: "refund_due", to: "refunded", note: `Refunded ৳${amount.toLocaleString("en-US")} by ${method === "cash" ? "cash" : METHOD_LABEL[method]}` } },
        },
        { returnDocument: "after" }
      );
      if (!result) return res.status(409).send({ error: true, message: "This pre-order changed meanwhile. Please reload." });
      notifyCustomer(p, "Refund sent", `we sent your refund of ৳${amount.toLocaleString("en-US")}.`);
      res.send(result);
    });
  }

  return { payments, expireLatePayments, listForPreorder, registerRoutes };
}

module.exports = { createPayments, paymentView, cashOutCharge, normalizeTrxId, TRX_RE, METHODS };
