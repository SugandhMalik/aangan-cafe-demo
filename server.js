'use strict';
/*
 * Aangan Cafe (Jalandhar) — a PerfectManus demo replica
 * A self contained demo of the PerfectManus QR table ordering system.
 * One Node file, no dependencies. State lives in memory while the
 * app runs; when a store is configured (DATABASE_URL for a Neon
 * Postgres database, or DEMO_STATE_FILE for a local file) the whole
 * state is snapshotted there and a restart picks up exactly where
 * it left off. With neither set the demo behaves as it always did:
 * a restart resets it to the seed.
 *
 * Staff codes (same as the live system):
 *   Admin 1234, Kitchen and Counter 2345, Manager 3456
 * Staff calls carry the code in the x-demo-pin header.
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3102;
const PUBLIC = path.join(__dirname, 'public');

/* ---------------- settings ---------------- */
const settings = {
  cafeName: 'Aangan Cafe',
  tagline: 'Civil Lines · Jalandhar',
  wifiName: 'Aangan Cafe Guest',
  wifiPass: 'demo1234',
  googleReviewUrl: 'https://www.google.com/maps',
  instagramUrl: 'https://www.instagram.com/aangancafe.jalandhar'
};

/* ---------------- Razorpay (test mode) ----------------
   Keys come from the server environment only: RAZORPAY_KEY_ID and
   RAZORPAY_KEY_SECRET. Never hardcoded, never logged, and the
   secret never leaves the server; the guest page only ever sees
   the public key id. When either variable is missing the pay sheet
   keeps working with the in app demo payment and simply notes that
   online payment is not configured yet. */
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
function razorpayConfigured() { return !!(RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET); }
const rzpPending = {}; // razorpay order id -> { table, phone, scope, tip, amount, orderIds, createdAt }
/* Printed bill pay links (Sam, 2026-11-27): when staff print a
   bill that still has money due, the paper carries a QR code for
   a pay link into this app. The link carries only an opaque token;
   the table, the scope and the guest it belongs to stay server
   side in this map, so no phone number or personal detail ever
   appears in the printed URL. Tokens live in memory like the rest
   of the demo and are good for a day, which covers today's bills. */
const payTokens = {}; // token -> { table, scope: 'mine'|'table'|'combined', phones: [phone] | null, createdAt }

/* ---------------- WhatsApp OTP service ----------------
   Provider ready OTP for staff placed manual orders (Sam,
   2026-11-27: "add whatsapp otp"). A code is 6 digits, stored
   only as a SHA 256 hash, lives 5 minutes, allows 3 verify
   attempts, and a resend inside 60 seconds is refused; a resend
   after the cooldown replaces the old code, and only one code
   per phone and purpose is ever active. The send goes through
   the Meta WhatsApp Cloud API as an authentication template
   message when the provider credentials are present in the
   environment (WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID,
   WHATSAPP_OTP_TEMPLATE_NAME, optionally WHATSAPP_API_BASE and
   WHATSAPP_TEMPLATE_LANG). With no provider configured the send
   runs in demo mode: the staff facing answer carries the code
   with an explicit demo mode flag so the whole flow can be
   tested end to end today. Credentials are read from the
   environment only, never hardcoded, and the code itself is
   never logged. */
const WHATSAPP_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || '';
const WHATSAPP_PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
const WHATSAPP_OTP_TEMPLATE = process.env.WHATSAPP_OTP_TEMPLATE_NAME || '';
const WHATSAPP_API_BASE = (process.env.WHATSAPP_API_BASE || 'https://graph.facebook.com/v21.0').replace(/\/+$/, '');
const WHATSAPP_TEMPLATE_LANG = process.env.WHATSAPP_TEMPLATE_LANG || 'en';
function whatsappConfigured() { return !!(WHATSAPP_TOKEN && WHATSAPP_PHONE_ID && WHATSAPP_OTP_TEMPLATE); }
const otpStore = {}; // purpose|phone -> { hash, name, table, sentAt, expiresAt, attempts }
/* The timings are the product rules (5 minutes, 60 seconds, 3
   attempts); the two durations can be shortened through the
   environment on a throwaway demo instance so the expiry and
   cooldown behaviour can be exercised end to end in tests. */
const OTP_TTL_MS = +(process.env.DEMO_OTP_TTL_MS || 300000), OTP_RESEND_MS = +(process.env.DEMO_OTP_RESEND_MS || 60000), OTP_MAX_ATTEMPTS = 3;
function otpHash(code, phone) { return crypto.createHash('sha256').update(String(code) + '|' + String(phone)).digest('hex'); }
function sendWhatsAppOtp(phone, code) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: '91' + phone, type: 'template',
      template: {
        name: WHATSAPP_OTP_TEMPLATE, language: { code: WHATSAPP_TEMPLATE_LANG },
        components: [
          { type: 'body', parameters: [{ type: 'text', text: code }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }
        ]
      }
    });
    let base;
    try { base = new URL(WHATSAPP_API_BASE + '/' + WHATSAPP_PHONE_ID + '/messages'); } catch (e) { return reject(new Error('The WhatsApp API address is not valid.')); }
    const lib = base.protocol === 'http:' ? http : https;
    const req = lib.request({
      hostname: base.hostname, port: base.port || undefined, path: base.pathname + base.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + WHATSAPP_TOKEN, 'Content-Length': Buffer.byteLength(payload) }
    }, resp => {
      let data = '';
      resp.on('data', c => { data += c; });
      resp.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(data); } catch (e) { /* keep empty */ }
        if (resp.statusCode >= 200 && resp.statusCode < 300) resolve(parsed);
        else reject(new Error((parsed.error && parsed.error.message) || ('WhatsApp answered with status ' + resp.statusCode)));
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('WhatsApp did not answer in time')));
    req.write(payload);
    req.end();
  });
}
function payTokenOrders(rec) {
  return tableOrders(rec.table).filter(o => o.status !== 'Cancelled' &&
    (rec.scope === 'table' || rec.phones.includes(o.guestPhone)));
}
function payTokenDue(rec) {
  return billAmounts(payTokenOrders(rec).filter(o => !o.paid)).grand;
}
function payTokenLive(token) {
  const rec = payTokens[String(token || '')];
  if (!rec) return null;
  if (Date.now() - rec.createdAt > 86400000) { delete payTokens[token]; return null; }
  return rec;
}
/* One place that opens a cash payment request, used by the guest
   pay sheet and by the printed bill pay page, so both follow the
   same rules: one open cash request per guest per table, a repeat
   ask returns the open one, and the amount staff act on is always
   the amount due right now plus the tip the guest chose. Scope
   'combined' covers exactly the listed guests' bills. */
function cashScopeDue(table, scope, phone, phones) {
  const open = tableOrders(table).filter(o => !o.paid && o.status !== 'Cancelled');
  if (scope === 'table') return billAmounts(open).grand;
  if (scope === 'combined') return billAmounts(open.filter(o => (phones || []).includes(o.guestPhone))).grand;
  return billAmounts(open.filter(o => o.guestPhone === phone)).grand;
}
function openCashRequest(table, phone, name, scope, tip, phones) {
  const open = requests.filter(r => r.table === table && r.status === 'open' && r.type === 'Cash payment');
  const own = open.find(r => r.phone === phone);
  if (own) return { request: own, existing: true };
  if (scope === 'table') {
    const tableReq = open.find(r => r.scope === 'table');
    if (tableReq) return { request: tableReq, existing: true };
  }
  const due = cashScopeDue(table, scope, phone, phones);
  if (due <= 0) return { error: 'Nothing to pay' };
  const r = { id: nid('q'), table, type: 'Cash payment', phone, name, scope, phones: scope === 'combined' ? (phones || []) : null, tip: tip || 0, amountDue: due, status: 'open', createdAt: Date.now() };
  requests.push(r);
  return { request: r };
}
function razorpayCreateOrder(amountPaise, receipt) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ amount: amountPaise, currency: 'INR', receipt, payment_capture: 1 });
    const auth = Buffer.from(RAZORPAY_KEY_ID + ':' + RAZORPAY_KEY_SECRET).toString('base64');
    const req = https.request({
      hostname: 'api.razorpay.com', path: '/v1/orders', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Basic ' + auth, 'Content-Length': Buffer.byteLength(payload) }
    }, resp => {
      let data = '';
      resp.on('data', c => { data += c; });
      resp.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(data); } catch (e) { /* keep empty */ }
        if (resp.statusCode >= 200 && resp.statusCode < 300 && parsed.id) resolve(parsed);
        else reject(new Error((parsed.error && parsed.error.description) || ('Razorpay answered with status ' + resp.statusCode)));
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('Razorpay did not answer in time')));
    req.write(payload);
    req.end();
  });
}
/* Razorpay signs a successful checkout as the HMAC SHA256 of
   "order_id|payment_id" keyed with the key secret. A payment is
   only ever trusted after this check passes. */
