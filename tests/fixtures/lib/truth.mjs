import { makeRng } from './prng.mjs';

export const ACCOUNTS = ['business_checking', 'savings', 'business_credit_card', 'personal_credit_card'];

// Real-estate Schedule C expense categories. high_risk marks IRS-scrutinized ones.
export const CATEGORIES = {
  dues_subscriptions: { highRisk: false },
  advertising: { highRisk: false },
  commissions_fees: { highRisk: false },
  office_expense: { highRisk: false },
  car_and_truck: { highRisk: true },
  travel: { highRisk: true },
  meals: { highRisk: true },
  photography_contract_labor: { highRisk: false },
  staging: { highRisk: false },
  phone_internet: { highRisk: false },
  professional_services: { highRisk: false },
  bank_fees: { highRisk: false },
};

const LARGE_THRESHOLD = 2500;
const round2 = (n) => Math.round(n * 100) / 100;

// Vendor pools per category (clean names; mangled later at render time).
const VENDORS = {
  dues_subscriptions: ['Local MLS Dues', 'National Assoc of Realtors', 'Supra Lockbox', 'Realtor Assoc Fee'],
  advertising: ['Zillow Premier Agent', 'Realtor.com Leads', 'Facebook Ads', 'Yard Sign Co', 'Google Ads'],
  commissions_fees: ['Re/Max Referral, LLC', 'Brokerage Split Fee', 'Agent Referral Network'],
  office_expense: ['Office Depot', 'Staples', 'Amazon Business', 'UPS Store'],
  car_and_truck: ['Shell', 'Chevron', 'Costco Gas', 'Jiffy Lube'],
  travel: ['Delta Air Lines', 'Marriott', 'Enterprise Rent-A-Car'],
  meals: ['Olive Garden', 'Starbucks', 'Panera Bread', 'Local Bistro'],
  photography_contract_labor: ['HDR Listing Photos', 'Drone Media LLC', 'Virtual Stager Co'],
  staging: ['Staged Homes Inc', 'Furniture Rental Co'],
  phone_internet: ['Verizon Wireless', 'Comcast Business', 'AT&T'],
  professional_services: ['E&O Insurance Co', 'State License Renewal', 'CE Course Provider'],
  bank_fees: ['Monthly Service Fee', 'Wire Transfer Fee'],
};

const NOISE_VENDORS = ['Whole Foods', 'Netflix', 'Spotify', 'Target', 'Walgreens', 'Chipotle', 'Uber', 'Home Depot'];

