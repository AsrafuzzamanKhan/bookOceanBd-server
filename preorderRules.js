// Pre-order rules shown to customers (English only, at the owner's request).
//
// When a customer accepts a quote, the rules version is saved on the
// pre-order, so a later wording change never alters what they agreed to.
// Change RULES_VERSION whenever the wording below changes.
const RULES_VERSION = "2026-12-30.4";

// The advance is 20-50% of the book price; the admin picks the exact % in
// each quote. Pass advancePercent for a quote's own %, or null for the
// general page, which shows the range.
const ADVANCE_RANGE = [20, 50];

// Owner's policy: every pre-order needs a 20-50% advance, so the advance
// rules are always shown. (advanceEnabled only switches on the website's own
// payment tracking; until then the shop collects and checks it by hand.)
// settings: { quoteValidDays, advancePercent }
function buildRules(settings) {
  const days = settings.quoteValidDays;
  const percent = settings.advancePercent;
  const [min, max] = ADVANCE_RANGE;
  const pctEn = percent ? `${percent}%` : `${min}–${max}%`;

  const en = [
    "We bring books from Amazon USA, UK and India.",
    "A request is free and is not an order.",
    `A quote shows the price, delivery charge and estimated arrival, and is valid for ${days} day${days === 1 ? "" : "s"}.`,
    "The price we quote is final, in Bangladeshi taka, and includes currency conversion and shipping. We convert at the exchange rate on the day we set the price.",
    "A pre-order starts only after we confirm it.",
    `You must pay an advance of ${pctEn} of the book price by bKash or Nagad (Send Money). We tell you the exact amount with your quote. The rest is paid in cash on delivery.`,
    "Arrival time is an estimate. We will tell you about delays.",
    "The confirmed price will not increase unless you agree. If you do not agree, you can cancel for free.",
    "You can cancel for free until your pre-order is confirmed. We confirm it once we receive your advance. After that, the order cannot be cancelled, exchanged or switched to another book, except in the cases in these rules.",
    "If we cannot get the book, we will cancel it at no cost to you and refund any advance in full within 10 days, using the same payment method, with no fees.",
    "If the book is more than 14 days later than the latest estimated date, you can cancel for free and get a full refund of any advance.",
    "If the book is damaged or wrong, tell us within 3 days of delivery and send photos, and we will accept a return. Pre-ordered books cannot be returned for a change of mind.",
    "We will ask you first if the edition, language or format is different.",
  ];

  // the advance wording differs, so it is part of the saved version
  return { version: `${RULES_VERSION}-adv${percent || `${min}-${max}`}`, en };
}

module.exports = { RULES_VERSION, buildRules };