function verifyRazorpaySignature(orderId, paymentId, signature) {
  if (!RAZORPAY_KEY_SECRET) return false;
  const expected = crypto.createHmac('sha256', RAZORPAY_KEY_SECRET).update(String(orderId) + '|' + String(paymentId)).digest('hex');
  const given = Buffer.from(String(signature || ''));
  const want = Buffer.from(expected);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

/* ---------------- tables ---------------- */
/* Aangan Cafe has one single ground floor (Sam, 2026-12-02): all
   eight tables of the demo layout sit on that one floor, with the
   same codes and the same floor positions as the PerfectManus
   Demo. No second floor and no extra area. */
const AREAS = [
  { name: 'Ground Floor', tables: ['D1', 'D2', 'D3', 'D4', 'G1', 'G2', 'G3', 'G4'], floorImage: null }
];
/* Floor plan layout per table: x and y are fractions of the canvas
   (0..1), shape is round, square or rectangle, seats drives the seat
   dots drawn around the table on every staff floor view, and size
   is the table's scale factor on the floor (1 is the standard
   footprint, set by the owner in the floor editor). */
/* One single floor (Sam, 2026-11-27): all eight tables sit on the
   one staff floor canvas, so every table needs its own spot. The
   area names stay on the records for the guest table picker; the
   staff floor no longer splits by area. */
/* Spacing (Sam, 2026-11-27): the tables were crowding each other
   once chairs, job pills and badges were drawn, so the seed spreads
   the eight tables across the enlarged floor canvas with a full
   table width of clear space between neighbours. Alternate columns
   sit a clear step lower: a job pill opens sideways out of its
   table at the table's top edge, and the stagger puts the pill of
   one table fully above or below the whole extent (tile, chairs
   and badge) of its neighbour, so pills never meet a neighbour
   head on in the gap. The stagger grew when the base tile size
   grew by a third, for the same reason. */
const LAYOUT_SEED = {
  D1: { x: 0.125, y: 0.27, shape: 'square', seats: 4, size: 1 },
  D2: { x: 0.375, y: 0.43, shape: 'round', seats: 4, size: 1 },
  D3: { x: 0.625, y: 0.27, shape: 'square', seats: 2, size: 1 },
  D4: { x: 0.875, y: 0.43, shape: 'rectangle', seats: 6, size: 1 },
  G1: { x: 0.125, y: 0.68, shape: 'round', seats: 4, size: 1 },
  G2: { x: 0.375, y: 0.86, shape: 'square', seats: 4, size: 1 },
  G3: { x: 0.625, y: 0.68, shape: 'square', seats: 2, size: 1 },
  G4: { x: 0.875, y: 0.86, shape: 'rectangle', seats: 8, size: 1 }
};
const TABLES = AREAS.flatMap(a => a.tables.map(code => Object.assign({ code, area: a.name }, LAYOUT_SEED[code])));

/* ---------------- menu seed ---------------- */
function dish(id, category, name, price, veg, img, desc) {
  return { id, category, name, price, veg, img: 'assets/dishes/' + img, desc, available: true };
}
let menu = [
  dish('a001', 'Small Sharing Plate', 'Bun Omelette', 110, false, 'burger.jpg', ''),
  dish('a002', 'Small Sharing Plate', 'Classic Omelette', 120, false, 'samosa.jpg', 'Served with a slice of buttered bread.'),
  dish('a003', 'Small Sharing Plate', 'Vada Pao', 220, true, 'samosa.jpg', ''),
  dish('a004', 'Small Sharing Plate', 'Keema Pao', 380, false, 'burger.jpg', ''),
  dish('a005', 'Small Sharing Plate', 'French Fries', 180, true, 'fries.jpg', ''),
  dish('a006', 'Small Sharing Plate', 'Garlic Bread', 180, true, 'sandwich-grilled.jpg', ''),
  dish('a007', 'Small Sharing Plate', 'Garlic Bread with Cheese', 210, true, 'sandwich-grilled.jpg', ''),
  dish('a008', 'Salad Bowls', 'Green Salad', 130, true, 'veg-crispy.jpg', ''),
  dish('a009', 'Salad Bowls', 'Classic Caesar (Veg)', 280, true, 'veg-crispy.jpg', ''),
  dish('a010', 'Salad Bowls', 'Classic Caesar (Non Veg)', 330, false, 'kebab.jpg', ''),
  dish('a011', 'Salad Bowls', 'Chicken Strip Salad', 360, false, 'kebab.jpg', ''),
  dish('a012', 'Grilled Sandwich', 'World Mushroom Sandwich', 210, true, 'sandwich-grilled.jpg', 'Mushroom and veggies with cheese.'),
  dish('a013', 'Grilled Sandwich', 'Paneer Sandwich', 250, true, 'sandwich-grilled.jpg', ''),
  dish('a014', 'Grilled Sandwich', 'BBQ Chicken Sandwich', 280, false, 'sandwich-grilled.jpg', 'BBQ chicken and bell pepper with cheese.'),
  dish('a015', 'Burgers', 'Classic Veg Burger', 150, true, 'burger.jpg', ''),
  dish('a016', 'Burgers', 'Root Venice Burger', 230, true, 'burger.jpg', ''),
  dish('a017', 'Burgers', 'Dobble Cheese Burger', 250, true, 'burger.jpg', ''),
  dish('a018', 'Burgers', 'Classic Chicken Burger', 190, false, 'burger.jpg', ''),
  dish('a019', 'Burgers', 'Crispy Chicken Burger', 300, false, 'burger.jpg', 'Extra 10 min.'),
  dish('a020', 'Pizza', 'Cheese Margherita Pizza', 420, true, 'pizza.jpg', '12 inch.'),
  dish('a021', 'Pizza', 'Tuscan Country Side', 450, true, 'pizza.jpg', '12 inch. Mozzarella cheese, mushrooms, sundried tomatoes, bell peppers and red onions.'),
  dish('a022', 'Pizza', 'Farm House Delight', 450, true, 'pizza.jpg', '12 inch. Mozzarella cheese, pesto dash, mushrooms, sundried tomatoes, confit garlic and bell peppers.'),
  dish('a023', 'Pizza', 'Veg Tandoori Tikka Pizza', 480, true, 'pizza.jpg', '12 inch. Tandoori morsels, tomato sauce, onions and bell peppers, chatka cheese.'),
  dish('a024', 'Pizza', 'Chicken Tikka Pizza', 530, false, 'pizza.jpg', '12 inch. Tandoori morsels, tomato sauce, onions and bell peppers, chatka cheese.'),
  dish('a025', 'Pizza', 'Chilli Chicken Pizza', 530, false, 'pizza.jpg', '12 inch. Wok tossed chicken chunks, bell peppers, onion and mozzarella.'),
  dish('a026', 'Italian Pasta', 'Penne Arrabita (Veg)', 350, true, 'pizza.jpg', ''),
  dish('a027', 'Italian Pasta', 'Penne Arrabita (Non Veg)', 400, false, 'pizza.jpg', ''),
  dish('a028', 'Italian Pasta', 'Penne Pink Sauce (Veg)', 350, true, 'pizza.jpg', ''),
  dish('a029', 'Italian Pasta', 'Penne Pink Sauce (Non Veg)', 400, false, 'pizza.jpg', ''),
  dish('a030', 'Italian Pasta', 'Alfredo Pasta (Veg)', 350, true, 'pizza.jpg', ''),
  dish('a031', 'Italian Pasta', 'Alfredo Pasta (Non Veg)', 400, false, 'pizza.jpg', ''),
  dish('a032', 'Italian Pasta', 'Pesto Pasta (Veg)', 350, true, 'pizza.jpg', ''),
  dish('a033', 'Italian Pasta', 'Pesto Pasta (Non Veg)', 400, false, 'pizza.jpg', ''),
  dish('a034', 'Around the World', 'Hummus Pitta', 320, true, 'samosa.jpg', ''),
  dish('a035', 'Around the World', 'Peri Peri Cottage Cheese Steak', 460, true, 'paneer-tikka.jpg', ''),
  dish('a036', 'Around the World', 'Grilled Chicken with Black Pepper Mushroom Sauce', 490, false, 'butterChicken.jpg', ''),
  dish('a037', 'Around the World', 'Captain Fish & Chips', 670, false, 'fries.jpg', ''),
  dish('a038', 'Around the World', 'Grilled Fish', 720, false, 'kebab.jpg', 'Choice of lemon butter sauce or black pepper sauce.'),
  dish('a039', 'Soups', 'Clear Soup (Veg)', 180, true, 'veg-crispy.jpg', ''),
  dish('a040', 'Soups', 'Clear Soup (Non Veg)', 210, false, 'veg-crispy.jpg', ''),
  dish('a041', 'Soups', 'Manchow Soup (Veg)', 180, true, 'hakka-noodles.jpg', ''),
  dish('a042', 'Soups', 'Manchow Soup (Non Veg)', 210, false, 'hakka-noodles.jpg', ''),
  dish('a043', 'Soups', 'Sweet Corn Soup (Veg)', 180, true, 'veg-crispy.jpg', ''),
  dish('a044', 'Soups', 'Sweet Corn Soup (Non Veg)', 210, false, 'veg-crispy.jpg', ''),
  dish('a045', 'Soups', 'Lemon Coriander Soup (Veg)', 180, true, 'veg-crispy.jpg', ''),
  dish('a046', 'Soups', 'Lemon Coriander Soup (Non Veg)', 210, false, 'veg-crispy.jpg', ''),
  dish('a047', 'Oriental', 'Crispy Corn', 280, true, 'veg-crispy.jpg', ''),
  dish('a048', 'Oriental', 'Crispy Veg', 320, true, 'veg-crispy.jpg', ''),
  dish('a049', 'Oriental', 'Veg Manchurian', 320, true, 'veg-crispy.jpg', ''),
  dish('a050', 'Oriental', 'Veg Spicy Thai Rolls', 320, true, 'veg-crispy.jpg', ''),
  dish('a051', 'Oriental', 'Honey Chilly Potato', 380, true, 'veg-crispy.jpg', ''),
  dish('a052', 'Oriental', 'Chilly Mushroom', 380, true, 'veg-crispy.jpg', ''),
  dish('a053', 'Oriental', 'Chilly Cheese Dry', 380, true, 'kadai-paneer.jpg', ''),
  dish('a054', 'Oriental', 'Stuffed Mushroom in Oyster Coriander Sauce', 420, true, 'kadai-paneer.jpg', ''),
  dish('a055', 'Non Veg Oriental', 'Classic Chilly Chicken', 460, false, 'butterChicken.jpg', ''),
  dish('a056', 'Non Veg Oriental', 'Chicken Kung Pao', 460, false, 'butterChicken.jpg', ''),
  dish('a057', 'Non Veg Oriental', 'Garlic Chicken', 460, false, 'butterChicken.jpg', ''),
  dish('a058', 'Non Veg Oriental', 'Lemon Chicken', 460, false, 'butterChicken.jpg', ''),
  dish('a059', 'Non Veg Oriental', 'Fish Chilli', 670, false, 'hakka-noodles.jpg', ''),
  dish('a060', 'Non Veg Oriental', 'Fish Salt & Pepper', 690, false, 'hakka-noodles.jpg', ''),
  dish('a061', 'Non Veg Oriental', 'Fish in Ginger & Oyster Sauce', 690, false, 'hakka-noodles.jpg', ''),
  dish('a062', 'Oriental Noodles and Rice', 'Fried Rice (Veg)', 280, true, 'veg-pulao.jpg', ''),
  dish('a063', 'Oriental Noodles and Rice', 'Fried Rice (Non Veg)', 300, false, 'butterChicken.jpg', ''),
  dish('a064', 'Oriental Noodles and Rice', 'Chilly Garlic Fried Rice (Veg)', 280, true, 'veg-pulao.jpg', ''),
  dish('a065', 'Oriental Noodles and Rice', 'Chilly Garlic Fried Rice (Non Veg)', 300, false, 'butterChicken.jpg', ''),
  dish('a066', 'Oriental Noodles and Rice', 'Noodles (Veg)', 280, true, 'hakka-noodles.jpg', ''),
  dish('a067', 'Oriental Noodles and Rice', 'Noodles (Non Veg)', 300, false, 'hakka-noodles.jpg', ''),
  dish('a068', 'Oriental Noodles and Rice', 'Chilly Garlic Noodles (Veg)', 320, true, 'hakka-noodles.jpg', ''),
  dish('a069', 'Oriental Noodles and Rice', 'Chilly Garlic Noodles (Non Veg)', 380, false, 'hakka-noodles.jpg', ''),
  dish('a070', 'Oriental Noodles and Rice', 'Hakka Noodles (Veg)', 320, true, 'hakka-noodles.jpg', ''),
  dish('a071', 'Oriental Noodles and Rice', 'Hakka Noodles (Non Veg)', 380, false, 'hakka-noodles.jpg', ''),
  dish('a072', 'Dim-Sims', 'Veg Dim-Sums', 300, true, 'samosa.jpg', ''),
  dish('a073', 'Dim-Sims', 'Non-Veg Dim-Sums', 350, false, 'samosa.jpg', ''),
  dish('a074', 'Veg Kebab Corner', 'Malai Champ', 240, true, 'paneer-tikka.jpg', ''),
  dish('a075', 'Veg Kebab Corner', 'Achari Champ', 240, true, 'paneer-tikka.jpg', ''),
  dish('a076', 'Veg Kebab Corner', 'Seekh Kabab', 310, true, 'kebab.jpg', ''),
  dish('a077', 'Veg Kebab Corner', 'Paneer Tikka', 380, true, 'paneer-tikka.jpg', ''),
  dish('a078', 'Veg Kebab Corner', 'Paneer Malai Tikka', 380, true, 'paneer-tikka.jpg', ''),
  dish('a079', 'Veg Kebab Corner', 'Mushroom Tikka', 380, true, 'paneer-tikka.jpg', ''),
  dish('a080', 'Non Veg Kebab Corner', 'Classic Chicken Tikka', 420, false, 'kebab.jpg', ''),
  dish('a081', 'Non Veg Kebab Corner', 'Chicken Malai Tikka', 430, false, 'kebab.jpg', ''),
  dish('a082', 'Non Veg Kebab Corner', 'Banjara Tikka', 430, false, 'kebab.jpg', ''),
  dish('a083', 'Non Veg Kebab Corner', 'Mutton Seekh Kebab', 490, false, 'kebab.jpg', ''),
  dish('a084', 'Non Veg Kebab Corner', 'Fish Tikka', 660, false, 'kebab.jpg', ''),
  dish('a085', 'Non Veg Kebab Corner', 'Fish Ajwain Tikka', 670, false, 'kebab.jpg', ''),
  dish('a086', 'Non Veg Kebab Corner', 'Fish Malai Tikka', 670, false, 'kebab.jpg', ''),
  dish('a087', 'Indian Veg Mains', 'Dal Makhani', 320, true, 'dal-makhani.jpg', ''),
  dish('a088', 'Indian Veg Mains', 'Mix Subzi', 320, true, 'shahi-paneer.jpg', ''),
  dish('a089', 'Indian Veg Mains', 'Mushroom Do Payaza', 380, true, 'kadai-paneer.jpg', ''),
  dish('a090', 'Indian Veg Mains', 'Paneer Tikka Butter Masala', 380, true, 'shahi-paneer.jpg', ''),
  dish('a091', 'Indian Veg Mains', 'Paneer Lababdar', 380, true, 'shahi-paneer.jpg', ''),
  dish('a092', 'Non Veg Main Course', 'Butter Chicken', 520, false, 'butterChicken.jpg', ''),
  dish('a093', 'Non Veg Main Course', 'Chicken Tikka Butter Masala', 520, false, 'butterChicken.jpg', ''),
  dish('a094', 'Non Veg Main Course', 'Chicken Lababdar', 520, false, 'butterChicken.jpg', ''),
  dish('a095', 'Non Veg Main Course', 'Mutton Rogan Josh', 560, false, 'butterChicken.jpg', ''),
  dish('a096', 'Rice', 'Steam Rice', 150, true, 'veg-pulao.jpg', ''),
  dish('a097', 'Rice', 'Jeera Rice', 170, true, 'jeera-rice.jpg', ''),
  dish('a098', 'Indian Breads', 'Roti', 20, true, 'lachha-paratha.jpg', ''),
  dish('a099', 'Indian Breads', 'Butter Roti', 30, true, 'lachha-paratha.jpg', ''),
  dish('a100', 'Indian Breads', 'Butter Naan', 60, true, 'garlic-naan.jpg', ''),
  dish('a101', 'Indian Breads', 'Lacha Parantha', 60, true, 'lachha-paratha.jpg', ''),
  dish('a102', 'Indian Breads', 'Pudina Lacha Paratha', 70, true, 'lachha-paratha.jpg', ''),
  dish('a103', 'Indian Breads', 'Mirchi Prantha', 70, true, 'lachha-paratha.jpg', 'Red chilly or green chilly.'),
  dish('a104', 'Indian Breads', 'Garlic Naan', 70, true, 'garlic-naan.jpg', ''),
  dish('a105', 'Stuffed Indian Breads', 'Veg Paneer Naan', 260, true, 'garlic-naan.jpg', 'Stuffed bread served with gravy.'),
  dish('a106', 'Stuffed Indian Breads', 'Chicken Naan', 290, false, 'garlic-naan.jpg', 'Stuffed bread served with gravy.'),
  dish('a107', 'Stuffed Indian Breads', 'Keema Naan', 330, false, 'garlic-naan.jpg', 'Stuffed bread served with gravy.'),
  dish('a108', 'Raita', 'Pudina Raita', 150, true, 'lassi.jpg', ''),
  dish('a109', 'Raita', 'Mix Raita', 160, true, 'lassi.jpg', ''),
  dish('a110', 'Raita', 'Pineapple Raita', 170, true, 'lassi.jpg', ''),
  dish('a111', 'Sweets', 'Gulab Jamun', 70, true, 'gulab-jamun.jpg', ''),
  dish('a112', 'Sweets', 'Ice Cream with Hot Chocolate Sauce', 90, true, 'chocolate-cake.jpg', ''),
  dish('a113', 'Hot Beverages', 'Masala Chai Latte', 90, true, 'chai.jpg', ''),
  dish('a114', 'Hot Beverages', 'Green Tea', 70, true, 'chai.jpg', ''),
  dish('a115', 'Hot Beverages', 'Honey Ginger Lemon Tea', 70, true, 'chai.jpg', ''),
  dish('a116', 'Hot Beverages', 'Eye Opener Shot (Espresso)', 120, true, 'chai.jpg', ''),
  dish('a117', 'Hot Beverages', 'Cappuccino', 140, true, 'chai.jpg', 'Regular. Grande Rs 180.'),
  dish('a118', 'Hot Beverages', 'Latte', 150, true, 'chai.jpg', 'Regular. Grande Rs 190.'),
  dish('a119', 'Hot Beverages', 'Americano', 110, true, 'chai.jpg', ''),
  dish('a120', 'Hot Beverages', 'Vanilla Latte', 190, true, 'chai.jpg', 'Regular. Grande Rs 230.'),
  dish('a121', 'Hot Beverages', 'Popcorn Latte', 190, true, 'chai.jpg', 'Regular. Grande Rs 230.'),
  dish('a122', 'Hot Beverages', 'Caramel Latte', 190, true, 'chai.jpg', 'Regular. Grande Rs 230.'),
  dish('a123', 'Hot Beverages', 'Cinnamon Latte', 190, true, 'chai.jpg', 'Regular. Grande Rs 230.'),
  dish('a124', 'Hot Beverages', 'Irish Latte', 190, true, 'chai.jpg', 'Regular. Grande Rs 230.'),
  dish('a125', 'Hot Beverages', 'Hazelnut Latte', 190, true, 'chai.jpg', 'Regular. Grande Rs 230.'),
  dish('a126', 'Hot Beverages', 'Cafe Mocha Latte', 190, true, 'chai.jpg', 'Regular. Grande Rs 230.'),
  dish('a127', 'Hot Beverages', 'Irish Cappuccino', 180, true, 'chai.jpg', 'Regular. Grande Rs 220.'),
  dish('a128', 'Hot Beverages', 'Hazelnut Cappuccino', 180, true, 'chai.jpg', 'Regular. Grande Rs 220.'),
  dish('a129', 'Hot Beverages', 'Cafe Mocha', 180, true, 'chai.jpg', 'Regular. Grande Rs 220.'),
  dish('a130', 'Hot Beverages', 'Caramel Cappuccino', 180, true, 'chai.jpg', 'Regular. Grande Rs 220.'),
  dish('a131', 'Hot Beverages', 'Popcorn Cappuccino', 180, true, 'chai.jpg', 'Regular. Grande Rs 220.'),
  dish('a132', 'Hot Beverages', 'Cinnamon Cappuccino', 180, true, 'chai.jpg', 'Regular. Grande Rs 220.'),
  dish('a133', 'Hot Beverages', 'Hot Chocolate', 130, true, 'chai.jpg', ''),
  dish('a134', 'Cold Beverages', 'Iced Cappuccino', 170, true, 'cold-coffee.jpg', ''),
  dish('a135', 'Cold Beverages', 'Frappe', 210, true, 'cold-coffee.jpg', ''),
  dish('a136', 'Cold Beverages', 'Choco Frappe', 240, true, 'cold-coffee.jpg', ''),
  dish('a137', 'Cold Beverages', 'Hazelnut Frappe', 240, true, 'cold-coffee.jpg', ''),
  dish('a138', 'Cold Beverages', 'Irish Frappe', 240, true, 'cold-coffee.jpg', ''),
  dish('a139', 'Cold Beverages', 'Caramel Frappe', 240, true, 'cold-coffee.jpg', ''),
  dish('a140', 'Cold Beverages', 'Cold Chocolate', 190, true, 'cold-coffee.jpg', ''),
  dish('a141', 'Shakes', 'Pineapple Shake', 190, true, 'lassi.jpg', ''),
  dish('a142', 'Shakes', 'Black Currant Shake', 190, true, 'lassi.jpg', ''),
  dish('a143', 'Shakes', 'Chocolate Shake', 190, true, 'lassi.jpg', ''),
  dish('a144', 'Shakes', 'Choco Chip Shake', 210, true, 'lassi.jpg', ''),
  dish('a145', 'Shakes', 'Choco Mint Shake', 210, true, 'lassi.jpg', ''),
  dish('a146', 'Shakes', 'Blueberry Shake', 210, true, 'lassi.jpg', ''),
  dish('a147', 'Shakes', 'Strawberry Shake', 210, true, 'lassi.jpg', ''),
  dish('a148', 'Shakes', 'Oreo Shake', 240, true, 'lassi.jpg', ''),
  dish('a149', 'Shakes', 'Peanut Butter Shake', 240, true, 'lassi.jpg', ''),
  dish('a150', 'Shakes', 'Nutella Pot Shake', 240, true, 'lassi.jpg', ''),
  dish('a151', 'Lemonades and Ice Tea', 'Nimbu Pudina Pani', 150, true, 'mojito.jpg', ''),
  dish('a152', 'Lemonades and Ice Tea', 'Aam Panna', 150, true, 'mojito.jpg', ''),
  dish('a153', 'Lemonades and Ice Tea', 'Jaljeera', 150, true, 'mojito.jpg', ''),
  dish('a154', 'Lemonades and Ice Tea', 'Masala Soda', 150, true, 'mojito.jpg', ''),
  dish('a155', 'Lemonades and Ice Tea', 'Fresh Lime Soda', 150, true, 'mojito.jpg', ''),
  dish('a156', 'Lemonades and Ice Tea', 'Coconut & Mint Lemonade', 170, true, 'mojito.jpg', ''),
  dish('a157', 'Lemonades and Ice Tea', 'Lemon Ice Tea', 170, true, 'mojito.jpg', ''),
  dish('a158', 'Lemonades and Ice Tea', 'Peach Ice Tea', 170, true, 'mojito.jpg', ''),
  dish('a159', 'Lemonades and Ice Tea', 'Mango Ice Tea', 170, true, 'mojito.jpg', ''),
  dish('a160', 'Slush', 'Watermelon Slush', 190, true, 'mojito.jpg', ''),
  dish('a161', 'Slush', 'Mango Slush', 190, true, 'mojito.jpg', ''),
  dish('a162', 'Slush', 'Kiwi & Mint Slush', 190, true, 'mojito.jpg', ''),
  dish('a163', 'Slush', 'Cinnamon & Apple Slush', 190, true, 'mojito.jpg', ''),
  dish('a164', 'Smoothies', 'Pineapple Smoothie', 190, true, 'cold-coffee.jpg', ''),
  dish('a165', 'Smoothies', 'Perfect Fruit Smoothie', 190, true, 'cold-coffee.jpg', ''),
  dish('a166', 'Smoothies', 'Orange Smoothie', 190, true, 'cold-coffee.jpg', ''),
  dish('a167', 'Smoothies', 'Banana & Strawberry Smoothie', 190, true, 'cold-coffee.jpg', ''),
  dish('a168', 'Smoothies', 'Watermelon Smoothie', 190, true, 'cold-coffee.jpg', ''),
  dish('a169', 'Mocktails', 'Virgin Blue Angel', 170, true, 'mojito.jpg', ''),
  dish('a170', 'Mocktails', 'Virgin Mojito', 190, true, 'mojito.jpg', ''),
  dish('a171', 'Mocktails', 'Watermelon Mojito', 200, true, 'mojito.jpg', ''),
  dish('a172', 'Mocktails', 'Green Apple Mojito', 200, true, 'mojito.jpg', ''),
  dish('a173', 'Mocktails', 'Orange & Mint Mojito', 200, true, 'mojito.jpg', ''),
  dish('a174', 'Mocktails', 'Strawberry Delight', 200, true, 'mojito.jpg', ''),
  dish('a175', 'Mocktails', 'Black Currant Punch', 200, true, 'mojito.jpg', ''),
  dish('a176', 'Mocktails', 'Cranberry & Apple Cider Punch', 200, true, 'mojito.jpg', ''),
  dish('a177', 'Mocktails', 'Watermelon Twist', 200, true, 'mojito.jpg', ''),
  dish('a178', 'Mocktails', 'Tropical Sunrise', 250, true, 'mojito.jpg', ''),
  dish('a179', 'Mocktails', 'Bartender Special', 250, true, 'mojito.jpg', '')
];

/* ---------------- staff seed ---------------- */
const staffList = [
  { id: 's1', name: 'Rohan Sharma', role: 'Kitchen', salary: 18000 },
  { id: 's2', name: 'Amit Kumar', role: 'Kitchen', salary: 16000 },
  { id: 's3', name: 'Sunita Devi', role: 'Counter', salary: 14000 },
  { id: 's4', name: 'Vikram Singh', role: 'Waiter', salary: 12000 },
  { id: 's5', name: 'Priya Nair', role: 'Manager', salary: 22000 }
];

/* ---------------- in memory state ---------------- */
let nextId = 1;
const nid = p => p + (nextId++);
const orders = [];        // all orders, live and history
const sessions = {};      // tableCode -> { table, ordererPhone, members:[{phone,name}], active, startedAt }
const tableAliases = {};  // oldCode -> currentCode for renamed tables, so a guest whose phone still holds the old code (URL, stored login) keeps resolving to the renamed table; persisted in the snapshot like the rest of the state
const freedSessionIds = {}; // tableCode -> Set of sessionIds whose table was marked free, so the panel Bills dropdown holds only genuinely freed bills and never the table's older history
const customers = {};     // phone -> { phone, name, visits, totalSpent, sessionCount }
const requests = [];      // service requests
const messages = [];      // chat messages
const ratings = {};       // dishId -> [stars]
const ratedKeys = new Set(); // phone|orderId|dishId
const reviews = [];
const expenses = [
  { id: 'e1', label: 'Monthly rent', amount: 25000, date: dayKey(Date.now()) },
  { id: 'e2', label: 'Raw material', amount: 18000, date: dayKey(Date.now()) },
  { id: 'e3', label: 'Gas and power', amount: 4500, date: dayKey(Date.now()) }
];
const attendance = {};    // staffId -> { 'YYYY-MM-DD': 'present'|'absent' }
const blocked = [];       // phone strings
const inventory = [];     // { id, name, unit, stockQty, pricePerUnit, category } stock the cafe holds
const consumption = [];   // { id, itemId, name, qty, unit, pricePerUnit, value, date, at, by } kitchen use records; kept even if the item is later deleted
/* Inventory categories (Sam, 2026-11-28): one stored list the
   Add item form picks from, kept in the snapshot with the rest
   of the state. Staff can add to it from the form; the seed
   below is what a cafe starts with, and it is also the fallback
   when a stored snapshot has items but no categories list yet. */
const INV_CATEGORY_SEED = ['Vegetables', 'Dairy', 'Dry Goods', 'Oil', 'Spices', 'Frozen'];
const invCategories = INV_CATEGORY_SEED.slice();
/* Quantities are weighed and measured, so they can be decimal
   (1.5 kg). Round to 3 places wherever stock moves, so float
   dust never shows on a screen as 3.4999999. */
const roundQty = n => Math.round(n * 1000) / 1000;
/* The value of stock taken to the kitchen between two day
   keys, inclusive. Sam's rule: that value is an expense on
   the day it is taken, so it joins the manual expenses in
   the Profit Report and in the owner period report. */
const consumptionIn = (from, to) => consumption.filter(c => c.date >= from && c.date <= to).reduce((s, c) => s + c.value, 0);
const consumptionMonth = mk => consumption.filter(c => c.date.startsWith(mk)).reduce((s, c) => s + c.value, 0);
/* One day salary (Sam, 2026-11-28): the daily figures carry a
   salary cost too. One day of an employee's salary is the
   monthly salary divided by the number of days in that date's
   month, the same divisor the attendance month summary uses
   for its pro rata earned figure, rounded to paise. A day
   counts as worked only when the attendance record for that
   staff member on that day is exactly 'present', the same
   test the month summary counts present days with (see
   attSummary in the dashboard handler). Anyone on leave or
   absent that day, or simply not marked, adds nothing, so the
   day's salary cost and profit recalculate themselves from
   the attendance marks alone. */
function salaryForDay(dateK) {
  const daysInMonth = new Date(+dateK.slice(0, 4), +dateK.slice(5, 7), 0).getDate();
  const employees = staffList.map(s => {
    const daySalary = Math.round((s.salary / daysInMonth) * 100) / 100;
    const present = (attendance[s.id] || {})[dateK] === 'present';
    return { id: s.id, name: s.name, role: s.role, monthlySalary: s.salary, daySalary, present };
  });
  const salaryCost = Math.round(employees.reduce((sum, e) => sum + (e.present ? e.daySalary : 0), 0) * 100) / 100;
  return { employees, salaryCost };
}
const declinedSeats = {}; // table|phone -> timestamp of a staff decline, so the guest page can show the polite message
const declinedJoins = {}; // table|phone -> timestamp of a staff denied join ask, so the joining guest sees the polite message
const removedMembers = {}; // table|phone -> timestamp of a staff member removal, so the removed guest sees the polite message

/* Drop every seat record (declines, denied joins, removals) for one
   table, used when the table is freed and starts completely fresh. */
function clearSeatRecords(code) {
  for (const store of [declinedSeats, declinedJoins, removedMembers]) {
    for (const k of Object.keys(store)) if (k.startsWith(code + '|')) delete store[k];
  }
}

function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function monthKey(ts) { return dayKey(ts).slice(0, 7); }

/* ---- GST breakup (Sam, 2026-11-27) ----
   Restaurant GST of 5 percent, split as CGST 2.5 percent and
   SGST 2.5 percent, Demo only. Menu prices stay base prices; the
   tax is added on every bill. One helper, billAmounts, computes
   every total in the app from a set of orders, so the pay sheet,
   the printed bill, the WhatsApp bill, the pay link, the floor
   dues and Sold Data can never disagree. Rounding rule, the same
   everywhere: CGST and SGST are each rounded to 2 decimals
   (paise), and the grand total is the subtotal plus those two
   rounded amounts, rounded to the nearest rupee. A tip is added
   after GST and is never taxed. An order's stored total stays
   its base subtotal; displays always recompute through here, so
   seeded past orders show the same breakup as fresh ones. */
const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
function billAmounts(list) {
  const subtotal = list.reduce((s, o) => s + o.total + (o.packaging || 0), 0);
  const tip = list.reduce((s, o) => s + (o.tip || 0), 0);
  const cgst = r2(subtotal * 0.025), sgst = r2(subtotal * 0.025);
  const grand = Math.round(subtotal + cgst + sgst);
  return { subtotal, cgst, sgst, gst: r2(cgst + sgst), tip, grand, total: grand + tip };
}
const orderGrand = o => billAmounts([o]).total;

/* ---- seed history: last 60 days of paid, served orders ----
   Runs at boot only when no stored snapshot exists (see the
   persistence section below): once a cafe has real state saved,
   the seed never runs again, so history is never duplicated. */
function seedHistory() {
  const names = [
    ['Aarav Mehta', '9812001101'], ['Simran Kaur', '9812001102'], ['Rahul Verma', '9812001103'],
    ['Neha Gupta', '9812001104'], ['Karan Malhotra', '9812001105'], ['Pooja Singh', '9812001106'],
    ['Arjun Nair', '9812001107'], ['Divya Iyer', '9812001108']
  ];
  let seed = 42;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let dayAgo = 60; dayAgo >= 1; dayAgo--) {
    const count = 4 + Math.floor(rnd() * 4);
    for (let i = 0; i < count; i++) {
      const when = Date.now() - dayAgo * 86400000 - Math.floor(rnd() * 36000000);
      const person = names[Math.floor(rnd() * names.length)];
      const itemCount = 1 + Math.floor(rnd() * 3);
      const items = [];
      let total = 0;
      for (let j = 0; j < itemCount; j++) {
        const d = menu[Math.floor(rnd() * menu.length)];
        const qty = 1 + Math.floor(rnd() * 2);
        items.push({ id: d.id, name: d.name, price: d.price, qty });
        total += d.price * qty;
      }
      orders.push({
        id: nid('o'), table: TABLES[Math.floor(rnd() * TABLES.length)].code, platform: false, source: '',
        customerName: '', guestName: person[0], guestPhone: person[1], sessionId: 'seed' + dayAgo + i,
        visitNumber: 1, items, note: '', packaging: 0, total, tip: 0, status: 'Served',
        paid: true, paidBy: person[1], createdAt: when, acceptedAt: when, readyAt: when
      });
      const c = customers[person[1]] || (customers[person[1]] = { phone: person[1], name: person[0], visits: 0, totalSpent: 0, sessionCount: 0 });
      c.totalSpent += total;
    }
  }
  // give seeded customers plausible visit counts
  for (const p of Object.keys(customers)) { customers[p].visits = 2 + Math.floor(Math.random() * 4); customers[p].sessionCount = customers[p].visits; }
  // a few seed ratings so dishes show Demo ratings
  ratings['a077'] = [5, 4, 5]; ratings['a092'] = [5, 5, 4]; ratings['a020'] = [4, 5];
}