export function buildTruth(seed) {
  const rng = makeRng(seed);
  const out = [];
  let counters = Object.create(null);
  const id = (acct) => {
    const key = acct;
    counters[key] = (counters[key] || 0) + 1;
    return `${acct}-${String(counters[key]).padStart(4, '0')}`;
  };
  const add = (rec) => { out.push({ ...rec, txn_id: id(rec.account) }); };
  const date = (m, d, y = 2025) => ({ y, m, d });

  // --- 1. Commission income: irregular, large, into business checking (12 deposits) ---
  const incomeMonths = [1, 2, 2, 4, 5, 6, 7, 9, 10, 10, 11, 12];
  for (const m of incomeMonths) {
    const amt = round2(2500 + rng.next() * 12000);
    add({ account: 'business_checking', date: date(m, rng.int(3, 27)), vendor: 'Commission Deposit',
      amount: amt, category: null, flags: ['income'] });
  }
  // one ambiguous deposit needing classification
  add({ account: 'business_checking', date: date(8, 14), vendor: 'Deposit',
    amount: round2(900 + rng.next() * 600), category: null, flags: ['income', 'income_needs_classification'] });
  add({ account: 'business_checking', date: date(3, 22), vendor: 'Zelle from J. Smith',
    amount: 1500, category: null, flags: ['income', 'income_needs_classification'] });
  add({ account: 'savings', date: date(6, 1), vendor: 'Misc Deposit',
    amount: 750, category: null, flags: ['income', 'income_needs_classification'] });

  // --- 2. Per-category expenses on the business credit card (negative = outflow) ---
  const catPlan = {
    dues_subscriptions: 6, advertising: 10, commissions_fees: 4, office_expense: 8,
    car_and_truck: 9, travel: 3, meals: 10, photography_contract_labor: 5,
    staging: 4, phone_internet: 6, professional_services: 4, bank_fees: 5,
  };
  for (const [cat, n] of Object.entries(catPlan)) {
    for (let i = 0; i < n; i++) {
      const base = catBaseAmount(cat, rng);
      const flags = [];
      if (CATEGORIES[cat].highRisk) flags.push('high_risk');
      const acct = pickExpenseAccount(cat, rng);
      add({ account: acct, date: date(rng.int(1, 12), rng.int(1, 28)),
        vendor: rng.pick(VENDORS[cat]), amount: -base, category: cat, flags });
    }
  }

  // --- 3. Large expenses (>= threshold): commission/staging/advertising big-ticket ---
  add({ account: 'business_credit_card', date: date(5, 9), vendor: 'Brokerage Annual Desk Fee',
    amount: -3200, category: 'commissions_fees', flags: ['large'] });
  add({ account: 'business_credit_card', date: date(8, 2), vendor: 'Staged Homes Inc',
    amount: -4500, category: 'staging', flags: ['large'] });
  add({ account: 'business_credit_card', date: date(3, 18), vendor: 'Zillow Premier Agent',
    amount: -2800, category: 'advertising', flags: ['large'] });
  add({ account: 'business_checking', date: date(10, 5), vendor: 'Drone Media LLC',
    amount: -2600, category: 'photography_contract_labor', flags: ['large'] });
  add({ account: 'business_credit_card', date: date(11, 20), vendor: 'Delta Air Lines',
    amount: -2900, category: 'travel', flags: ['large', 'high_risk'] });

  // --- 4. Mixed-use (phone/internet/vehicle: business + personal portion) ---
  for (const m of [2, 5, 8, 11]) {
    add({ account: 'business_credit_card', date: date(m, 12), vendor: 'Verizon Wireless',
      amount: -120, category: 'phone_internet', flags: ['mixed_use'] });
  }
  add({ account: 'business_checking', date: date(4, 3), vendor: 'Comcast Business',
    amount: -95, category: 'phone_internet', flags: ['mixed_use'] });
  add({ account: 'business_credit_card', date: date(7, 7), vendor: 'Costco Gas',
    amount: -180, category: 'car_and_truck', flags: ['mixed_use', 'high_risk'] });

  // --- 5. Personal card charges that are actually business (personal_on_biz) ---
  const pob = [
    { v: 'Office Depot', c: 'office_expense', a: -64.20 },
    { v: 'Starbucks', c: 'meals', a: -38.50, hr: true },
    { v: 'Shell', c: 'car_and_truck', a: -52.10, hr: true },
    { v: 'Local MLS Dues', c: 'dues_subscriptions', a: -45.00 },
    { v: 'Facebook Ads', c: 'advertising', a: -210.00 },
    { v: 'UPS Store', c: 'office_expense', a: -28.75 },
  ];
  for (const p of pob) {
    const flags = ['personal_on_biz'];
    if (p.hr) flags.push('high_risk');
    add({ account: 'personal_credit_card', date: date(rng.int(1, 12), rng.int(1, 28)),
      vendor: p.v, amount: p.a, category: p.c, flags });
  }

  // --- 6. Refunds / negatives (credit back = positive on a card) ---
  add({ account: 'business_credit_card', date: date(6, 15), vendor: 'Office Depot',
    amount: 64.20, category: 'office_expense', flags: ['refund'] });
  add({ account: 'business_credit_card', date: date(9, 3), vendor: 'Zillow Premier Agent',
    amount: 150.00, category: 'advertising', flags: ['refund'] });
  add({ account: 'business_checking', date: date(7, 28), vendor: 'Commission Chargeback',
    amount: -500.00, category: 'commissions_fees', flags: ['refund'] });

  // --- 7. Internal transfers (must NOT count as income or expense) ---
  add({ account: 'business_checking', date: date(5, 1), vendor: 'Transfer to Savings',
    amount: -2000, category: null, flags: ['internal_transfer'] });
  add({ account: 'savings', date: date(5, 1), vendor: 'Transfer from Checking',
    amount: 2000, category: null, flags: ['internal_transfer'] });

  // --- 8. Interest (savings) — not business income ---
  for (const m of [3, 6, 9, 12]) {
    add({ account: 'savings', date: date(m, 28), vendor: 'Interest Paid',
      amount: round2(2 + rng.next() * 8), category: null, flags: ['interest'] });
  }

  // --- 9. Cross-period: Dec 2025 economic activity booked Jan 2026 ---
  add({ account: 'business_checking', date: date(1, 4, 2026), vendor: 'Commission Deposit',
    amount: round2(4000 + rng.next() * 5000), category: null, flags: ['income', 'cross_period'] });
  add({ account: 'business_credit_card', date: date(1, 3, 2026), vendor: 'HDR Listing Photos',
    amount: -320, category: 'photography_contract_labor', flags: ['cross_period'] });

  // --- 10. Missing receipt / missing fields ---
  add({ account: 'business_credit_card', date: date(4, 19), vendor: 'Amazon Business',
    amount: -340.00, category: 'office_expense', flags: ['missing_receipt'] });
  for (const m of [2, 5, 7, 9, 10, 11, 12]) {
    add({ account: 'business_credit_card', date: date(m, rng.int(1, 28)), vendor: rng.pick(VENDORS.office_expense),
      amount: -round2(20 + rng.next() * 120), category: 'office_expense', flags: ['missing_receipt'] });
  }
  add({ account: 'business_credit_card', date: date(6, 9), vendor: '',
    amount: -75.00, category: 'office_expense', flags: ['missing_vendor'] });
  add({ account: 'business_credit_card', date: date(8, 21), vendor: 'Unknown Charge',
    amount: -60.00, category: null, flags: ['missing_category'] });

  // --- 11. Personal-card consumer noise (excluded from all business totals) ---
  for (let i = 0; i < 45; i++) {
    add({ account: 'personal_credit_card', date: date(rng.int(1, 12), rng.int(1, 28)),
      vendor: rng.pick(NOISE_VENDORS), amount: -round2(8 + rng.next() * 140),
      category: null, flags: ['noise'] });
  }

  return out;
}