/* ---------------- persistence ----------------
   One JSON snapshot of the whole app state, saved behind a tiny
   store interface with three backends:
     DATABASE_URL set    Neon Postgres, through its HTTP SQL
                         endpoint with plain https calls, so the
                         app still needs no npm dependency. The
                         snapshot lives in one row (id 1) of a
                         demo_state table, created on first use.
     DEMO_STATE_FILE set the same JSON in a local file (testing).
     neither set         no store at all; pure in memory, exactly
                         the old behaviour.
   Boot loads the snapshot before anything is served and seeds
   only when there is none. Saves are marked dirty by the request
   cycle (every non GET api call) and flushed in the background,
   debounced to at most one save every 2 seconds, with a 10
   second interval as a backstop. A failed save only logs: the
   app keeps serving from memory and the next flush retries.
   Transient stores stay out of the snapshot on purpose: the
   WhatsApp OTP map (codes are minutes lived) and the seat record
   maps (declines, denied joins and removals are polite guest
   facing notices, not cafe data). Razorpay pending orders and
   printed bill pay tokens are likewise session lived and stay
   in memory only. */
const DATABASE_URL = process.env.DATABASE_URL || '';
const STATE_FILE = process.env.DEMO_STATE_FILE || '';
function snapshotState() {
  const freed = {};
  for (const code of Object.keys(freedSessionIds)) freed[code] = Array.from(freedSessionIds[code]);
  return {
    v: 1, nextId, orders, sessions, tableAliases, freedSessionIds: freed, customers, requests, messages,
    ratings, ratedKeys: Array.from(ratedKeys), reviews, expenses, attendance, blocked,
    inventory, consumption, invCategories,
    tables: TABLES, areas: AREAS, menu, settings
  };
}
function applySnapshot(snap) {
  nextId = snap.nextId;
  orders.length = 0; for (const o of snap.orders) orders.push(o);
  for (const k of Object.keys(sessions)) delete sessions[k];
  Object.assign(sessions, snap.sessions || {});
  for (const k of Object.keys(tableAliases)) delete tableAliases[k];
  Object.assign(tableAliases, snap.tableAliases || {});
  for (const k of Object.keys(freedSessionIds)) delete freedSessionIds[k];
  for (const code of Object.keys(snap.freedSessionIds || {})) freedSessionIds[code] = new Set(snap.freedSessionIds[code]);
  for (const k of Object.keys(customers)) delete customers[k];
  Object.assign(customers, snap.customers || {});
  requests.length = 0; for (const r of snap.requests || []) requests.push(r);
  messages.length = 0; for (const m of snap.messages || []) messages.push(m);
  for (const k of Object.keys(ratings)) delete ratings[k];
  Object.assign(ratings, snap.ratings || {});
  ratedKeys.clear(); for (const k of snap.ratedKeys || []) ratedKeys.add(k);
  reviews.length = 0; for (const r of snap.reviews || []) reviews.push(r);
  expenses.length = 0; for (const e of snap.expenses || []) expenses.push(e);
  for (const k of Object.keys(attendance)) delete attendance[k];
  Object.assign(attendance, snap.attendance || {});
  blocked.length = 0; for (const b of snap.blocked || []) blocked.push(b);
  inventory.length = 0; for (const i of snap.inventory || []) inventory.push(i);
  consumption.length = 0; for (const c of snap.consumption || []) consumption.push(c);
  /* A snapshot saved before categories existed has items but
     no list; fall back to the seed so the form still has the
     standard categories to pick from. */
  invCategories.length = 0;
  for (const c of (Array.isArray(snap.invCategories) && snap.invCategories.length ? snap.invCategories : INV_CATEGORY_SEED)) invCategories.push(c);
  TABLES.length = 0; for (const t of snap.tables) TABLES.push(t);
  AREAS.length = 0; for (const a of snap.areas) AREAS.push(a);
  menu = snap.menu;
  Object.assign(settings, snap.settings || {});
}
function snapshotUsable(snap) {
  return !!snap && typeof snap === 'object' &&
    typeof snap.nextId === 'number' &&
    Array.isArray(snap.orders) && Array.isArray(snap.tables) &&
    Array.isArray(snap.areas) && Array.isArray(snap.menu);
}
/* Neon over plain HTTPS: POST https://<host>/sql with the full
   connection string in the Neon-Connection-String header and a
   { query, params } body. The HTTP endpoint sits on the direct
   host, so a pooled connection string's "-pooler" comes off. */
function neonSql(query, params) {
  return new Promise((resolve, reject) => {
    let host;
    try { host = new URL(DATABASE_URL).hostname.replace('-pooler', ''); }
    catch (e) { return reject(new Error('DATABASE_URL is not a valid URL')); }
    const payload = JSON.stringify({ query, params: params || [] });
    const req = https.request({
      hostname: host, path: '/sql', method: 'POST',
      headers: { 'Neon-Connection-String': DATABASE_URL, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, resp => {
      let data = '';
      resp.on('data', c => { data += c; });
      resp.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(data); } catch (e) { /* keep empty */ }
        if (resp.statusCode >= 200 && resp.statusCode < 300) resolve(parsed);
        else reject(new Error((parsed.error && parsed.error.message) || ('Neon answered with status ' + resp.statusCode)));
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('Neon did not answer in time')));
    req.write(payload);
    req.end();
  });
}
let neonTableReady = false;
async function neonEnsureTable() {
  if (neonTableReady) return;
  await neonSql('CREATE TABLE IF NOT EXISTS demo_state (id int primary key, state jsonb, updated_at timestamptz)');
  neonTableReady = true;
}
const stateStore = DATABASE_URL ? {
  async load() {
    await neonEnsureTable();
    const r = await neonSql('SELECT state FROM demo_state WHERE id = 1');
    if (!r || !Array.isArray(r.rows) || !r.rows.length) return null;
    const s = r.rows[0].state;
    return typeof s === 'string' ? JSON.parse(s) : s;
  },
  async save(text) {
    await neonEnsureTable();
    await neonSql('INSERT INTO demo_state (id, state, updated_at) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()', [text]);
  }
} : STATE_FILE ? {
  async load() {
    try {
      return JSON.parse(await fs.promises.readFile(STATE_FILE, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') console.error('Demo state file could not be read: ' + e.message);
      return null;
    }
  },
  async save(text) {
    const tmp = STATE_FILE + '.tmp';
    await fs.promises.writeFile(tmp, text);
    await fs.promises.rename(tmp, STATE_FILE);
  }
} : null;
let stateDirty = false, saveBusy = false, lastSaveAt = 0, saveTimer = null;
function armSaveTimer(ms) {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; flushSave(); }, ms);
}
function scheduleSave() {
  if (!stateStore) return;
  stateDirty = true;
  armSaveTimer(300);
}
async function flushSave() {
  if (!stateStore || !stateDirty || saveBusy) return;
  const since = Date.now() - lastSaveAt;
  if (since < 2000) { armSaveTimer(2000 - since + 50); return; }
  const text = JSON.stringify(snapshotState());
  stateDirty = false; lastSaveAt = Date.now(); saveBusy = true;
  try {
    await stateStore.save(text);
  } catch (e) {
    stateDirty = true; // the next flush retries; memory keeps serving
    console.error('Demo state save failed: ' + e.message);
  }
  saveBusy = false;
  if (stateDirty) armSaveTimer(2100);
}

/* ---------------- helpers ---------------- */
function dishRating(id) {
  const arr = ratings[id] || [];
  if (!arr.length) return null;
  return { avg: Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10, count: arr.length };
}
function publicMenu() {
  const cats = [];
  for (const d of menu) {
    let c = cats.find(x => x.name === d.category);
    if (!c) { c = { name: d.category, items: [] }; cats.push(c); }
    /* The category must travel with the dish: the guest app sorts
       dishes into starters, mains, breads, drinks and desserts by
       it for the Pairs well with and Complete your meal rows. When
       it was missing every dish fell through to "main", starters
       were never recognised, and the starter to main suggestion
       could never fire (Sam, 2026-11-27). */
    c.items.push({ id: d.id, category: d.category, name: d.name, price: d.price, veg: d.veg, img: d.img, desc: d.desc, available: d.available, rating: dishRating(d.id) });
  }
  return cats;
}
function tableOrders(code) { return orders.filter(o => o.table === code && !o.platform); }
/* The current code for any code a client may hold (Sam, 2026-11-28):
   renaming a table must never sign out or strand the customer seated
   at it, but the guest's phone keeps the old code in its URL and its
   stored login. Every guest facing entry point resolves the code it
   is given through here first: a live table code resolves to itself,
   an old code follows its alias chain to the renamed table, and an
   unknown code comes back unchanged so the existing validation
   answers it exactly as before. */
function resolveTableCode(code) {
  if (!code) return code;
  if (TABLES.some(t => t.code === code)) return code;
  let cur = code;
  const seen = new Set();
  while (tableAliases[cur] && !seen.has(cur)) {
    seen.add(cur);
    cur = tableAliases[cur];
    if (TABLES.some(t => t.code === cur)) return cur;
  }
  return code;
}
function guestDue(code, phone) {
  return billAmounts(tableOrders(code).filter(o => o.guestPhone === phone && !o.paid && o.status !== 'Cancelled')).grand;
}
function tableDue(code) {
  return billAmounts(tableOrders(code).filter(o => !o.paid && o.status !== 'Cancelled')).grand;
}
/* One per guest aggregation for a set of orders: each guest's
   bill and due come from billAmounts over that guest's own
   orders, so a guest's bill is taxed as one bill everywhere. */
function peopleFromOrders(list, newestFirst) {
  const map = {};
  for (const o of list) {
    if (o.status === 'Cancelled') continue;
    if (!map[o.guestPhone]) map[o.guestPhone] = { phone: o.guestPhone, name: o.guestName, orders: [], firstAt: o.createdAt };
    const rec = map[o.guestPhone];
    if (o.createdAt < rec.firstAt) rec.firstAt = o.createdAt;
    rec.orders.push(o);
  }
  return Object.values(map)
    .sort((a, b) => newestFirst ? b.firstAt - a.firstAt : a.firstAt - b.firstAt)
    .map(r => ({
      phone: r.phone, name: r.name,
      bill: billAmounts(r.orders).total,
      due: billAmounts(r.orders.filter(o => !o.paid)).grand
    }));
}
function peopleAtTable(code) {
  /* Guests always list in the order of their first order at the
     table, earliest first, never in storage or seed order
     (Sam, 2026-11-27). Every staff listing built from this, the
     floor panel Bills list included, inherits that time order. */
  return peopleFromOrders(tableOrders(code), false);
}
/* Today's people at a table, most recent first (Sam, 2026-11-27):
   the working lists staff serve from, the Bill Request screen
   above all, show today only and put the newest guest on top.
   History keeps the opposite order and is not built from this. */
function todayPeopleAtTable(code) {
  const today = dayKey(Date.now());
  return peopleFromOrders(tableOrders(code).filter(o => dayKey(o.createdAt) === today), true);
}
function visitNumberFor(phone) {
  const c = customers[phone];
  return c ? c.sessionCount : 1;
}
/* Free table lock (Sam, 2026-11-27, same rule as the live system):
   a table cannot be freed while any of today's orders at it is
   still unserved or still unpaid, for every staff role, with no
   override. Returns a refusal sentence naming what is pending, or
   null when the table may be freed. */
function freeBlock(code) {
  const today = dayKey(Date.now());
  const todays = tableOrders(code).filter(o => o.status !== 'Cancelled' && dayKey(o.createdAt) === today);
  const unserved = todays.filter(o => o.status !== 'Served').length;
  const unpaid = billAmounts(todays.filter(o => !o.paid)).grand;
  if (!unserved && unpaid <= 0) return null;
  const parts = [];
  if (unserved) parts.push(unserved + (unserved === 1 ? ' order' : ' orders') + ' not served');
  if (unpaid > 0) parts.push('₹' + unpaid.toLocaleString('en-IN') + ' unpaid');
  return 'Table ' + code + ' cannot be freed yet. ' + parts.join(' and ') + '.';
}
/* Remove guest lock (Sam, 2026-11-27): a seated guest cannot be
   removed while any of today's orders of theirs at the table is
   still unserved, or while they still owe anything on today's
   orders at the table. Being paid alone is not enough; the food
   must have reached them too. Returns a refusal sentence naming
   what is pending for that guest, or null when the guest may be
   removed. */
function memberBlock(code, phone) {
  const today = dayKey(Date.now());
  const mine = tableOrders(code).filter(o => o.guestPhone === phone && o.status !== 'Cancelled' && dayKey(o.createdAt) === today);
  const unserved = mine.filter(o => o.status !== 'Served').length;
  const unpaid = billAmounts(mine.filter(o => !o.paid)).grand;
  if (!unserved && unpaid <= 0) return null;
  const parts = [];
  if (unserved) parts.push(unserved + (unserved === 1 ? ' order' : ' orders') + ' not served');
  if (unpaid > 0) parts.push('₹' + unpaid.toLocaleString('en-IN') + ' unpaid');
  return 'That guest cannot be removed yet. ' + parts.join(' and ') + '.';
}
function tableState(code) {
  const s = sessions[code];
  const t = TABLES.find(x => x.code === code) || {};
  const os = tableOrders(code).filter(o => o.status !== 'Cancelled' && o.status !== 'Served' || (o.status === 'Served' && !o.paid));
  const active = tableOrders(code).filter(o => ['Placed', 'Accepted', 'Ready'].includes(o.status));
  const openReq = requests.filter(r => r.table === code && r.status === 'open');
  /* Floor view extras, ported from the live system's floor: today's
     bills at the table drive the tile colour (red while money is
     due, green once fully paid), the dish photos on the table come
     from today's orders, and the served flags drive the Bill and
     Eating state pills. */
  const today = dayKey(Date.now());
  const todays = tableOrders(code).filter(o => o.status !== 'Cancelled' && dayKey(o.createdAt) === today);
  const todayDue = billAmounts(todays.filter(o => !o.paid)).grand;
  const photos = [];
  const seenDish = new Set();
  for (const o of todays) {
    for (const it of o.items) {
      if (seenDish.has(it.id)) continue;
      seenDish.add(it.id);
      const d = menu.find(x => x.id === it.id);
      if (d && d.img) photos.push(d.img);
      if (photos.length >= 2) break;
    }
    if (photos.length >= 2) break;
  }
  return {
    code, area: t.area || '',
    x: t.x, y: t.y, shape: t.shape, seats: t.seats,
    size: (typeof t.size === 'number' && isFinite(t.size)) ? t.size : 1,
    rotation: (typeof t.rotation === 'number' && isFinite(t.rotation)) ? t.rotation : 0,
    occupied: !!(s && s.active), orderer: s && s.active ? s.ordererPhone : null,
    sessionStatus: s && s.active ? s.status : null,
    sessionGuest: s && s.active ? { name: s.guestName, phone: s.ordererPhone } : null,
    /* Table sharing (ported from the live system, 2026-11-27): the
       people staff have let in at this table, and the join asks
       still waiting for a staff Allow or Deny. Staff screens only;
       the guest payload never carries these. */
    members: s && s.active ? s.members.map(mb => ({ phone: mb.phone, name: mb.name, orderer: mb.phone === s.ordererPhone })) : [],
    joinAsks: s && s.active ? (s.joinAsks || []).map(j => ({ phone: j.phone, name: j.name, at: j.at })) : [],
    sessionSince: s && s.active ? s.startedAt : null,
    activeOrders: active.length, due: tableDue(code), openRequests: openReq.length,
    people: peopleAtTable(code),
    todayPeople: todayPeopleAtTable(code),
    sessionId: s && s.active ? s.sessionId : null,
    todayBills: todays.length, todayDue,
    dishPhotos: photos,
    hasServedUnpaid: todays.some(o => o.status === 'Served' && !o.paid),
    servedToday: todays.some(o => o.status === 'Served')
  };
}
const ROLES = { '1234': 'admin', '2345': 'kitchen', '3456': 'manager' };
function staffRole(req) { return ROLES[String(req.headers['x-demo-pin'] || '')] || null; }
function needStaff(req, res, roles) {
  const r = staffRole(req);
  if (!r || (roles && !roles.includes(r))) { send(res, 403, { error: 'Staff code needed' }); return null; }
  return r;
}

/* ---------------- http plumbing ---------------- */
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, maxLen) {
  const limit = maxLen || 1e6;
  return new Promise(resolve => {
    let data = '';
    let tooBig = false;
    req.on('data', c => { if (tooBig) return; data += c; if (data.length > limit) { tooBig = true; data = ''; } });
    req.on('end', () => {
      if (tooBig) return resolve({ __tooBig: true });
      try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); }
    });
  });
}
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon' };
function serveStatic(req, res, urlPath) {
  let p = urlPath === '/' ? '/index.html' : urlPath === '/kitchen' ? '/kitchen.html' : urlPath;
  const file = path.join(PUBLIC, path.normalize(p).replace(/^([/\\])+/, ''));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('Not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

/* ---------------- api ---------------- */
async function api(req, res, u) {
  const p = u.pathname;
  const q = u.searchParams;

  /* The settings answer also carries the live table list, so the
     guest table picker shows tables staff added on the floor
     editor, not only the seeded eight. */
  if (p === '/api/settings' && req.method === 'GET') return send(res, 200, Object.assign({}, settings, { tables: TABLES.map(t => ({ code: t.code, area: t.area })) }));
  if (p === '/api/menu' && req.method === 'GET') return send(res, 200, { categories: publicMenu() });

  /* ---- guest session ----
     One session per table. A fresh login starts as PENDING and only
     becomes ACTIVE when a staff member accepts it on their screen.
     The same phone resumes its own session. Table sharing (ported
     from the live system, 2026-11-27): when the table already has
     its orderer, a second phone signing in does not hit a dead end;
     it becomes a join ask that staff can Allow or Deny. An allowed
     guest joins the session as a member and orders under their own
     name, with their own orders and their own bill. */
  if (p === '/api/session' && req.method === 'POST') {
    const b = await readBody(req);
    const table = resolveTableCode(String(b.table || '')), name = String(b.name || '').trim(), phone = String(b.phone || '').trim();
    if (!TABLES.find(t => t.code === table)) return send(res, 400, { error: 'Pick a table first' });
    if (!name || phone.length < 10) return send(res, 400, { error: 'Add your name and a 10 digit phone number' });
    if (blocked.includes(phone)) return send(res, 403, { error: 'This number is blocked at this cafe' });
    let c = customers[phone];
    if (!c) { c = customers[phone] = { phone, name, visits: 0, totalSpent: 0, sessionCount: 0 }; }
    c.name = name;
    const s = sessions[table];
    if (s && s.active) {
      if (s.ordererPhone === phone) {
        return send(res, 200, { ok: true, table, sessionId: s.sessionId, role: 'orderer', status: s.status, welcomeBack: c.sessionCount > 1, name: c.name, visitNumber: c.sessionCount });
      }
      if (s.members.some(mb => mb.phone === phone)) {
        return send(res, 200, { ok: true, table, sessionId: s.sessionId, role: 'member', status: 'active', welcomeBack: c.sessionCount > 1, name: c.name, visitNumber: c.sessionCount });
      }
      s.joinAsks = s.joinAsks || [];
      if (!s.joinAsks.some(j => j.phone === phone)) s.joinAsks.push({ phone, name, at: Date.now() });
      delete declinedJoins[table + '|' + phone];
      delete removedMembers[table + '|' + phone];
      return send(res, 200, { ok: true, table, sessionId: s.sessionId, role: 'member', status: 'joining', welcomeBack: c.sessionCount > 1, name: c.name, visitNumber: c.sessionCount });
    }
    delete declinedSeats[table + '|' + phone];
    delete declinedJoins[table + '|' + phone];
    delete removedMembers[table + '|' + phone];
    const ns = sessions[table] = { table, ordererPhone: phone, guestName: name, members: [{ phone, name }], joinAsks: [], active: true, status: 'pending', startedAt: Date.now(), sessionId: nid('sess') };
    c.sessionCount += 1; c.visits = c.sessionCount;
    const returning = orders.some(o => o.guestPhone === phone) || c.sessionCount > 1;
    return send(res, 200, { ok: true, table, sessionId: ns.sessionId, role: 'orderer', status: 'pending', welcomeBack: returning && c.sessionCount > 1, name: c.name, visitNumber: c.sessionCount });
  }

  /* ---- guest state ---- */
  if (p === '/api/guest/state' && req.method === 'GET') {
    const table = resolveTableCode(q.get('table')), phone = q.get('phone');
    const mine = tableOrders(table).filter(o => o.guestPhone === phone);
    const unrated = [];
    for (const o of mine) {
      /* Rating follows payment in this demo (Sam, 2026-11-27): a
         guest who pays from the table before the food is marked
         served still gets the rating prompt on the pay sheet. The
         old gate also required Served, so a paid order that was
         still cooking produced no prompt at all and the pay sheet
         looked like nothing had happened. */
      if (o.paid && o.status !== 'Cancelled') {
        for (const it of o.items) if (!ratedKeys.has(phone + '|' + o.id + '|' + it.id)) unrated.push({ orderId: o.id, dishId: it.id, name: it.name });
      }
    }
    const myOpenReq = {};
    for (const r of requests) if (r.table === table && r.status === 'open') myOpenReq[r.type] = r.createdAt;
    const visitDone = mine.length > 0 && mine.every(o => o.paid && o.status === 'Served');
    const sess = sessions[table];
    /* Session status for this phone: the orderer follows the session
       status, an allowed member is active, a waiting joiner is
       joining, a removed member and a denied joiner get their own
       polite states, and anyone else at an occupied table is taken. */
    let sessionStatus = null;
    const recent = store => store[table + '|' + phone] && Date.now() - store[table + '|' + phone] < 600000;
    if (sess && sess.active) {
      if (sess.ordererPhone === phone) sessionStatus = sess.status;
      else if (sess.members.some(mb => mb.phone === phone)) sessionStatus = 'active';
      else if ((sess.joinAsks || []).some(j => j.phone === phone)) sessionStatus = 'joining';
      else if (recent(declinedJoins)) sessionStatus = 'join-denied';
      else if (recent(removedMembers)) sessionStatus = 'removed';
      else sessionStatus = 'taken';
    }
    else if (recent(declinedSeats)) sessionStatus = 'declined';
    else if (recent(declinedJoins)) sessionStatus = 'join-denied';
    else if (recent(removedMembers)) sessionStatus = 'removed';
    /* Privacy: the guest payload carries only this guest's own orders
       and dues, plus the combined table due as a single number for the
       Pay whole table choice. Other guests' names, orders and payment
       status never leave the server; staff endpoints still send them. */
    return send(res, 200, {
      settings,
      /* The table's current code, so a guest page still holding the
         old code after a rename adopts the new name from this poll
         answer on its own (Sam, 2026-11-28). */
      table,
      sessionStatus,
      myOrders: mine,
      myDue: guestDue(table, phone), tableDue: tableDue(table),
      /* GST breakups for the pay sheet: numbers only, no other
         guest's detail, so the sheet can show the tax lines for
         both scopes and its grand total matches the charge. */
      myBill: billAmounts(mine.filter(o => !o.paid && o.status !== 'Cancelled')),
      tableBill: billAmounts(tableOrders(table).filter(o => !o.paid && o.status !== 'Cancelled')),
      /* Open cash payment requests at this table, so the pay sheet
         can switch to its waiting state and pause the scopes a
         request already covers. Only the scope and whether the
         request is this guest's own travel; never another guest's
         name or number. */
      cashRequests: requests.filter(r => r.table === table && r.status === 'open' && r.type === 'Cash payment')
        .map(r => ({ id: r.id, scope: r.scope, own: r.phone === phone, at: r.createdAt })),
      unrated, openRequests: myOpenReq, visitDone,
      reviewed: reviews.some(r => r.phone === phone && r.table === table && Date.now() - r.createdAt < 86400000)
    });
  }

  /* ---- orders ---- */
  if (p === '/api/orders' && req.method === 'POST') {
    const b = await readBody(req);
    const table = resolveTableCode(String(b.table || '')), phone = String(b.phone || ''), name = String(b.name || '');
    const s = sessions[table];
    if (!s || !s.active) return send(res, 400, { error: 'Login at your table first' });
    if (s.status !== 'active') return send(res, 403, { error: 'The cafe team is confirming your seat. You can order as soon as they accept.' });
    /* The orderer and every member staff allowed in can order, each
       under their own name and bill. A guest whose join ask is still
       waiting, or who was never let in, cannot. */
    if (!s.members.some(mb => mb.phone === phone)) return send(res, 403, { error: 'Only a guest the cafe team has let in at this table can order.' });
    const items = [];
    let total = 0;
    for (const it of (b.items || [])) {
      const d = menu.find(x => x.id === it.id);
      if (!d || !d.available) continue;
      const qty = Math.max(1, Math.min(20, parseInt(it.qty) || 1));
      items.push({ id: d.id, name: d.name, price: d.price, qty });
      total += d.price * qty;
    }
    if (!items.length) return send(res, 400, { error: 'Your cart is empty' });
    const o = {
      id: nid('o'), table, platform: false, source: '', customerName: '', guestName: name, guestPhone: phone,
      sessionId: s.sessionId, visitNumber: visitNumberFor(phone), items, note: String(b.note || '').slice(0, 200),
      packaging: 0, total, tip: 0, status: 'Placed', paid: false, paidBy: null,
      createdAt: Date.now(), acceptedAt: null, readyAt: null, prepMinutes: null
    };
    orders.push(o);
    return send(res, 200, { ok: true, order: o });
  }
  if (p.startsWith('/api/orders/') && p.endsWith('/status') && req.method === 'PATCH') {
    if (!needStaff(req, res)) return;
    const id = p.split('/')[3];
    const o = orders.find(x => x.id === id);
    if (!o) return send(res, 404, { error: 'Order not found' });
    const b = await readBody(req);
    const flow = ['Placed', 'Accepted', 'Ready', 'Served'];
    if (b.status === 'Cancelled') { o.status = 'Cancelled'; return send(res, 200, { ok: true, order: o }); }
    if (!flow.includes(b.status)) return send(res, 400, { error: 'Bad status' });
    o.status = b.status;
    if (b.status === 'Accepted') { o.acceptedAt = Date.now(); o.prepMinutes = [10, 15, 20, 25, 30].includes(+b.prepMinutes) ? +b.prepMinutes : 20; }
    if (b.status === 'Ready') o.readyAt = Date.now();
    return send(res, 200, { ok: true, order: o });
  }

  /* ---- payment ----
     Guests pay exactly two ways (Sam, 2026-11-27): by cash,
     through the cash request flow below, or online, through
     Razorpay. There is no in app demo payment button any more;
     the old /api/pay demo settle went away with it. Staff side
     manual marking, including Mark paid in cash, is unaffected. */

  /* ---- pay in cash (Sam, 2026-11-27) ----
     "When user press cash to pay bill, notify kitchen to send
     someone with printed bill and kitchen will manually select
     paid in cash." A cash request rides in the same requests list
     as the service calls, with type 'Cash payment', so staff meet
     it everywhere bill requests reach: the Requests list, the
     floor attention board and the Table Notifications screen. It
     carries the guest, the scope (their own bill or the whole
     table) and the amount due when it was made; staff always act
     on the amount due right now, computed live, so food ordered
     after the request is included. One open cash request per
     guest per table: a repeat press returns the open one, never a
     duplicate. */
  if (p === '/api/cash-requests' && req.method === 'POST') {
    const b = await readBody(req);
    const table = resolveTableCode(String(b.table || '')), phone = String(b.phone || ''), name = String(b.name || '');
    const scope = b.scope === 'table' ? 'table' : 'mine';
    const tip = Math.max(0, Math.min(10000, parseInt(b.tip) || 0));
    const s = sessions[table];
    if (!s || !s.active || s.status !== 'active') return send(res, 400, { error: 'Your seat is not confirmed yet' });
    if (!s.members.some(mb => mb.phone === phone)) return send(res, 403, { error: 'Only a guest seated at this table can ask to pay in cash.' });
    const out = openCashRequest(table, phone, name, scope, tip, null);
    if (out.error) return send(res, 400, { error: out.error });
    return send(res, 200, { ok: true, existing: !!out.existing, request: out.request });
  }
  if (p.startsWith('/api/cash-requests/') && p.endsWith('/cancel') && req.method === 'POST') {
    const b = await readBody(req);
    const r = requests.find(x => x.id === p.split('/')[3]);
    if (!r || r.type !== 'Cash payment' || r.status !== 'open') return send(res, 404, { error: 'That cash request is no longer open' });
    if (String(b.phone || '') !== r.phone) return send(res, 403, { error: 'Only the guest who asked can cancel this request' });
    r.status = 'cancelled'; r.doneAt = Date.now();
    return send(res, 200, { ok: true });
  }
  if (p.startsWith('/api/cash-requests/') && p.endsWith('/mark-paid') && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const r = requests.find(x => x.id === p.split('/')[3]);
    if (!r || r.type !== 'Cash payment' || r.status !== 'open') return send(res, 404, { error: 'That cash request is no longer open' });
    /* Settle exactly the orders in the request's scope, at the
       amount due right now. A bill settled another way meanwhile
       leaves nothing to settle, and marking paid then simply
       closes the request and says so. Cash settled orders are
       paid orders like any other, so the seat free lock and the
       member removal lock treat them exactly the same. */
    const targets = tableOrders(r.table).filter(o => !o.paid && o.status !== 'Cancelled' &&
      (r.scope === 'table' || (r.scope === 'combined' ? (r.phones || []).includes(o.guestPhone) : o.guestPhone === r.phone)));
    /* The tip the guest chose rides on the request and is part of
       the cash the team collects, so it is part of the settled
       amount staff confirm, exactly as the online total includes
       it. It lands on the first settled order, like other tips.
       The settled amount is the GST inclusive bill total, the
       same figure the guest's pay sheet showed. */
    targets.forEach((o, i) => {
      o.paid = true; o.paidBy = r.phone; o.payMethod = 'Cash';
      if (i === 0 && r.tip) o.tip = r.tip;
    });
    const amount = billAmounts(targets).total;
    const byGuest = {};
    for (const o of targets) (byGuest[o.guestPhone] = byGuest[o.guestPhone] || []).push(o);
    for (const ph of Object.keys(byGuest)) { const c = customers[ph]; if (c) c.totalSpent += billAmounts(byGuest[ph]).total; }
    r.status = 'done'; r.doneAt = Date.now(); r.settledAmount = amount;
    return send(res, 200, { ok: true, amount, count: targets.length, alreadyPaid: targets.length === 0 });
  }

  /* ---- accept cash payment from the table view (Sam, 2026-11-27) ----
     The counter sends someone to collect a Pay Cash payment, and
     the Kitchen and Counter staff accept it right in the floor
     table view, per guest or for the whole table, without the
     guest needing an open cash request first. Any staff role can
     accept, the kitchen role included. Settling here also closes
     any open cash request the settled scope covers, so the guest
     screen and the Requests list clear at the same time. Cash
     settled orders are paid orders like any other. */
  if (p === '/api/staff/accept-cash' && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const b = await readBody(req);
    const table = resolveTableCode(String(b.table || '')), phone = String(b.phone || '');
    if (!TABLES.find(t => t.code === table)) return send(res, 400, { error: 'Pick a table first' });
    const targets = tableOrders(table).filter(o => !o.paid && o.status !== 'Cancelled' && (!phone || o.guestPhone === phone));
    targets.forEach(o => { o.paid = true; o.paidBy = o.guestPhone; o.payMethod = 'Cash'; });
    const amount = billAmounts(targets).total;
    const byGuest = {};
    for (const o of targets) (byGuest[o.guestPhone] = byGuest[o.guestPhone] || []).push(o);
    for (const ph of Object.keys(byGuest)) { const c = customers[ph]; if (c) c.totalSpent += billAmounts(byGuest[ph]).total; }
    for (const r of requests) {
      if (r.table !== table || r.type !== 'Cash payment' || r.status !== 'open') continue;
      const covered = !phone || r.scope === 'table' || (r.scope === 'combined' ? (r.phones || []).includes(phone) : r.phone === phone);
      if (covered) { r.status = 'done'; r.doneAt = Date.now(); r.settledAmount = amount; }
    }
    return send(res, 200, { ok: true, amount, count: targets.length });
  }

  /* ---- printed bill pay links ----
     Staff ask for a token when they print a bill with money due;
     the guest facing page reads it back and pays through it. The
     token settles the same orders the printed bill shows, and
     because the due is computed live at every step, a bill paid
     at the counter meanwhile reads as already paid here and can
     never be settled twice. */
  if (p === '/api/paylink/token' && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const b = await readBody(req);
    const table = resolveTableCode(String(b.table || ''));
    if (!TABLES.find(t => t.code === table)) return send(res, 400, { error: 'Pick a table first' });
    const scope = ['mine', 'table', 'combined'].includes(b.scope) ? b.scope : 'table';
    const phones = scope === 'table' ? null : (Array.isArray(b.phones) ? b.phones.map(String) : [String(b.phone || '')]).filter(Boolean);
    if (scope !== 'table' && !phones.length) return send(res, 400, { error: 'Pick whose bill this link pays' });
    const token = crypto.randomBytes(9).toString('base64url');
    payTokens[token] = { table, scope, phones, createdAt: Date.now() };
    return send(res, 200, { ok: true, token });
  }
  if (p === '/api/paylink' && req.method === 'GET') {
    const rec = payTokenLive(q.get('token'));
    if (!rec) return send(res, 404, { error: 'This pay link is not valid any more. Please ask the cafe team for a fresh bill.' });
    const os = payTokenOrders(rec);
    const due = payTokenDue(rec);
    const first = rec.scope === 'mine' && rec.phones && rec.phones.length ? os.find(o => o.guestPhone === rec.phones[0]) : null;
    /* The guest behind this bill, where the bill names exactly
       one: the pay page uses it to prefill the Razorpay checkout
       contact step, so a guest who already gave their number to
       the app is not asked for it again. A whole table token
       names no single guest, so its prefill stays empty. The
       phone travels in this API answer only, never in the URL. */
    const attributed = rec.scope !== 'table' && rec.phones && rec.phones.length === 1 ? rec.phones[0] : null;
    let prefill = null;
    if (attributed) {
      const cust = customers[attributed];
      const ord = os.find(o => o.guestPhone === attributed);
      prefill = { name: (cust && cust.name) || (ord && ord.guestName) || '', contact: attributed };
    }
    const cashOpen = attributed
      ? requests.some(r => r.table === rec.table && r.status === 'open' && r.type === 'Cash payment' && r.phone === attributed)
      : requests.some(r => r.table === rec.table && r.status === 'open' && r.type === 'Cash payment' && r.scope === 'table');
    const unpaidBreak = billAmounts(os.filter(o => !o.paid));
    return send(res, 200, {
      ok: true, table: rec.table, scope: rec.scope, due,
      total: billAmounts(os).total,
      subtotal: unpaidBreak.subtotal, cgst: unpaidBreak.cgst, sgst: unpaidBreak.sgst,
      name: first ? first.guestName : null,
      prefill, cashOpen,
      alreadyPaid: due <= 0 && os.length > 0,
      hasBill: os.length > 0
    });
  }
  /* Pay by cash from the printed bill page: the token itself is
     the authorization, since staff printed it for this bill. The
     request is attributed to the guest the bill belongs to (for
     a whole table bill, the guest with the earliest unpaid order
     on it) and then follows the exact same staff flow as a cash
     request from the pay sheet. */
  if (p === '/api/paylink/cash' && req.method === 'POST') {
    const b = await readBody(req);
    const rec = payTokenLive(b.token);
    if (!rec) return send(res, 404, { error: 'This pay link is not valid any more. Please ask the cafe team for a fresh bill.' });
    const unpaid = payTokenOrders(rec).filter(o => !o.paid);
    if (!unpaid.length) return send(res, 400, { error: 'This bill is already paid.' });
    let phone, name;
    if (rec.scope !== 'table' && rec.phones && rec.phones.length) {
      phone = rec.phones[0];
      const ord = unpaid.find(o => o.guestPhone === phone) || unpaid[0];
      name = ord.guestName;
    } else {
      phone = unpaid[0].guestPhone; name = unpaid[0].guestName;
    }
    const out = openCashRequest(rec.table, phone, name, rec.scope, 0, rec.phones);
    if (out.error) return send(res, 400, { error: out.error });
    return send(res, 200, { ok: true, existing: !!out.existing, requestId: out.request.id });
  }
  if (p === '/api/paylink/cash/cancel' && req.method === 'POST') {
    const b = await readBody(req);
    const rec = payTokenLive(b.token);
    if (!rec) return send(res, 404, { error: 'This pay link is not valid any more. Please ask the cafe team for a fresh bill.' });
    const attributed = rec.scope !== 'table' && rec.phones && rec.phones.length ? rec.phones[0] : null;
    const r = requests.find(x => x.table === rec.table && x.status === 'open' && x.type === 'Cash payment' &&
      (attributed ? x.phone === attributed : x.scope === 'table'));
    if (!r) return send(res, 404, { error: 'That cash request is no longer open' });
    r.status = 'cancelled'; r.doneAt = Date.now();
    return send(res, 200, { ok: true });
  }

  /* ---- Razorpay test mode payment ----
     The guest page asks whether Razorpay is configured, creates an
     order for the exact amount due, runs Checkout, and posts the
     result back here. Orders are marked paid only after the
     signature check passes, never on the browser's word alone. */
  if (p === '/api/pay/config' && req.method === 'GET') {
    return send(res, 200, { configured: razorpayConfigured(), keyId: razorpayConfigured() ? RAZORPAY_KEY_ID : null });
  }
  if (p === '/api/pay/razorpay/order' && req.method === 'POST') {
    if (!razorpayConfigured()) return send(res, 400, { error: 'Online payment is not configured yet' });
    const b = await readBody(req);
    /* A printed bill pay link pays through here too: the token
       names the table and the scope, so the page never has to
       carry a guest phone number. */
    const linkRec = b.payToken ? payTokenLive(b.payToken) : null;
    if (b.payToken && !linkRec) return send(res, 404, { error: 'This pay link is not valid any more. Please ask the cafe team for a fresh bill.' });
    const table = linkRec ? linkRec.table : resolveTableCode(String(b.table || ''));
    const phone = linkRec ? (linkRec.phones && linkRec.phones[0]) || '' : String(b.phone || '');
    const tip = Math.max(0, Math.min(10000, parseInt(b.tip) || 0));
    const scope = linkRec ? linkRec.scope : (b.scope === 'table' ? 'table' : 'mine');
    const targets = linkRec ? payTokenOrders(linkRec).filter(o => !o.paid)
      : tableOrders(table).filter(o => !o.paid && o.status !== 'Cancelled' && (scope === 'table' || o.guestPhone === phone));
    if (!targets.length) return send(res, 400, { error: linkRec ? 'This bill is already paid.' : 'Nothing to pay' });
    const due = billAmounts(targets).grand;
    /* One consistent total: the Razorpay charge is exactly the You
       pay figure on the pay sheet, bill plus the tip the guest
       chose, and the tip lands on the first order on success,
       exactly as the in app payment does it. */
    const amount = due + tip;
    let rzpOrder;
    try {
      rzpOrder = await razorpayCreateOrder(amount * 100, 'demo_' + table + '_' + Date.now());
    } catch (e) {
      return send(res, 502, { error: 'Razorpay could not start this payment. ' + (e.message || 'Please try again.') });
    }
    rzpPending[rzpOrder.id] = { table, phone, scope, tip, amount, orderIds: targets.map(o => o.id), createdAt: Date.now(), payToken: b.payToken ? String(b.payToken) : null };
    return send(res, 200, { ok: true, orderId: rzpOrder.id, amount: amount * 100, currency: 'INR', keyId: RAZORPAY_KEY_ID });
  }
  if (p === '/api/pay/razorpay/verify' && req.method === 'POST') {
    const b = await readBody(req);
    const orderId = String(b.razorpay_order_id || ''), paymentId = String(b.razorpay_payment_id || ''), signature = String(b.razorpay_signature || '');
    const rec = rzpPending[orderId];
    if (!rec) return send(res, 404, { error: 'This payment session is not known. Nothing was marked paid.' });
    if (!verifyRazorpaySignature(orderId, paymentId, signature)) return send(res, 400, { error: 'Payment could not be verified. If money left your account, please tell the cafe team.' });
    /* A pay link payment proves itself with its token instead of
       a phone and table pair, which the printed page never holds. */
    if (rec.payToken) {
      if (String(b.payToken || '') !== rec.payToken) return send(res, 400, { error: 'Payment does not match this bill.' });
    } else if (String(b.phone || '') !== rec.phone || resolveTableCode(String(b.table || '')) !== rec.table) return send(res, 400, { error: 'Payment does not match this table.' });
    const settled = [];
    rec.orderIds.forEach((oid, i) => {
      const o = orders.find(x => x.id === oid);
      if (o && !o.paid && o.status !== 'Cancelled') {
        o.paid = true; o.paidBy = rec.phone; o.payMethod = 'Razorpay'; o.rzpPaymentId = paymentId;
        if (i === 0 && rec.tip) o.tip = rec.tip;
        settled.push(o);
      }
    });
    /* The verified amount is the GST inclusive total of what
       settled, tip included, matching the charged order amount. */
    const amount = billAmounts(settled).total, count = settled.length;
    delete rzpPending[orderId];
    const c = customers[rec.phone]; if (c && count) c.totalSpent += amount;
    return send(res, 200, { ok: true, amount, tip: rec.tip, count });
  }

  /* ---- guest profile and birthdate ----
     The birthdate lives on the guest's own profile, saved from the
     Profile view in the guest app. It is never asked at login and
     never blocks ordering; it exists so the cafe can treat the
     guest on their birthday, and it persists on the customer
     record keyed by phone number across visits. */
  if (p === '/api/guest/profile' && req.method === 'GET') {
    const c = customers[q.get('phone')];
    if (!c) return send(res, 404, { error: 'Guest not found' });
    return send(res, 200, { name: c.name, phone: c.phone, birthdate: c.birthdate || '' });
  }
  if (p === '/api/guest/profile' && req.method === 'POST') {
    const b = await readBody(req);
    const c = customers[String(b.phone || '')];
    if (!c) return send(res, 404, { error: 'Guest not found' });
    const bd = String(b.birthdate || '').trim();
    if (bd) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(bd)) return send(res, 400, { error: 'Pick a valid birthdate' });
      const d = new Date(bd + 'T00:00:00');
      if (isNaN(d.getTime()) || d.getTime() > Date.now() || d.getFullYear() < 1920) return send(res, 400, { error: 'Pick a valid birthdate' });
      c.birthdate = bd;
    } else c.birthdate = '';
    return send(res, 200, { ok: true, birthdate: c.birthdate || '' });
  }

  /* ---- ratings and reviews ---- */
  if (p === '/api/ratings' && req.method === 'POST') {
    const b = await readBody(req);
    const stars = Math.max(1, Math.min(5, parseInt(b.stars) || 0));
    if (!stars) return send(res, 400, { error: 'Pick stars' });
    const key = b.phone + '|' + b.orderId + '|' + b.dishId;
    if (ratedKeys.has(key)) return send(res, 200, { ok: true, again: true });
    ratedKeys.add(key);
    (ratings[b.dishId] = ratings[b.dishId] || []).push(stars);
    return send(res, 200, { ok: true, rating: dishRating(b.dishId) });
  }
  if (p === '/api/reviews' && req.method === 'POST') {
    const b = await readBody(req);
    reviews.push({ id: nid('r'), table: resolveTableCode(String(b.table || '')), phone: b.phone, name: b.name, stars: Math.max(1, Math.min(5, parseInt(b.stars) || 5)), text: String(b.text || '').slice(0, 300), createdAt: Date.now() });
    return send(res, 200, { ok: true });
  }

  /* ---- service requests ---- */
  const REQ_TYPES = ['Water', 'Call waiter', 'Bill please', 'Clean table', 'Cutlery', 'Tissues'];
  if (p === '/api/requests' && req.method === 'POST') {
    const b = await readBody(req);
    if (!REQ_TYPES.includes(b.type)) return send(res, 400, { error: 'Bad request type' });
    const tbl = resolveTableCode(String(b.table || ''));
    const open = requests.find(r => r.table === tbl && r.type === b.type && r.status === 'open');
    if (open && Date.now() - open.createdAt < 120000) return send(res, 200, { ok: true, cooldown: true, request: open });
    const r = { id: nid('q'), table: tbl, type: b.type, phone: b.phone, name: b.name, status: 'open', createdAt: Date.now() };
    requests.push(r);
    return send(res, 200, { ok: true, request: r });
  }
  if (p.startsWith('/api/requests/') && p.endsWith('/done') && req.method === 'PATCH') {
    if (!needStaff(req, res)) return;
    const r = requests.find(x => x.id === p.split('/')[3]);
    if (!r) return send(res, 404, { error: 'Request not found' });
    r.status = 'done'; r.doneAt = Date.now();
    return send(res, 200, { ok: true });
  }

  /* ---- chat ---- */
  if (p === '/api/messages' && req.method === 'GET') {
    const table = resolveTableCode(q.get('table')), phone = q.get('phone');
    if (staffRole(req)) return send(res, 200, { messages: messages.filter(m => m.table === table && m.phone === phone) });
    return send(res, 200, { messages: messages.filter(m => m.table === table && m.phone === phone) });
  }
  if (p === '/api/messages' && req.method === 'POST') {
    const b = await readBody(req);
    const fromStaff = !!staffRole(req);
    const text = String(b.text || '').trim().slice(0, 500);
    if (!text) return send(res, 400, { error: 'Write a message' });
    const m = { id: nid('m'), table: resolveTableCode(String(b.table || '')), phone: b.phone, name: fromStaff ? 'Staff' : (b.name || 'Guest'), from: fromStaff ? 'staff' : 'guest', text, createdAt: Date.now(), read: false };
    messages.push(m);
    return send(res, 200, { ok: true, message: m });
  }

  /* ---- staff overview ---- */
  if (p === '/api/staff/overview' && req.method === 'GET') {
    if (!needStaff(req, res)) return;
    const today = dayKey(Date.now());
    const active = orders.filter(o => ['Placed', 'Accepted', 'Ready'].includes(o.status) || (o.status === 'Served' && !o.paid));
    const soldToday = orders.filter(o => o.paid && dayKey(o.createdAt) === today);
    const threadsMap = {};
    for (const m of messages) {
      const k = m.table + '|' + m.phone;
      if (!threadsMap[k]) threadsMap[k] = { table: m.table, phone: m.phone, name: m.name, last: m, unread: 0 };
      threadsMap[k].last = m;
      if (m.from === 'guest' && !m.read) threadsMap[k].unread++;
    }
    /* Sold Data date picker (Sam, 2026-11-27): every day that has
       paid orders, newest first, with its GST inclusive total, so
       the Sold Data screen can offer the day and swap to it. The
       picked day's own orders come from /api/staff/sold-orders. */
    const soldByDay = {};
    for (const o of orders) if (o.paid) (soldByDay[dayKey(o.createdAt)] = soldByDay[dayKey(o.createdAt)] || []).push(o);
    const soldDays = Object.keys(soldByDay).sort().reverse().map(k => ({
      day: k, total: soldByDay[k].reduce((s, o) => s + orderGrand(o), 0), count: soldByDay[k].length
    }));
    return send(res, 200, {
      role: staffRole(req), settings,
      orders: active.slice().sort((a, b) => a.createdAt - b.createdAt),
      requests: requests.filter(r => r.status === 'open'),
      tables: TABLES.map(t => tableState(t.code)),
      areas: AREAS.map(a => ({ name: a.name, floorImage: a.floorImage || null })),
      soldToday, soldTotal: soldToday.reduce((s, o) => s + orderGrand(o), 0), soldDays,
      threads: Object.values(threadsMap).sort((a, b) => b.last.createdAt - a.last.createdAt),
      menu, blocked
    });
  }
  /* ---- staff sold orders for one picked day ---- */
  if (p === '/api/staff/sold-orders' && req.method === 'GET') {
    if (!needStaff(req, res)) return;
    const day = String(q.get('day') || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(res, 400, { error: 'Pick a date' });
    const list = orders.filter(o => o.paid && dayKey(o.createdAt) === day).sort((a, b) => b.createdAt - a.createdAt);
    return send(res, 200, { day, orders: list, total: list.reduce((s, o) => s + orderGrand(o), 0), count: list.length });
  }
  /* ---- staff table bill history by date ----
     Powers the History section at the bottom of the floor table
     panel: every day that has bills at this table, newest first,
     each with its per guest bills, so staff can check and reprint
     a past day's bill for one guest or the whole table. */
  if (p === '/api/staff/table-history' && req.method === 'GET') {
    if (!needStaff(req, res)) return;
    const code = resolveTableCode(q.get('table'));
    if (!TABLES.find(t => t.code === code)) return send(res, 404, { error: 'Table not found' });
    const byDay = {};
    for (const o of tableOrders(code)) {
      if (o.status === 'Cancelled') continue;
      const k = dayKey(o.createdAt);
      (byDay[k] = byDay[k] || []).push(o);
    }
    const days = Object.keys(byDay).sort().reverse().slice(0, 62).map(k => {
      /* One fixed time order inside the day (Sam, 2026-11-27):
         orders run earliest first, so guests appear in the order
         of their first order that day and each guest's own orders
         run in the order they were placed. Never storage order. */
      const os = byDay[k].slice().sort((a, b) => a.createdAt - b.createdAt);
      const gmap = {};
      for (const o of os) {
        const g = gmap[o.guestPhone] || (gmap[o.guestPhone] = { phone: o.guestPhone, name: o.guestName, orders: [] });
        g.orders.push(o);
      }
      const guests = Object.values(gmap).map(g => ({
        phone: g.phone, name: g.name,
        total: billAmounts(g.orders).total,
        due: billAmounts(g.orders.filter(o => !o.paid)).grand,
        orders: g.orders.map(o => ({
          id: o.id, ts: o.createdAt,
          time: new Date(o.createdAt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }),
          items: o.items.map(it => ({ name: it.name, qty: it.qty, price: it.price })),
          total: orderGrand(o), paid: o.paid, tip: o.tip || 0
        }))
      }));
      return {
        day: k,
        total: billAmounts(os).total,
        due: billAmounts(os.filter(o => !o.paid)).grand,
        guests
      };
    });
    return send(res, 200, { table: code, days });
  }
  /* ---- staff panel bills: current session plus freed bills ----
     The floor table panel's Bills list (Sam, 2026-11-27, final
     model): the main list is only the guests of the table's
     currently active session, most recent first, and a guest who
     is still seated never appears anywhere else. Bills of guests
     whose table was marked free live under a date dropdown, a
     Today entry included for tables freed earlier today. The
     History section keeps its own endpoint and its own time
     order and is not built from this. */
  if (p === '/api/staff/table-bills' && req.method === 'GET') {
    if (!needStaff(req, res)) return;
    const code = resolveTableCode(q.get('table'));
    if (!TABLES.find(t => t.code === code)) return send(res, 404, { error: 'Table not found' });
    const s = sessions[code];
    const sid = s && s.active ? s.sessionId : null;
    const aggregate = list => {
      const map = {};
      for (const o of list) {
        if (!map[o.guestPhone]) map[o.guestPhone] = { entry: { phone: o.guestPhone, name: o.guestName, orders: [] }, firstAt: o.createdAt };
        const rec = map[o.guestPhone];
        if (o.createdAt < rec.firstAt) rec.firstAt = o.createdAt;
        rec.entry.orders.push({
          id: o.id, ts: o.createdAt,
          time: new Date(o.createdAt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }),
          items: o.items.map(it => ({ name: it.name, qty: it.qty, price: it.price })),
          total: orderGrand(o), tip: o.tip || 0, paid: o.paid
        });
      }
      return Object.values(map).sort((a, b) => b.firstAt - a.firstAt)
        .map(r => {
          r.entry.orders.sort((a, b) => a.ts - b.ts);
          const raw = list.filter(o => o.guestPhone === r.entry.phone);
          r.entry.bill = billAmounts(raw).total;
          r.entry.due = billAmounts(raw.filter(o => !o.paid)).grand;
          return r.entry;
        });
    };
    const live = tableOrders(code).filter(o => o.status !== 'Cancelled');
    const sessionPeople = sid ? aggregate(live.filter(o => o.sessionId === sid)) : [];
    /* Freed means a session staff actually marked free at this
       table (Sam, 2026-11-27: "my table history is not under drop
       down"). Counting every order outside the live session here
       poured the table's whole past history into this dropdown,
       the same days the History section below lists, so the two
       were conflated. History lives in the History section's own
       date dropdown; this dropdown holds freed bills only. */
    const freedIds = freedSessionIds[code] || new Set();
    const freed = live.filter(o => freedIds.has(o.sessionId));
    const byDay = {};
    for (const o of freed) (byDay[dayKey(o.createdAt)] = byDay[dayKey(o.createdAt)] || []).push(o);
    const days = Object.keys(byDay).sort().reverse().map(k => {
      const guests = aggregate(byDay[k]);
      return {
        day: k,
        total: guests.reduce((sum, g) => sum + g.bill, 0),
        due: guests.reduce((sum, g) => sum + g.due, 0),
        guests
      };
    });
    return send(res, 200, { table: code, sessionActive: !!sid, sessionPeople, days });
  }
  if (p === '/api/staff/read' && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const b = await readBody(req);
    const tbl = resolveTableCode(String(b.table || ''));
    for (const m of messages) if (m.table === tbl && m.phone === b.phone && m.from === 'guest') m.read = true;
    return send(res, 200, { ok: true });
  }

  /* ---- staff order creation ----
     Manual Order guest flow (Sam, 2026-11-27): a manual order is
     placed for a guest at the table. Picking a guest who is
     already seated asks nothing else: the order carries their
     name and number and lands on their bill exactly like one
     they placed themselves. A new guest gives a name and a 10
     digit mobile and confirms with a WhatsApp OTP before
     anything is placed (the OTP service at the top of this
     file: 6 digits, hashed at rest, 5 minute expiry, 3 verify
     attempts, 60 second resend cooldown; demo mode while no
     WhatsApp provider is connected). A wrong, expired or
     exhausted code places nothing. On the right code the guest
     is seated (as a member of the table's session, or as the
     table's guest when the table has no session) with the order
     on their bill. With no guest named at all the order stays a
     plain counter order, as before. */
  if (p === '/api/manual-order/otp' && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const b = await readBody(req);
    const table = resolveTableCode(String(b.table || ''));
    const name = String(b.name || '').trim();
    const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
    if (!TABLES.find(t => t.code === table)) return send(res, 400, { error: 'Pick a table first' });
    if (!name) return send(res, 400, { error: 'Add the guest name first' });
    if (phone.length !== 10) return send(res, 400, { error: 'Add a 10 digit mobile number' });
    if (blocked.includes(phone)) return send(res, 403, { error: 'This number is blocked at this cafe' });
    const key = 'manual-order|' + phone;
    const now = Date.now();
    const existing = otpStore[key];
    if (existing && now < existing.expiresAt && now - existing.sentAt < OTP_RESEND_MS) {
      const waitSec = Math.ceil((OTP_RESEND_MS - (now - existing.sentAt)) / 1000);
      return send(res, 429, { error: 'A code was just sent to this number. Wait ' + waitSec + ' seconds before resending.', resendInSec: waitSec });
    }
    const code = String(Math.floor(100000 + Math.random() * 900000));
    otpStore[key] = { hash: otpHash(code, phone), name, table, sentAt: now, expiresAt: now + OTP_TTL_MS, attempts: 0 };
    if (whatsappConfigured()) {
      try {
        await sendWhatsAppOtp(phone, code);
      } catch (e) {
        delete otpStore[key];
        return send(res, 502, { error: 'WhatsApp could not send the code. ' + (e.message || 'Please try again.') });
      }
      return send(res, 200, { ok: true, demoMode: false, expiresInSec: OTP_TTL_MS / 1000, resendInSec: OTP_RESEND_MS / 1000 });
    }
    return send(res, 200, { ok: true, demoMode: true, demoOtp: code, expiresInSec: OTP_TTL_MS / 1000, resendInSec: OTP_RESEND_MS / 1000 });
  }
  if (p === '/api/manual-order' && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const b = await readBody(req);
    const table = resolveTableCode(String(b.table || ''));
    if (!TABLES.find(t => t.code === table)) return send(res, 400, { error: 'Pick a table first' });
    const items = []; let total = 0;
    for (const it of (b.items || [])) {
      const d = menu.find(x => x.id === it.id); if (!d) continue;
      const qty = Math.max(1, parseInt(it.qty) || 1);
      items.push({ id: d.id, name: d.name, price: d.price, qty }); total += d.price * qty;
    }
    if (!items.length) return send(res, 400, { error: 'Add at least one item' });
    let guestName = 'Counter order', guestPhone = 'counter', sessionId = 'staff';
    const s = sessions[table];
    if (b.guestPhone) {
      guestPhone = String(b.guestPhone);
      if (!s || !s.active) return send(res, 400, { error: 'No guest is seated at this table' });
      const mb = s.members.find(x => x.phone === guestPhone);
      if (!mb) return send(res, 400, { error: 'That guest is not seated at this table' });
      guestName = mb.name; sessionId = s.sessionId;
    } else if (b.newGuest) {
      const name = String(b.newGuest.name || '').trim();
      const phone = String(b.newGuest.phone || '').replace(/\D/g, '').slice(-10);
      if (!name) return send(res, 400, { error: 'Add the guest name' });
      if (phone.length !== 10) return send(res, 400, { error: 'Add a 10 digit mobile number' });
      if (blocked.includes(phone)) return send(res, 403, { error: 'This number is blocked at this cafe' });
      const key = 'manual-order|' + phone;
      const rec = otpStore[key];
      if (!rec) return send(res, 400, { error: 'No code is waiting for this number. Send a new code first.' });
      if (Date.now() > rec.expiresAt) { delete otpStore[key]; return send(res, 400, { error: 'That code has expired. Send a new code and try again.' }); }
      if (otpHash(String(b.otp || ''), phone) !== rec.hash) {
        rec.attempts += 1;
        const left = OTP_MAX_ATTEMPTS - rec.attempts;
        if (left <= 0) { delete otpStore[key]; return send(res, 400, { error: 'That code did not match. Too many wrong tries, so the code is cancelled. Send a new code and try again.' }); }
        return send(res, 400, { error: 'That code did not match. ' + left + (left === 1 ? ' try' : ' tries') + ' left.' });
      }
      delete otpStore[key];
      let c = customers[phone];
      if (!c) { c = customers[phone] = { phone, name, visits: 0, totalSpent: 0, sessionCount: 0 }; }
      c.name = name;
      if (s && s.active) {
        if (!s.members.some(mb => mb.phone === phone)) s.members.push({ phone, name });
        sessionId = s.sessionId;
      } else {
        const ns = sessions[table] = { table, ordererPhone: phone, guestName: name, members: [{ phone, name }], joinAsks: [], active: true, status: 'active', startedAt: Date.now(), sessionId: nid('sess') };
        sessionId = ns.sessionId;
        c.sessionCount += 1; c.visits = c.sessionCount;
      }
      guestName = name; guestPhone = phone;
    }
    const o = { id: nid('o'), table, platform: false, source: '', customerName: '', guestName, guestPhone, sessionId, visitNumber: visitNumberFor(guestPhone), items, note: String(b.note || '').slice(0, 200), packaging: 0, total, tip: 0, status: 'Placed', paid: false, paidBy: null, createdAt: Date.now(), acceptedAt: null, readyAt: null, prepMinutes: null };
    orders.push(o);
    return send(res, 200, { ok: true, order: o });
  }

  /* ---- add a table (Sam, 2026-11-27) ----
     From the floor's Edit mode: creates a real table that lives
     in the same TABLES list as the seeded eight, so it shows on
     every floor, in every table picker, and in the guest flow at
     ?table=CODE. Code scheme: new tables continue the D
     series (D5, D6, and so on, always the next free number),
     start Round with 4 seats, and land on the first free spot
     on the canvas; staff drag and reshape them in the same edit
     mode straight away. */
  if (p === '/api/admin/tables' && req.method === 'POST') {
    if (!needStaff(req, res, ['manager', 'admin', 'kitchen'])) return;
    const area = AREAS[0];
    let num = 0;
    for (const t of TABLES) { const mm = /^D(\d+)$/.exec(t.code); if (mm) num = Math.max(num, +mm[1]); }
    num += 1;
    while (TABLES.some(t => t.code === 'D' + num)) num++;
    const code = 'D' + num;
    const spots = [];
    for (const gy of [0.16, 0.34, 0.52, 0.7, 0.88]) for (const gx of [0.1, 0.3, 0.5, 0.7, 0.9]) spots.push({ x: gx, y: gy });
    const spot = spots.find(sp => TABLES.every(t => Math.hypot(t.x - sp.x, (t.y - sp.y) * 0.8) > 0.17)) || { x: 0.5, y: 0.12 };
    const t = { code, area: area.name, x: spot.x, y: spot.y, shape: 'round', seats: 4, size: 1 };
    TABLES.push(t);
    area.tables.push(code);
    delete tableAliases[code]; // a fresh table with this code is the real one; a stale rename alias must not shadow it
    return send(res, 200, { ok: true, table: tableState(code) });
  }

  /* ---- delete a table (Sam, 2026-11-28) ----
     The floor editor's other half: Add had no way back. A table
     goes only when nothing live hangs off it: no guest session
     seated at it, and none of today's orders at it still unserved
     or unpaid, the same conditions that lock freeing a table.
     Past orders keep the code they were placed with, so history
     and Sold Data stay truthful after the table is gone. */
  if (p.startsWith('/api/admin/tables/') && req.method === 'DELETE') {
    if (!needStaff(req, res, ['manager', 'admin', 'kitchen'])) return;
    const code = resolveTableCode(decodeURIComponent(p.split('/')[4] || ''));
    const t = TABLES.find(x => x.code === code);
    if (!t) return send(res, 404, { error: 'Table not found' });
    const s = sessions[code];
    if (s && s.active) return send(res, 409, { error: 'Table ' + code + ' cannot be deleted while guests are seated at it. Free the table first.' });
    const today = dayKey(Date.now());
    const todays = tableOrders(code).filter(o => o.status !== 'Cancelled' && dayKey(o.createdAt) === today);
    const unserved = todays.filter(o => o.status !== 'Served').length;
    const unpaid = billAmounts(todays.filter(o => !o.paid)).grand;
    if (unserved || unpaid > 0) {
      const parts = [];
      if (unserved) parts.push(unserved + (unserved === 1 ? ' order' : ' orders') + ' not served');
      if (unpaid > 0) parts.push('₹' + unpaid.toLocaleString('en-IN') + ' unpaid');
      return send(res, 409, { error: 'Table ' + code + ' cannot be deleted yet. ' + parts.join(' and ') + '.' });
    }
    TABLES.splice(TABLES.indexOf(t), 1);
    const area = AREAS.find(a => a.name === t.area);
    if (area) { const ai = area.tables.indexOf(code); if (ai >= 0) area.tables.splice(ai, 1); }
    delete sessions[code];
    delete freedSessionIds[code];
    clearSeatRecords(code);
    /* Aliases die with the table: the deleted code itself, and
       any old code that used to point at it, resolve nowhere. */
    delete tableAliases[code];
    for (const k of Object.keys(tableAliases)) if (tableAliases[k] === code) delete tableAliases[k];
    return send(res, 200, { ok: true, code });
  }

  /* ---- rename a table (Sam, 2026-11-28) ----
     Floor edit can also change a table's name: its code, D1 to
     T1 or Patio 1. The name is short and plain (1 to 12 letters,
     numbers and spaces) and no two tables may share one.
     Sam's rule, stated twice the same day: renaming must NEVER
     sign out or disturb the customer seated at the table, and
     the new name must reach the customer's screen on its own.
     The first version moved only the session record, which
     stranded everything else: the guest's phone polls with the
     old code, the session lookup missed, the guest app read
     that as a signed out session, and the session's own orders
     stayed under the old code, so the due vanished from both
     the guest's pay sheet and the staff floor. Now a rename
     carries the whole live seating with it:
       the session record moves (as before);
       the live session's orders move, so tracking, dues and
         the pay sheet continue untouched (older history at the
         table keeps the code it was placed with, as before);
       open service and cash requests move, so nothing the
         seated guests are waiting on points at a dead code;
       the session members' chat messages move with them;
       freed bill records and seat records are rekeyed;
       live pay tokens and pending Razorpay records follow;
       and the old code is kept as an alias (tableAliases,
         persisted in the snapshot), so a phone still holding
         the old code, in its URL or its stored login, resolves
         to the renamed table, and the guest state's answer
         carries the new code back so the phone adopts it from
         its normal poll, with no refresh and no re-login. */
  if (p.startsWith('/api/admin/tables/') && p.endsWith('/name') && req.method === 'PATCH') {
    if (!needStaff(req, res, ['manager', 'admin', 'kitchen'])) return;
    const code = resolveTableCode(decodeURIComponent(p.split('/')[4] || ''));
    const t = TABLES.find(x => x.code === code);
    if (!t) return send(res, 404, { error: 'Table not found' });
    const b = await readBody(req);
    const name = String(b.name || '').trim();
    if (name.length < 1 || name.length > 12 || !/^[A-Za-z0-9 ]+$/.test(name)) {
      return send(res, 400, { error: 'Table name must be 1 to 12 letters, numbers or spaces.' });
    }
    if (TABLES.some(x => x !== t && x.code === name)) {
      return send(res, 409, { error: 'A table named ' + name + ' already exists. Pick another name.' });
    }
    if (name !== code) {
      t.code = name;
      const area = AREAS.find(a => a.name === t.area);
      if (area) { const ai = area.tables.indexOf(code); if (ai >= 0) area.tables[ai] = name; }
      const s = sessions[code];
      if (s) {
        s.table = name; sessions[name] = s; delete sessions[code];
        for (const o of orders) if (o.table === code && o.sessionId === s.sessionId) o.table = name;
        const phones = new Set((s.members || []).map(mb => mb.phone));
        for (const m of messages) if (m.table === code && phones.has(m.phone)) m.table = name;
      }
      for (const r of requests) if (r.table === code && r.status === 'open') r.table = name;
      if (freedSessionIds[code]) {
        const merged = freedSessionIds[name] || new Set();
        for (const id of freedSessionIds[code]) merged.add(id);
        freedSessionIds[name] = merged;
        delete freedSessionIds[code];
      }
      for (const store of [declinedSeats, declinedJoins, removedMembers]) {
        for (const k of Object.keys(store)) {
          if (k.startsWith(code + '|')) { store[name + k.slice(code.length)] = store[k]; delete store[k]; }
        }
      }
      for (const tok of Object.keys(payTokens)) if (payTokens[tok].table === code) payTokens[tok].table = name;
      for (const oid of Object.keys(rzpPending)) if (rzpPending[oid].table === code) rzpPending[oid].table = name;
      tableAliases[code] = name;
      delete tableAliases[name]; // the new code is a real table now; no alias may shadow it
    }
    return send(res, 200, { ok: true, table: tableState(name) });
  }
  if (p === '/api/platform-order' && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const b = await readBody(req);
    const sources = ['Phone', 'Swiggy', 'Zomato', 'Website', 'Other'];
    if (!sources.includes(b.source)) return send(res, 400, { error: 'Pick a source' });
    const items = []; let total = 0;
    for (const it of (b.items || [])) {
      const d = menu.find(x => x.id === it.id); if (!d) continue;
      const qty = Math.max(1, parseInt(it.qty) || 1);
      items.push({ id: d.id, name: d.name, price: d.price, qty }); total += d.price * qty;
    }
    if (!items.length) return send(res, 400, { error: 'Add at least one item' });
    const o = { id: nid('o'), table: null, platform: true, source: b.source, customerName: String(b.customerName || 'Platform guest'), guestName: String(b.customerName || 'Platform guest'), guestPhone: 'platform', sessionId: 'platform', visitNumber: 1, items, note: String(b.note || '').slice(0, 200), packaging: Math.max(0, parseInt(b.packaging) || 0), total, tip: 0, status: 'Placed', paid: true, paidBy: 'platform', createdAt: Date.now(), acceptedAt: null, readyAt: null, prepMinutes: null };
    orders.push(o);
    return send(res, 200, { ok: true, order: o });
  }
  if (p.startsWith('/api/tables/') && p.endsWith('/free') && req.method === 'POST') {
    if (!needStaff(req, res, ['manager', 'admin', 'kitchen'])) return;
    const code = resolveTableCode(decodeURIComponent(p.split('/')[3] || ''));
    const block = freeBlock(code);
    if (block) return send(res, 409, { error: block });
    /* Remember this session as freed before it goes: its bills are
       the ones that belong under the panel Bills dropdown's date
       entries. Older history at the table was never a freed
       session here and stays in the History section only. */
    const fs = sessions[code];
    if (fs && fs.sessionId) (freedSessionIds[code] = freedSessionIds[code] || new Set()).add(fs.sessionId);
    delete sessions[code]; // clears the session, its members and any waiting join asks
    clearSeatRecords(code);
    return send(res, 200, { ok: true });
  }

  /* ---- staff accept or decline a waiting guest session ---- */
  if (p.startsWith('/api/tables/') && p.endsWith('/session/accept') && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const code = resolveTableCode(decodeURIComponent(p.split('/')[3] || ''));
    const s = sessions[code];
    if (!s || !s.active) return send(res, 404, { error: 'No guest is waiting at this table' });
    s.status = 'active';
    return send(res, 200, { ok: true });
  }
  if (p.startsWith('/api/tables/') && p.endsWith('/session/decline') && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const code = resolveTableCode(decodeURIComponent(p.split('/')[3] || ''));
    /* Declining ends the session, so the free table lock applies
       here too: a seated guest with food coming or a bill open
       cannot be ended away. A waiting guest has no orders yet, so
       the normal decline of a pending seat is never blocked. */
    const block = freeBlock(code);
    if (block) return send(res, 409, { error: block });
    const s = sessions[code];
    if (s && s.active) {
      declinedSeats[code + '|' + s.ordererPhone] = Date.now();
      if (s.sessionId) (freedSessionIds[code] = freedSessionIds[code] || new Set()).add(s.sessionId);
      s.active = false;
    }
    return send(res, 200, { ok: true });
  }

  /* ---- staff allow or deny a join ask, and remove a member ----
     A join ask is one guest asking to share a table that already
     has its orderer. Allowing adds them to the session members so
     they can order under their own name; denying clears the ask
     and the guest sees the polite could not confirm message.
     Removing a member ends that guest's seat only; the orderer and
     the rest of the table carry on. A member cannot be removed
     while any of today's orders of theirs at the table is still
     unserved, or while they still owe anything on them; both the
     food and the money must be finished first (memberBlock). */
  if (p.startsWith('/api/tables/') && p.endsWith('/session/join/allow') && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const code = resolveTableCode(decodeURIComponent(p.split('/')[3] || ''));
    const b = await readBody(req);
    const phone = String(b.phone || '');
    const s = sessions[code];
    if (!s || !s.active) return send(res, 404, { error: 'No guest session at this table' });
    s.joinAsks = s.joinAsks || [];
    const i = s.joinAsks.findIndex(j => j.phone === phone);
    if (i < 0) return send(res, 404, { error: 'That join request is no longer waiting' });
    const ask = s.joinAsks.splice(i, 1)[0];
    if (!s.members.some(mb => mb.phone === phone)) s.members.push({ phone, name: ask.name });
    const c = customers[phone];
    if (c) { c.sessionCount += 1; c.visits = c.sessionCount; }
    delete declinedJoins[code + '|' + phone];
    delete removedMembers[code + '|' + phone];
    return send(res, 200, { ok: true });
  }
  if (p.startsWith('/api/tables/') && p.endsWith('/session/join/deny') && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const code = resolveTableCode(decodeURIComponent(p.split('/')[3] || ''));
    const b = await readBody(req);
    const phone = String(b.phone || '');
    const s = sessions[code];
    if (!s || !s.active) return send(res, 404, { error: 'No guest session at this table' });
    s.joinAsks = s.joinAsks || [];
    const i = s.joinAsks.findIndex(j => j.phone === phone);
    if (i < 0) return send(res, 404, { error: 'That join request is no longer waiting' });
    s.joinAsks.splice(i, 1);
    declinedJoins[code + '|' + phone] = Date.now();
    return send(res, 200, { ok: true });
  }
  if (p.startsWith('/api/tables/') && p.endsWith('/session/remove-member') && req.method === 'POST') {
    if (!needStaff(req, res)) return;
    const code = resolveTableCode(decodeURIComponent(p.split('/')[3] || ''));
    const b = await readBody(req);
    const phone = String(b.phone || '');
    const s = sessions[code];
    if (!s || !s.active) return send(res, 404, { error: 'No guest session at this table' });
    if (phone === s.ordererPhone) return send(res, 400, { error: 'The first guest at the table leaves when the table is freed.' });
    const i = s.members.findIndex(mb => mb.phone === phone);
    if (i < 0) return send(res, 404, { error: 'That guest is not seated at this table' });
    const block = memberBlock(code, phone);
    if (block) return send(res, 409, { error: block });
    s.members.splice(i, 1);
    removedMembers[code + '|' + phone] = Date.now();
    return send(res, 200, { ok: true });
  }

  /* ---- menu toggle for any staff ---- */
  if (p.startsWith('/api/staff/menu/') && p.endsWith('/toggle') && req.method === 'PATCH') {
    if (!needStaff(req, res)) return;
    const d = menu.find(x => x.id === p.split('/')[4]);
    if (!d) return send(res, 404, { error: 'Dish not found' });
    d.available = !d.available;
    return send(res, 200, { ok: true, available: d.available });
  }

  /* ---- blocked numbers (manager and admin) ---- */
  if (p === '/api/blocked' && req.method === 'GET') { if (!needStaff(req, res, ['manager', 'admin'])) return; return send(res, 200, { blocked }); }
  if (p === '/api/blocked' && req.method === 'POST') {
    if (!needStaff(req, res, ['manager', 'admin'])) return;
    const b = await readBody(req);
    const phone = String(b.phone || '').trim();
    if (phone && !blocked.includes(phone)) blocked.push(phone);
    return send(res, 200, { ok: true, blocked });
  }
  if (p === '/api/blocked' && req.method === 'DELETE') {
    if (!needStaff(req, res, ['manager', 'admin'])) return;
    const b = await readBody(req);
    const i = blocked.indexOf(String(b.phone || ''));
    if (i >= 0) blocked.splice(i, 1);
    return send(res, 200, { ok: true, blocked });
  }

  /* ---- floor plan layout, batch (manager and owner, and kitchen
     while its floor is in Edit floor mode): moves a whole drag
     selected group of tables in one save ---- */
  if (p === '/api/admin/tables/layout-batch' && req.method === 'PATCH') {
    if (!needStaff(req, res, ['manager', 'admin', 'kitchen'])) return;
    const b = await readBody(req);
    const items = Array.isArray(b.tables) ? b.tables : [];
    const out = [];
    for (const it of items) {
      const t = TABLES.find(x => x.code === resolveTableCode(String((it && it.code) || '')));
      if (!t) continue;
      if (typeof it.x === 'number' && isFinite(it.x)) t.x = Math.min(0.97, Math.max(0.03, it.x));
      if (typeof it.y === 'number' && isFinite(it.y)) t.y = Math.min(0.95, Math.max(0.05, it.y));
      out.push({ code: t.code, x: t.x, y: t.y });
    }
    return send(res, 200, { ok: true, tables: out });
  }

  /* ---- floor plan layout (manager and owner, and kitchen while
     its floor is in Edit floor mode) ---- */
  if (p.startsWith('/api/admin/tables/') && p.endsWith('/layout') && req.method === 'PATCH') {
    if (!needStaff(req, res, ['manager', 'admin', 'kitchen'])) return;
    const t = TABLES.find(x => x.code === resolveTableCode(decodeURIComponent(p.split('/')[4] || '')));
    if (!t) return send(res, 404, { error: 'Table not found' });
    const b = await readBody(req);
    if (typeof b.x === 'number' && isFinite(b.x)) t.x = Math.min(0.97, Math.max(0.03, b.x));
    if (typeof b.y === 'number' && isFinite(b.y)) t.y = Math.min(0.95, Math.max(0.05, b.y));
    if (['round', 'square', 'rectangle'].includes(b.shape)) t.shape = b.shape;
    if (b.seats != null) { const n = parseInt(b.seats, 10); if (Number.isFinite(n)) t.seats = Math.min(30, Math.max(1, n)); }
    if (b.size != null) { const s = parseFloat(b.size); if (Number.isFinite(s)) t.size = Math.round(Math.min(1.6, Math.max(0.7, s)) * 10) / 10; }
    if (b.rotation != null) { const r = parseFloat(b.rotation); if (Number.isFinite(r)) t.rotation = ((Math.round(r) % 360) + 360) % 360; }
    return send(res, 200, { ok: true, table: { code: t.code, x: t.x, y: t.y, shape: t.shape, seats: t.seats, size: t.size, rotation: t.rotation || 0 } });
  }

  /* ---- floor base picture per area (owner only) ---- */
  if (p.startsWith('/api/admin/areas/') && p.endsWith('/floor-image') && req.method === 'POST') {
    if (!needStaff(req, res, ['admin'])) return;
    const a = AREAS.find(x => x.name === decodeURIComponent(p.split('/')[4]));
    if (!a) return send(res, 404, { error: 'Area not found' });
    const b = await readBody(req, 3400000);
    if (b.__tooBig) return send(res, 413, { error: 'That picture is too large. Pick an image file under about 2.5 MB.' });
    if (b.image === null || b.image === '') { a.floorImage = null; return send(res, 200, { ok: true, floorImage: null }); }
    if (typeof b.image !== 'string' || !b.image.startsWith('data:image/')) return send(res, 400, { error: 'That file is not a picture. Pick an image file.' });
    if (b.image.length > 2600000) return send(res, 413, { error: 'That picture is too large. Pick an image file under about 2.5 MB.' });
    a.floorImage = b.image;
    return send(res, 200, { ok: true });
  }

  /* ---- admin ---- */
  if (p === '/api/admin/dashboard' && req.method === 'GET') {
    if (!needStaff(req, res, ['admin'])) return;
    const today = dayKey(Date.now());
    const paidToday = orders.filter(o => o.paid && dayKey(o.createdAt) === today);
    const salesToday = paidToday.reduce((s, o) => s + orderGrand(o), 0);
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const ts = Date.now() - i * 86400000, k = dayKey(ts);
      const dayOrders = orders.filter(o => o.paid && dayKey(o.createdAt) === k);
      days.push({ day: k, label: new Date(ts).toLocaleDateString('en-IN', { weekday: 'short' }), sales: dayOrders.reduce((s, o) => s + orderGrand(o), 0), orders: dayOrders.length });
    }
    /* Top dishes (Sam, 2026-11-28): the Top 5 dishes card on
       the Owner dashboard gets a period selector, so the payload
       carries the top 5 for three windows side by side and the
       client switches without another fetch. The default list
       keeps its original meaning, every paid order in the app,
       and is computed exactly as before. Week is the current
       week, Sunday to Saturday, and Month is the current
       calendar month, the same windows the owner period report
       above uses. Only the time window changes: the counting is
       identical for all three, paid orders only, item
       quantities summed by dish name, sorted by quantity with
       ties keeping first seen order, top 5 only. */
    const topDishList = inWindow => {
      const dishCount = {};
      for (const o of orders) if (o.paid && inWindow(o)) for (const it of o.items) { dishCount[it.name] = (dishCount[it.name] || 0) + it.qty; }
      return Object.entries(dishCount).map(([name, qty]) => ({ name, qty })).sort((a, b) => b.qty - a.qty).slice(0, 5);
    };
    const topDishes = topDishList(() => true);
    const weekStart = new Date(); weekStart.setDate(weekStart.getDate() - weekStart.getDay());
    const weekKeys = new Set();
    for (let i = 0; i < 7; i++) { const dt = new Date(weekStart); dt.setDate(weekStart.getDate() + i); weekKeys.add(dayKey(dt.getTime())); }
    const topDishesWeek = topDishList(o => weekKeys.has(dayKey(o.createdAt)));
    const mk = monthKey(Date.now());
    const topDishesMonth = topDishList(o => monthKey(o.createdAt) === mk);
    const monthOrders = orders.filter(o => o.paid && monthKey(o.createdAt) === mk);
    const monthSales = monthOrders.reduce((s, o) => s + orderGrand(o), 0);
    const manualMonthExpenses = expenses.filter(e => monthKey(new Date(e.date).getTime() || Date.now()) === mk).reduce((s, e) => s + e.amount, 0);
    /* Sam's inventory rule: stock taken to the kitchen this
       month counts as an expense too, on top of the manual
       entries, and the Profit Report shows it as its own
       computed line from the same total. */
    const monthConsumption = consumptionMonth(mk);
    const monthExpenses = manualMonthExpenses + monthConsumption;
    const salToday = salaryForDay(today);
    const attSummary = staffList.map(s => {
      const rec = attendance[s.id] || {};
      let present = 0, absent = 0;
      for (const d of Object.keys(rec)) if (d.startsWith(mk)) { if (rec[d] === 'present') present++; else absent++; }
      const daysInMonth = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate();
      const earned = Math.round(s.salary * present / daysInMonth);
      return { id: s.id, name: s.name, role: s.role, salary: s.salary, present, absent, earned };
    });
    return send(res, 200, {
      salesToday, ordersToday: paidToday.length,
      /* Stock taken to the kitchen today, valued at the price
         of the moment it was taken. The Profit Report pairs it
         with salesToday for its Today strip: profit today is
         sales today minus this figure and minus today's
         salary cost below. */
      inventoryUsedToday: consumptionIn(today, today),
      /* Today's salary cost on the same one day rule as the
         day report (see salaryForDay): the Profit Report Today
         strip reads both figures from this one payload, so
         profit today is sales today minus inventory used today
         minus this salary cost, with no extra fetch. */
      salaryCostToday: salToday.salaryCost,
      salaryRowsToday: salToday.employees,
      avgBill: paidToday.length ? Math.round(salesToday / paidToday.length) : 0,
      liveTables: TABLES.map(t => tableState(t.code)).filter(t => t.occupied).length,
      days, topDishes, topDishesWeek, topDishesMonth,
      liveFeed: orders.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 10),
      customers: Object.values(customers).sort((a, b) => b.totalSpent - a.totalSpent),
      reviews,
      month: { key: mk, sales: monthSales, expenses: monthExpenses, profit: monthSales - monthExpenses, list: expenses, consumption: monthConsumption },
      attendance: attSummary, attendanceRaw: attendance, staffList, today
    });
  }
  /* ---- owner period report (Sam, 2026-11-28) ----
     Sales, expenses and profit for a picked day, week, month or
     year, behind the Owner dashboard's period explorer. Sales are the
     GST inclusive grand totals (orderGrand, the same helper the
     rest of the app uses) of paid orders; expenses are the same
     expense entries the Monthly Profit Report edits; profit is
     sales minus expenses. Sam's present period rule: a period
     that is still running, the current week, the current month,
     and the current month inside a year, reports its sales only,
     because its expenses and profit are not final yet. Completed
     periods report all three. Weeks run Sunday to Saturday, the
     same span the dashboard chart labels have always used. */
  if (p === '/api/owner/report' && req.method === 'GET') {
    if (!needStaff(req, res, ['admin'])) return;
    const mode = String(q.get('mode') || 'week');
    const anchor = String(q.get('anchor') || '');
    const todayK = dayKey(Date.now());
    const salesOn = k => orders.filter(o => o.paid && dayKey(o.createdAt) === k).reduce((s, o) => s + orderGrand(o), 0);
    /* Expenses in a period are the manual entries plus the
       value of stock taken to the kitchen in that period
       (Sam's inventory rule), so a completed week, month or
       month of a year always carries both. */
    const expensesIn = (from, to) => expenses.filter(e => e.date >= from && e.date <= to).reduce((s, e) => s + e.amount, 0) + consumptionIn(from, to);
    /* One single day (Sam, 2026-11-28): the day's sales, the
       stock the kitchen took that day and the day's salary
       cost on the one day rule (see salaryForDay), so profit
       for the day is sales minus inventory used minus salary.
       A day always reports in full, today included, because
       all three figures are known the moment they happen; the
       present period rule above governs the week, month and
       year views only. Future days are refused. */
    if (mode === 'day') {
      const date = String(q.get('date') || todayK);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(res, 400, { error: 'Pick a day' });
      const dt = new Date(date + 'T12:00:00');
      if (isNaN(dt.getTime()) || dt.getDate() !== +date.slice(8, 10)) return send(res, 400, { error: 'Pick a day' });
      if (date > todayK) return send(res, 400, { error: 'That day has not happened yet.' });
      const dayOrders = orders.filter(o => o.paid && dayKey(o.createdAt) === date);
      const sales = dayOrders.reduce((s, o) => s + orderGrand(o), 0);
      const inventoryUsed = consumptionIn(date, date);
      const sal = salaryForDay(date);
      const profit = Math.round((sales - inventoryUsed - sal.salaryCost) * 100) / 100;
      return send(res, 200, { mode, date, sales, orders: dayOrders.length, inventoryUsed, salaryCost: sal.salaryCost, employees: sal.employees, profit });
    }
    if (mode === 'week') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(anchor)) return send(res, 400, { error: 'Pick a date' });
      const picked = new Date(anchor + 'T00:00:00');
      if (isNaN(picked.getTime())) return send(res, 400, { error: 'Pick a date' });
      const start = new Date(picked); start.setDate(picked.getDate() - picked.getDay());
      const series = [];
      let sales = 0;
      for (let i = 0; i < 7; i++) {
        const dt = new Date(start); dt.setDate(start.getDate() + i);
        const k = dayKey(dt.getTime());
        const sv = salesOn(k); sales += sv;
        series.push({ day: k, label: dt.toLocaleDateString('en-IN', { weekday: 'short' }), sales: sv });
      }
      const ongoing = todayK >= series[0].day && todayK <= series[6].day;
      const exp = ongoing ? null : expensesIn(series[0].day, series[6].day);
      return send(res, 200, { mode, anchor, ongoing, series, totals: { sales, expenses: exp, profit: exp === null ? null : sales - exp } });
    }
    if (mode === 'month') {
      if (!/^\d{4}-\d{2}$/.test(anchor)) return send(res, 400, { error: 'Pick a month' });
      const yr = +anchor.slice(0, 4), mo = +anchor.slice(5, 7);
      if (mo < 1 || mo > 12) return send(res, 400, { error: 'Pick a month' });
      const daysIn = new Date(yr, mo, 0).getDate();
      const series = [];
      let sales = 0;
      for (let dnum = 1; dnum <= daysIn; dnum++) {
        const k = anchor + '-' + String(dnum).padStart(2, '0');
        const sv = salesOn(k); sales += sv;
        series.push({ day: k, label: String(dnum), sales: sv });
      }
      const ongoing = anchor === todayK.slice(0, 7);
      const exp = ongoing ? null : expensesIn(anchor + '-01', anchor + '-' + String(daysIn).padStart(2, '0'));
      return send(res, 200, { mode, anchor, ongoing, series, totals: { sales, expenses: exp, profit: exp === null ? null : sales - exp } });
    }
    if (mode === 'year') {
      if (!/^\d{4}$/.test(anchor)) return send(res, 400, { error: 'Pick a year' });
      const curMonthK = todayK.slice(0, 7);
      const series = [];
      let sales = 0, expDone = 0, profitDone = 0, partial = false;
      for (let mo = 1; mo <= 12; mo++) {
        const mk = anchor + '-' + String(mo).padStart(2, '0');
        const daysIn = new Date(+anchor, mo, 0).getDate();
        let ms = 0;
        for (let dnum = 1; dnum <= daysIn; dnum++) ms += salesOn(mk + '-' + String(dnum).padStart(2, '0'));
        const ongoing = mk === curMonthK;
        if (ongoing) partial = true;
        const me = ongoing ? null : expensesIn(mk + '-01', mk + '-' + String(daysIn).padStart(2, '0'));
        sales += ms;
        if (me !== null) { expDone += me; profitDone += ms - me; }
        series.push({ month: mk, label: new Date(+anchor, mo - 1, 1).toLocaleDateString('en-IN', { month: 'short' }), sales: ms, expenses: me, profit: me === null ? null : ms - me, ongoing });
      }
      /* Year totals: sales counts every month; expenses and
         profit cover the completed months only, and partial
         says so when the running month is inside this year. */
      return send(res, 200, { mode, anchor, ongoing: partial, series, totals: { sales, expenses: expDone, profit: profitDone, partial } });
    }
    return send(res, 400, { error: 'Bad mode' });
  }
  if (p === '/api/admin/menu' && req.method === 'POST') {
    if (!needStaff(req, res, ['admin'])) return;
    const b = await readBody(req);
    if (!b.name || !(+b.price > 0)) return send(res, 400, { error: 'Dish needs a name and a price' });
    const d = { id: nid('d'), category: String(b.category || 'Main Course'), name: String(b.name), price: +b.price, veg: !!b.veg, img: 'assets/dishes/pizza.jpg', desc: String(b.desc || 'Freshly made at the cafe.'), available: true };
    menu.push(d);
    return send(res, 200, { ok: true, dish: d });
  }
  if (p.startsWith('/api/admin/menu/') && req.method === 'PATCH') {
    if (!needStaff(req, res, ['admin'])) return;
    const d = menu.find(x => x.id === p.split('/')[4]);
    if (!d) return send(res, 404, { error: 'Dish not found' });
    /* The body limit is raised here: a dish image sent as a data
       URI (Menu Manager, Sam, 2026-11-28) is larger than the
       default 1 MB request cap. */
    const b = await readBody(req, 1600000);
    if (b.__tooBig) return send(res, 413, { error: 'That save is too large. Pick a smaller picture.' });
    if (b.name) d.name = String(b.name);
    if (+b.price > 0) d.price = +b.price;
    if (b.category) d.category = String(b.category).trim().slice(0, 60) || d.category;
    /* Dish image: either an http(s) link or a data:image URI
       from the browser's downscale (max 800 px, about 800 KB of
       image, which is about 1.15 MB of data URI text). Anything
       else, or anything larger, is refused and the old image
       stays. The value lives on the dish object, so it rides
       the state snapshot like every other dish field. */
    if (b.img !== undefined && b.img !== null && String(b.img) !== '') {
      const img = String(b.img);
      if (img.startsWith('data:image/')) {
        if (img.length > 1150000) return send(res, 413, { error: 'That image is too large. Pick a smaller picture.' });
        d.img = img;
      } else if (/^https?:\/\//i.test(img)) {
        if (img.length > 2000) return send(res, 400, { error: 'That image link is too long.' });
        d.img = img;
      } else {
        return send(res, 400, { error: 'Image must be a picture file or an http image link.' });
      }
    }
    if (typeof b.available === 'boolean') d.available = b.available;
    return send(res, 200, { ok: true, dish: d });
  }
  if (p.startsWith('/api/admin/menu/') && req.method === 'DELETE') {
    if (!needStaff(req, res, ['admin'])) return;
    const id = p.split('/')[4];
    menu = menu.filter(x => x.id !== id);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/attendance' && req.method === 'POST') {
    if (!needStaff(req, res, ['admin'])) return;
    const b = await readBody(req);
    if (!staffList.find(s => s.id === b.staffId)) return send(res, 400, { error: 'Staff not found' });
    if (!['present', 'absent'].includes(b.status)) return send(res, 400, { error: 'Bad status' });
    /* Back dated marks (Sam, 2026-11-28): a date in the body
       is honoured, with two guards. Never a future date, and
       not further back than the last 12 months. No date still
       means today, as before. YYYY-MM-DD strings compare
       correctly as plain text. */
    if (b.date !== undefined && b.date !== null && b.date !== '') {
      if (typeof b.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) return send(res, 400, { error: 'That date is not valid. Pick a date from the calendar.' });
      const dt = new Date(b.date + 'T12:00:00');
      if (isNaN(dt) || dt.getDate() !== +b.date.slice(8, 10)) return send(res, 400, { error: 'That date is not valid. Pick a date from the calendar.' });
      if (b.date > dayKey(Date.now())) return send(res, 400, { error: 'Attendance cannot be marked for a future date.' });
      const nowD = new Date();
      const cut = dayKey(new Date(nowD.getFullYear(), nowD.getMonth() - 12, nowD.getDate()).getTime());
      if (b.date < cut) return send(res, 400, { error: 'That date is too far back. Attendance can be marked for the last 12 months.' });
    }
    (attendance[b.staffId] = attendance[b.staffId] || {})[b.date || dayKey(Date.now())] = b.status;
    return send(res, 200, { ok: true });
  }
  /* ---- inventory (Sam, 2026-11-28) ----
     Stock the cafe buys in, and what the kitchen takes out of
     it. Taking stock to the kitchen is the only consumption
     action, and it is manual: nothing here reads orders or
     recipes. Each issue writes a record priced at that moment,
     and the record's value counts as an expense on its day
     (see consumptionIn). Owner and Manager run the stock:
     adding items, adding stock, deleting items and managing
     the category list. The Kitchen can open the section, see
     what is left and take stock to the kitchen; every issue
     record carries the time and the role that took it, so the
     end of day consumed view and the daily profit figures read
     from the same records. */
  if (p === '/api/inventory' && req.method === 'GET') {
    if (!needStaff(req, res, ['manager', 'admin', 'kitchen'])) return;
    const mk = monthKey(Date.now());
    const used = {};
    for (const c of consumption) if (c.date.startsWith(mk)) {
      const u = used[c.itemId] = used[c.itemId] || { qty: 0, value: 0 };
      u.qty = roundQty(u.qty + c.qty); u.value += c.value;
    }
    return send(res, 200, { items: inventory, categories: invCategories, log: consumption.slice().reverse().slice(0, 200), usedThisMonth: used, month: mk });
  }
  /* Add a category to the stored list (Owner and Manager).
     Names are short and plain; a name already in the list, in
     any letter case, is refused so the list stays clean. */
  if (p === '/api/inventory/categories' && req.method === 'POST') {
    if (!needStaff(req, res, ['manager', 'admin'])) return;
    const b = await readBody(req);
    const name = String(b.name || '').trim().replace(/\s+/g, ' ');
    if (name.length < 1 || name.length > 30 || !/^[A-Za-z0-9 &]+$/.test(name)) {
      return send(res, 400, { error: 'Category name must be 1 to 30 characters: letters, numbers, spaces or &.' });
    }
    if (invCategories.some(c => c.toLowerCase() === name.toLowerCase())) {
      return send(res, 400, { error: 'That category is already in the list.' });
    }
    invCategories.push(name);
    return send(res, 200, { ok: true, categories: invCategories });
  }
  /* One day of kitchen use records, for the end of day
     consumed view on the Inventory screen. Any staff role that
     can open Inventory can read it. Future days are refused:
     nothing can have been taken on a day that has not happened. */
  if (p === '/api/inventory/consumption' && req.method === 'GET') {
    if (!needStaff(req, res, ['manager', 'admin', 'kitchen'])) return;
    const date = String(q.get('date') || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(new Date(date + 'T00:00:00').getTime())) {
      return send(res, 400, { error: 'Pick a day to view.' });
    }
    if (date > dayKey(Date.now())) return send(res, 400, { error: 'That day has not happened yet.' });
    const records = consumption.filter(c => c.date === date);
    const total = Math.round(records.reduce((s, c) => s + c.value, 0) * 100) / 100;
    return send(res, 200, { date, records, total });
  }
  if (p === '/api/inventory' && req.method === 'POST') {
    if (!needStaff(req, res, ['manager', 'admin'])) return;
    const b = await readBody(req);
    const name = String(b.name || '').trim();
    const unit = String(b.unit || '').trim();
    if (!name) return send(res, 400, { error: 'Give the item a name.' });
    if (name.length > 40) return send(res, 400, { error: 'That item name is too long.' });
    if (!unit) return send(res, 400, { error: 'Give the item a unit, like kg, L or pcs.' });
    if (unit.length > 10) return send(res, 400, { error: 'That unit label is too long.' });
    if (!(+b.qty >= 0)) return send(res, 400, { error: 'Quantity cannot be negative.' });
    if (!(+b.pricePerUnit > 0)) return send(res, 400, { error: 'Price per unit must be above zero.' });
    /* The category rides along as plain text. A name from the
       stored list is the normal case; anything else is stored
       as given rather than refused, so an older client can
       never break item adding, and the stock list groups it
       under its own heading. */
    const category = String(b.category || '').trim().slice(0, 30);
    const item = { id: nid('inv'), name, unit, stockQty: roundQty(+b.qty), pricePerUnit: +b.pricePerUnit, category };
    inventory.push(item);
    return send(res, 200, { ok: true, item });
  }
  if (p.startsWith('/api/inventory/') && p.endsWith('/stock') && req.method === 'PATCH') {
    if (!needStaff(req, res, ['manager', 'admin'])) return;
    const item = inventory.find(x => x.id === p.split('/')[3]);
    if (!item) return send(res, 404, { error: 'Item not found' });
    const b = await readBody(req);
    if (!(+b.qty > 0)) return send(res, 400, { error: 'Enter how much stock arrived.' });
    item.stockQty = roundQty(item.stockQty + (+b.qty));
    if (+b.pricePerUnit > 0) item.pricePerUnit = +b.pricePerUnit;
    return send(res, 200, { ok: true, item });
  }
  if (p.startsWith('/api/inventory/') && p.endsWith('/issue') && req.method === 'POST') {
    const taker = needStaff(req, res, ['manager', 'admin', 'kitchen']);
    if (!taker) return;
    const item = inventory.find(x => x.id === p.split('/')[3]);
    if (!item) return send(res, 404, { error: 'Item not found' });
    const b = await readBody(req);
    const qty = +b.qty;
    if (!(qty > 0)) return send(res, 400, { error: 'Enter how much goes to the kitchen.' });
    if (qty > item.stockQty + 1e-9) return send(res, 400, { error: 'Only ' + roundQty(item.stockQty) + ' ' + item.unit + ' of ' + item.name + ' in stock. Reduce the quantity.' });
    item.stockQty = roundQty(item.stockQty - qty);
    /* The record carries the moment it happened and the role
       that took the stock, on top of the day key every figure
       is counted by. Records written before this carry neither,
       and the screens read them as plain day entries. */
    const record = { id: nid('use'), itemId: item.id, name: item.name, qty: roundQty(qty), unit: item.unit, pricePerUnit: item.pricePerUnit, value: Math.round(qty * item.pricePerUnit * 100) / 100, date: dayKey(Date.now()), at: Date.now(), by: taker };
    consumption.push(record);
    return send(res, 200, { ok: true, item, record });
  }
  if (p.startsWith('/api/inventory/') && req.method === 'DELETE') {
    if (!needStaff(req, res, ['manager', 'admin'])) return;
    const id = p.split('/')[3];
    const ix = inventory.findIndex(x => x.id === id);
    if (ix < 0) return send(res, 404, { error: 'Item not found' });
    inventory.splice(ix, 1);
    /* The item goes; its kitchen use records stay in the log,
       so past months keep their expense figures. */
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/expenses' && req.method === 'POST') {
    if (!needStaff(req, res, ['admin'])) return;
    const b = await readBody(req);
    if (!b.label || !(+b.amount > 0)) return send(res, 400, { error: 'Expense needs a label and an amount' });
    const e = { id: nid('e'), label: String(b.label), amount: +b.amount, date: dayKey(Date.now()) };
    expenses.push(e);
    return send(res, 200, { ok: true, expense: e });
  }
  if (p.startsWith('/api/admin/expenses/') && req.method === 'DELETE') {
    if (!needStaff(req, res, ['admin'])) return;
    const id = p.split('/')[4];
    const i = expenses.findIndex(e => e.id === id);
    if (i >= 0) expenses.splice(i, 1);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/settings' && req.method === 'PATCH') {
    if (!needStaff(req, res, ['admin'])) return;
    const b = await readBody(req);
    if (b.cafeName) settings.cafeName = String(b.cafeName);
    if (b.wifiName) settings.wifiName = String(b.wifiName);
    if (b.wifiPass) settings.wifiPass = String(b.wifiPass);
    if (b.googleReviewUrl) settings.googleReviewUrl = String(b.googleReviewUrl);
    if (b.instagramUrl) settings.instagramUrl = String(b.instagramUrl);
    return send(res, 200, { ok: true, settings });
  }

  return send(res, 404, { error: 'Unknown route' });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname.startsWith('/api/')) {
      await api(req, res, u);
      /* Every non GET api call may have mutated state; marking it
         dirty here covers all routes at one choke point. */
      if (req.method !== 'GET') scheduleSave();
    }
    else serveStatic(req, res, u.pathname);
  } catch (e) {
    send(res, 500, { error: 'Server error' });
  }
});
/* Boot: the stored snapshot loads before the server takes its
   first request, and the seed runs only when there is no usable
   snapshot, so a cafe with saved state never sees seed data
   again. A store that cannot be reached at boot only logs: the
   demo starts from seed in memory and saves keep retrying in
   the background. The 10 second interval is the save backstop
   behind the request cycle's dirty marks. */
async function boot() {
  let snap = null;
  if (stateStore) {
    try { snap = await stateStore.load(); }
    catch (e) { console.error('Demo state load failed, starting from seed: ' + e.message); }
  }
  if (snapshotUsable(snap)) applySnapshot(snap); else seedHistory();
  setInterval(() => { if (stateDirty) flushSave(); }, 10000);
  server.listen(PORT, () => console.log('Aangan Cafe demo running on port ' + PORT));
}
if (require.main === module) boot();
/* Exported so the Razorpay signature check can be unit tested
   directly, without a live checkout. */
module.exports = { verifyRazorpaySignature };