function catBaseAmount(cat, rng) {
  const ranges = {
    dues_subscriptions: [25, 120], advertising: [40, 600], commissions_fees: [150, 1200],
    office_expense: [15, 250], car_and_truck: [30, 120], travel: [200, 900],
    meals: [12, 95], photography_contract_labor: [150, 800], staging: [300, 1500],
    phone_internet: [60, 180], professional_services: [80, 700], bank_fees: [5, 45],
  };
  const [lo, hi] = ranges[cat];
  return round2(lo + rng.next() * (hi - lo));
}

function pickExpenseAccount(cat, rng) {
  // Most expenses hit the business credit card; a few hit checking.
  return rng.int(0, 4) === 0 ? 'business_checking' : 'business_credit_card';
}

export function accumulate(truth) {
  const round = round2;
  const income = truth.filter((t) => t.flags.includes('income') && !t.flags.includes('internal_transfer'));
  const commission_inflow_total = round(income.reduce((s, t) => s + t.amount, 0));

  const transfers = truth.filter((t) => t.flags.includes('internal_transfer'));
  const interest = truth.filter((t) => t.flags.includes('interest'));

  // Expenses: records with a category, signed; refunds (positive) net against category.
  const expense_category_subtotals = {};
  for (const cat of Object.keys(CATEGORIES)) expense_category_subtotals[cat] = 0;
  for (const t of truth) {
    if (t.category && !t.flags.includes('income') && !t.flags.includes('internal_transfer')) {
      // expense outflow is negative; store as positive spend net of refunds
      expense_category_subtotals[t.category] += -t.amount;
    }
  }
  for (const cat of Object.keys(expense_category_subtotals)) {
    expense_category_subtotals[cat] = round(expense_category_subtotals[cat]);
  }
  const expense_total_net = round(Object.values(expense_category_subtotals).reduce((a, b) => a + b, 0));

  const flagCount = (flag) => {
    const recs = truth.filter((t) => t.flags.includes(flag));
    return { count: recs.length, txn_ids: recs.map((t) => t.txn_id) };
  };

  const review_flags = {
    mixed_use: flagCount('mixed_use'),
    large: { ...flagCount('large'), threshold: LARGE_THRESHOLD },
    personal_charged_to_business: flagCount('personal_on_biz'),
    high_risk: flagCount('high_risk'),
    missing_receipt: flagCount('missing_receipt'),
    income_needs_classification: flagCount('income_needs_classification'),
  };

  const reviewedIds = new Set();
  for (const k of Object.keys(review_flags)) for (const id of review_flags[k].txn_ids) reviewedIds.add(id);

  const edgeTypes = ['cross_period', 'refund', 'internal_transfer', 'missing_vendor', 'missing_category'];
  const planted_edge_cases = truth
    .filter((t) => t.flags.some((f) => edgeTypes.includes(f)))
    .map((t) => ({
      id: t.txn_id,
      type: t.flags.find((f) => edgeTypes.includes(f)),
      account: t.account,
      amount: t.amount,
      note: `${t.vendor || '(missing vendor)'} — flags: ${t.flags.join(',')}`,
    }));

  const noise = truth.filter((t) => t.flags.includes('noise'));

  const byAccount = {};
  for (const a of ACCOUNTS) byAccount[a] = truth.filter((t) => t.account === a).length;

  return {
    income: {
      commission_inflow_total,
      commission_deposit_count: income.length,
      excluded_from_income: [
        { reason: 'internal_transfer', count: transfers.length, amount: round(transfers.reduce((s, t) => s + Math.abs(t.amount), 0)) },
        { reason: 'interest', count: interest.length, amount: round(interest.reduce((s, t) => s + t.amount, 0)) },
      ],
    },
    expense_category_subtotals,
    expense_total_net,
    review_flags,
    review_total_unique: reviewedIds.size,
    planted_edge_cases,
    non_business_noise: { count: noise.length, note: 'personal Visa consumer spend, excluded from all business totals' },
    _accountRowCounts: byAccount,
  };
}

export { round2, LARGE_THRESHOLD };
