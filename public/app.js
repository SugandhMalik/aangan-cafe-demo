'use strict';
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const money = n => '₹' + Number(n || 0).toLocaleString('en-IN');
const money2 = n => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/* GST breakup (Sam, 2026-11-27): the same rule as the server and
   the staff screens, CGST 2.5 percent and SGST 2.5 percent of the
   subtotal, each rounded to 2 decimals, the grand total rounded
   to the nearest rupee, and a tip added after GST, never taxed.
   The pay sheet shows the breakup and its You pay figure is
   exactly what gets charged. */
const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
function billAmounts(list) {
  const subtotal = list.reduce((s, o) => s + o.total + (o.packaging || 0), 0);
  const tip = list.reduce((s, o) => s + (o.tip || 0), 0);
  const cgst = r2(subtotal * 0.025), sgst = r2(subtotal * 0.025);
  const grand = Math.round(subtotal + cgst + sgst);
  return { subtotal, cgst, sgst, tip, grand, total: grand + tip };
}
function gstBreakupRows(b) {
  return [['Subtotal', money(b.subtotal)], ['CGST 2.5%', money2(b.cgst)], ['SGST 2.5%', money2(b.sgst)]];
}
const AREAS = [{ name: 'Ground Floor', tables: ['D1', 'D2', 'D3', 'D4', 'G1', 'G2', 'G3', 'G4'] }];
const REQ_TYPES = ['Water', 'Call waiter', 'Bill please', 'Clean table', 'Cutlery', 'Tissues'];

let settings = {};
let menuCats = [];
let table = new URLSearchParams(location.search).get('table') || '';
let guest = null; // {name, phone}
try { guest = JSON.parse(localStorage.getItem('demoGuest_' + table) || 'null'); } catch (e) { guest = null; }
let cart = {}; // dishId -> qty
let dishById = {};
let state = null;
let vegOnly = false, searchText = '', activeCat = 'All';
let payScope = 'mine', tipSel = 0;
let welcomeBackFlag = false;
let chatSeen = 0, pollTimer = null;
let sessionStatus = null; // pending, joining, active, declined, join-denied, removed or taken, from the server
let curView = null;
let payConfig = { configured: false, keyId: null }; // Razorpay availability, from /api/pay/config

async function api(path, opts) {
  const r = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts || {}));
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2400);
}
function show(view) {
  curView = view;
  for (const id of ['viewPick', 'viewHub', 'viewLogin', 'viewWait', 'viewDeclined', 'viewMain', 'viewPayLink']) $('#' + id).classList.add('hidden');
  $('#' + view).classList.remove('hidden');
  $('#cartBar').classList.toggle('hidden', view !== 'viewMain');
  window.scrollTo(0, 0);
}
function showWait() {
  $('#waitText').textContent = 'You are checked in at Table ' + table + '. The cafe team is confirming your seat. You can order as soon as they accept.';
  show('viewWait');
}
/* Table sharing: a second guest at an occupied table waits for the
   cafe team to allow the join before they can order. */
function showJoinWait() {
  $('#waitText').textContent = 'You asked to join Table ' + table + '. The cafe team is checking your request. You can order as soon as they allow you in.';
  show('viewWait');
}
/* A table rename reaches this phone on its own (Sam, 2026-11-28):
   the server answers the session and state calls with the table's
   current code, and this page adopts it the moment it differs from
   the code it loaded with. The stored login moves to the new key,
   the badge, the login heading and the URL follow, and every later
   call uses the new code, all without a refresh, a re-login or any
   action from the guest. The session, orders and dues never move;
   they were never keyed to the code this page holds. */
function adoptTable(newCode) {
  if (!newCode || newCode === table) return;
  const old = table;
  table = newCode;
  try {
    const g = localStorage.getItem('demoGuest_' + old);
    if (g) localStorage.setItem('demoGuest_' + newCode, g);
    localStorage.removeItem('demoGuest_' + old);
  } catch (e) { /* storage unavailable; the in memory guest still carries on */ }
  const badge = $('#tableCode'); if (badge) badge.textContent = table;
  const lt = $('#loginTable'); if (lt) lt.textContent = table;
  try {
    const u = new URL(location.href);
    u.searchParams.set('table', table);
    history.replaceState(null, '', u);
  } catch (e) { /* the address bar keeps the old code; the alias still resolves it */ }
  if (curView === 'viewWait') {
    $('#waitText').textContent = sessionStatus === 'joining'
      ? 'You asked to join Table ' + table + '. The cafe team is checking your request. You can order as soon as they allow you in.'
      : 'You are checked in at Table ' + table + '. The cafe team is confirming your seat. You can order as soon as they accept.';
  }
}
function openSheet(id) { $('#sheetBack').classList.add('open'); $$('.sheet').forEach(s => s.classList.remove('open')); $('#' + id).classList.add('open'); }
function closeSheets() { $('#sheetBack').classList.remove('open'); $$('.sheet').forEach(s => s.classList.remove('open')); }

/* ---------------- boot ---------------- */
async function boot() {
  settings = await api('/api/settings');
  document.title = settings.cafeName;
  $('#cafeName').textContent = settings.cafeName;
  $('#cafeTag').textContent = settings.tagline;
  $('#hubCafe').textContent = settings.cafeName;
  $('#loginCafe').textContent = settings.cafeName;
  $('#hubReview').href = settings.googleReviewUrl;
  $('#hubInsta').href = settings.instagramUrl;
  $('#wifiName').textContent = settings.wifiName;
  $('#wifiPass').textContent = settings.wifiPass;
  payConfig = await api('/api/pay/config').catch(() => ({ configured: false, keyId: null }));
  const menuData = await api('/api/menu');
  menuCats = menuData.categories;
  dishById = {};
  for (const c of menuCats) for (const d of c.items) dishById[d.id] = d;

  /* The picker is built from the server's live table list, so a
     table staff added on the floor editor appears here too; the
     seeded list is only the fallback if the server sent none. */
  const areas = $('#tableAreas');
  let pickerAreas = AREAS;
  if (settings.tables && settings.tables.length) {
    const groups = {};
    for (const t of settings.tables) (groups[t.area] = groups[t.area] || []).push(t.code);
    pickerAreas = Object.entries(groups).map(([name, tables]) => ({ name, tables }));
  }
  areas.innerHTML = pickerAreas.map(a =>
    '<div class="areaName">' + a.name + '</div><div class="tableGrid">' +
    a.tables.map(t => '<a href="?table=' + t + '">' + t + '</a>').join('') + '</div>').join('');

  /* A printed bill pay link lands here: the QR on the paper bill
     carries an opaque token, and this view pays that exact bill
     without any login. Possession of the bill is the credential,
     the same way the live system's pay QR works. */
  const payTokenParam = new URLSearchParams(location.search).get('pay') || '';
  if (payTokenParam) {
    if (table) { $('#tableBadge').classList.remove('hidden'); $('#tableCode').textContent = table; }
    show('viewPayLink');
    loadPayLink(payTokenParam);
    return;
  }

  if (!table) { show('viewPick'); return; }
  $('#tableBadge').classList.remove('hidden');
  $('#tableCode').textContent = table;
  $('#loginTable').textContent = table;
  buildStrip(); buildRail(); buildGame(); buildReviewStars();
  if (guest) {
    try {
      const r = await api('/api/session', { method: 'POST', body: JSON.stringify({ table, name: guest.name, phone: guest.phone }) });
      adoptTable(r.table);
      welcomeBackFlag = !!r.welcomeBack;
      guest.name = r.name;
      sessionStatus = r.status || 'active';
      if (sessionStatus === 'pending') { showWait(); refreshState(); return; }
      if (sessionStatus === 'joining') { showJoinWait(); refreshState(); return; }
    } catch (e) { guest = null; sessionStatus = null; localStorage.removeItem('demoGuest_' + table); }
  }
  show('viewHub');
  if (guest) refreshState();
}

/* ---------------- hub ---------------- */
function goHub() { show('viewHub'); }
$('#hubHome').addEventListener('click', () => { if (table) goHub(); });
$('#hubHomeText').addEventListener('click', () => { if (table) goHub(); });
$('#btnHome').addEventListener('click', goHub);
/* No guest logout or leave table control (Sam, 2026-11-27): the
   guest stays signed in at their table until the cafe team frees
   the table on the staff side, which is what ends the session. */
$('#hubOrder').addEventListener('click', () => {
  if (!guest) { show('viewLogin'); return; }
  if (sessionStatus === 'pending') { showWait(); return; }
  if (sessionStatus === 'joining') { showJoinWait(); return; }
  if (sessionStatus === 'declined' || sessionStatus === 'join-denied') { show('viewDeclined'); return; }
  show('viewMain'); refreshState();
});
$('#hubWifi').addEventListener('click', () => openSheet('sheetWifi'));

/* ---------------- profile and birthdate ----------------
   The birthdate is asked here, in the guest's own profile, never
   at login. It is saved on their customer record by phone number,
   so it is still there on the next visit. */
async function openProfile() {
  if (!guest) { show('viewLogin'); return; }
  $('#profName').textContent = guest.name;
  $('#profPhone').textContent = guest.phone;
  try {
    const p = await api('/api/guest/profile?phone=' + encodeURIComponent(guest.phone));
    $('#profBirth').value = p.birthdate || '';
  } catch (e) { $('#profBirth').value = ''; }
  openSheet('sheetProfile');
}
$('#hubProfile').addEventListener('click', openProfile);
$('#btnProfile').addEventListener('click', openProfile);
$('#btnProfSave').addEventListener('click', async () => {
  try {
    await api('/api/guest/profile', { method: 'POST', body: JSON.stringify({ phone: guest.phone, birthdate: $('#profBirth').value }) });
    toast('Saved. We will treat you on your birthday.');
    closeSheets();
  } catch (e) { toast(e.message); }
});
$('#btnCopyWifi').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(settings.wifiPass); toast('WiFi password copied'); }
  catch (e) { toast('Password is ' + settings.wifiPass); }
});

/* ---------------- login ---------------- */
$('#btnLogin').addEventListener('click', async () => {
  const name = $('#inName').value.trim();
  const phone = $('#inPhone').value.replace(/\D/g, '').slice(-10);
  $('#loginErr').textContent = '';
  try {
    const r = await api('/api/session', { method: 'POST', body: JSON.stringify({ table, name, phone }) });
    guest = { name: r.name, phone };
    welcomeBackFlag = !!r.welcomeBack;
    sessionStatus = r.status || 'active';
    adoptTable(r.table);
    localStorage.setItem('demoGuest_' + table, JSON.stringify(guest));
    if (sessionStatus === 'pending') {
      showWait();
      toast('Checked in. Waiting for the cafe team to accept.');
    } else if (sessionStatus === 'joining') {
      showJoinWait();
      toast('Request sent. Waiting for the cafe team to allow you in.');
    } else {
      show('viewMain');
      toast(r.welcomeBack ? 'Welcome back, ' + r.name.split(' ')[0] : 'You are in. Pick your dishes.');
    }
    refreshState();
  } catch (e) { $('#loginErr').textContent = e.message; }
});
$('#btnRetrySeat').addEventListener('click', async () => {
  if (!guest) { show('viewLogin'); return; }
  try {
    const r = await api('/api/session', { method: 'POST', body: JSON.stringify({ table, name: guest.name, phone: guest.phone }) });
    adoptTable(r.table);
    sessionStatus = r.status || 'active';
    if (sessionStatus === 'pending') { showWait(); toast('Checked in again. Waiting for the cafe team to accept.'); }
    else if (sessionStatus === 'joining') { showJoinWait(); toast('Request sent again. Waiting for the cafe team to allow you in.'); }
    else { show('viewMain'); toast('You are in. Pick your dishes.'); }
    refreshState();
  } catch (e) { toast(e.message); }
});

/* ---------------- service requests ---------------- */
function buildStrip() {
  $('#reqStrip').innerHTML = REQ_TYPES.map(t => '<button class="pill" data-req="' + t + '">' + t + '</button>').join('');
  $$('#reqStrip .pill').forEach(b => b.addEventListener('click', () => sendRequest(b.dataset.req, b)));
}
async function sendRequest(type, btn) {
  try {
    const r = await api('/api/requests', { method: 'POST', body: JSON.stringify({ table, type, phone: guest.phone, name: guest.name }) });
    markRequested(type);
    toast(r.cooldown ? 'Already requested. The team is on it.' : type + ' requested. The team is on it.');
  } catch (e) { toast(e.message); }
}
function markRequested(type) {
  const b = $$('#reqStrip .pill').find(x => x.dataset.req === type);
  if (b) { b.classList.add('sent'); b.textContent = type + ' ✓'; b.disabled = true; }
}
function syncStripCooldowns() {
  if (!state) return;
  for (const type of REQ_TYPES) {
    const at = state.openRequests[type];
    const b = $$('#reqStrip .pill').find(x => x.dataset.req === type);
    if (!b) continue;
    if (at && Date.now() - at < 120000) { b.classList.add('sent'); b.textContent = type + ' ✓'; b.disabled = true; }
    else { b.classList.remove('sent'); b.textContent = type; b.disabled = false; }
  }
}

/* ---------------- menu ---------------- */
function buildRail() {
  const cats = ['All'].concat(menuCats.map(c => c.name));
  $('#catRail').innerHTML = cats.map(c => '<button data-cat="' + c + '"' + (c === activeCat ? ' class="on"' : '') + '>' + c + '</button>').join('');
  $$('#catRail button').forEach(b => b.addEventListener('click', () => {
    activeCat = b.dataset.cat;
    $$('#catRail button').forEach(x => x.classList.toggle('on', x === b));
    renderMenu();
  }));
}
$('#vegToggle').addEventListener('click', () => { vegOnly = !vegOnly; $('#vegToggle').classList.toggle('on', vegOnly); renderMenu(); });
$('#searchBox').addEventListener('input', e => { searchText = e.target.value.toLowerCase(); renderMenu(); });

function stepperHtml(d) {
  const q = cart[d.id] || 0;
  if (!d.available) return '<span class="offTag">Off right now</span>';
  if (!q) return '<button class="addBtn" data-add="' + d.id + '">ADD</button>';
  return '<div class="stepper"><button data-dec="' + d.id + '">−</button><span class="qty">' + q + '</span><button data-inc="' + d.id + '">+</button></div>';
}
function renderMenu() {
  const list = $('#menuList');
  let html = '';
  for (const c of menuCats) {
    if (activeCat !== 'All' && activeCat !== c.name) continue;
    const items = c.items.filter(d => (!vegOnly || d.veg) && (!searchText || d.name.toLowerCase().includes(searchText)));
    if (!items.length) continue;
    html += '<div class="areaName">' + c.name + '</div>';
    for (const d of items) {
      html += '<div class="dish" data-dish="' + d.id + '"><img src="' + d.img + '" alt="" loading="lazy">' +
        '<div class="info"><h4><span class="vegDot' + (d.veg ? '' : ' nonveg') + '"></span>' + d.name + '</h4>' +
        '<div class="desc">' + d.desc + '</div>' +
        (d.rating ? '<div class="ratingLine">★ ' + d.rating.avg + ' <span>Demo rating · ' + d.rating.count + ' ratings</span></div>' : '') +
        '<div class="price">' + money(d.price) + '</div></div>' +
        '<div>' + stepperHtml(d) + '</div></div>';
    }
  }
  list.innerHTML = html || '<div class="card muted">No dishes match. Try a different search.</div>';
  bindDishEvents(list);
}
function bindDishEvents(root) {
  root.querySelectorAll('[data-add]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); setQty(b.dataset.add, 1); }));
  root.querySelectorAll('[data-inc]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); setQty(b.dataset.inc, (cart[b.dataset.inc] || 0) + 1); }));
  root.querySelectorAll('[data-dec]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); setQty(b.dataset.dec, (cart[b.dataset.dec] || 0) - 1); }));
  root.querySelectorAll('.dish').forEach(card => card.addEventListener('click', () => openDish(card.dataset.dish)));
}
function setQty(id, q) {
  if (q <= 0) delete cart[id]; else cart[id] = q;
  renderMenu(); renderDishAction(); updateCartBar();
  if ($('#sheetCart').classList.contains('open')) paintCart();
}
function cartCount() { return Object.values(cart).reduce((a, b) => a + b, 0); }
function cartTotal() { return Object.entries(cart).reduce((s, [id, q]) => s + (dishById[id] ? dishById[id].price * q : 0), 0); }
function updateCartBar() {
  const n = cartCount();
  $('#cartLabel').textContent = n ? 'View cart · ' + n + ' item' + (n > 1 ? 's' : '') : 'View cart';
  $('#cartTotal').textContent = n ? money(cartTotal()) : '';
}

/* dish detail */
let openDishId = null;
function openDish(id) {
  const d = dishById[id]; if (!d) return;
  openDishId = id;
  $('#dishImg').src = d.img;
  $('#dishName').textContent = d.name;
  $('#dishDesc').textContent = d.desc;
  $('#dishRating').innerHTML = d.rating ? '★ ' + d.rating.avg + ' <span>Demo rating · ' + d.rating.count + ' ratings</span>' : '';
  $('#dishPrice').textContent = money(d.price);
  renderDishAction();
  openSheet('sheetDish');
}
function renderDishAction() {
  if (!openDishId) return;
  $('#dishAction').innerHTML = stepperHtml(dishById[openDishId]);
  bindDishEvents($('#dishAction'));
  renderPairs();
}

/* ---------------- combination and meal suggestions ----------------
   Pairings are built from the menu's own groups: starters, mains,
   breads and rice, drinks and desserts, plus a short list of name
   pairs that belong together on an Indian table. A suggestion is
   always a real menu dish that is on right now, never the dish
   itself and never something already in the cart. */
const DRINK_NAMES = ['Cold Coffee', 'Sweet Lassi', 'Masala Chai', 'Virgin Mojito'];
const DESSERT_NAMES = ['Gulab Jamun', 'Chocolate Cake'];
const PAIRS = {
  'Butter Chicken': ['Garlic Naan', 'Jeera Rice'],
  'Dal Makhani': ['Garlic Naan', 'Jeera Rice'],
  'Shahi Paneer': ['Garlic Naan', 'Lachha Paratha'],
  'Kadai Paneer': ['Lachha Paratha', 'Garlic Naan'],
  'Chole Bhature': ['Sweet Lassi'],
  'Paneer Tikka': ['Virgin Mojito', 'Masala Chai'],
  'Farmhouse Pizza': ['Cold Coffee', 'Virgin Mojito'],
  'Masala Dosa': ['Masala Chai', 'Cold Coffee'],
  'Veg Pulao': ['Dal Makhani']
};
function dishGroup(d) {
  if (!d) return 'main';
  if (DRINK_NAMES.includes(d.name)) return 'drink';
  if (DESSERT_NAMES.includes(d.name)) return 'dessert';
  if (d.category === 'Starters') return 'starter';
  if (d.category === 'Breads and Rice') return 'bread';
  if (d.category === 'Desserts and Drinks') return 'dessert';
  return 'main';
}
function dishByName(name) { return Object.values(dishById).find(d => d.name === name) || null; }
function firstOfGroup(grp) { return Object.values(dishById).find(d => dishGroup(d) === grp) || null; }
function suggestFor(dish, limit) {
  const out = [];
  const push = d => { if (d && d.available && d.id !== dish.id && !cart[d.id] && !out.includes(d)) out.push(d); };
  for (const n of (PAIRS[dish.name] || [])) push(dishByName(n));
  const g = dishGroup(dish);
  if (g === 'starter') { push(firstOfGroup('main')); push(firstOfGroup('drink')); }
  else if (g === 'main') { push(firstOfGroup('bread')); push(firstOfGroup('drink')); push(firstOfGroup('dessert')); }
  else if (g === 'bread') { push(firstOfGroup('main')); push(firstOfGroup('drink')); }
  else if (g === 'drink') { push(firstOfGroup('starter')); push(firstOfGroup('main')); }
  else if (g === 'dessert') { push(dishByName('Masala Chai')); push(firstOfGroup('drink')); }
  return out.slice(0, limit || 3);
}
function pairRowHtml(s) {
  return '<div class="pairRow"><img src="' + s.img + '" alt=""><div class="pairInfo"><div class="pairName">' + s.name + '</div><div class="muted tiny">' + money(s.price) + '</div></div>' +
    '<button class="addBtn" data-add="' + s.id + '">ADD</button></div>';
}
function renderPairs() {
  const box = $('#dishPairs');
  if (!box || !openDishId) return;
  const sugs = suggestFor(dishById[openDishId], 3);
  box.innerHTML = sugs.length ? '<div class="pairHead">Pairs well with</div>' + sugs.map(pairRowHtml).join('') : '';
  bindDishEvents(box);
}
/* What the cart is missing to feel like a full meal: a main with
   no bread or rice gets a bread, anything with no drink gets a
   drink, and a meal with no dessert gets a dessert. */
function mealSuggestions() {
  const inCart = Object.keys(cart).map(id => dishById[id]).filter(Boolean);
  if (!inCart.length) return [];
  const groups = new Set(inCart.map(dishGroup));
  const out = [];
  const push = d => { if (d && d.available && !cart[d.id] && !out.includes(d)) out.push(d); };
  if (groups.has('starter') && !groups.has('main')) push(firstOfGroup('main'));
  if (groups.has('main') && !groups.has('bread')) push(dishByName('Garlic Naan') || firstOfGroup('bread'));
  if (!groups.has('drink')) push(dishByName('Cold Coffee') || firstOfGroup('drink'));
  if (!groups.has('dessert')) push(dishByName('Gulab Jamun') || firstOfGroup('dessert'));
  if (groups.has('bread') && !groups.has('main') && !groups.has('starter')) push(firstOfGroup('main'));
  return out.slice(0, 3);
}

/* ---------------- cart and ordering ---------------- */
function paintCart() {
  const items = Object.entries(cart);
  $('#cartItems').innerHTML = items.length ? items.map(([id, q]) => {
    const d = dishById[id];
    return '<div class="row"><span>' + d.name + ' × ' + q + '</span><b>' + money(d.price * q) + '</b></div>';
  }).join('') : '<div class="muted">Your cart is empty. Add a dish from the menu.</div>';
  const sugs = mealSuggestions();
  $('#cartSuggest').innerHTML = sugs.length ? '<div class="pairHead">Complete your meal</div>' + sugs.map(pairRowHtml).join('') : '';
  bindDishEvents($('#cartSuggest'));
  $('#cartSheetTotal').textContent = money(cartTotal());
  $('#btnPlace').disabled = !items.length;
}
$('#btnCart').addEventListener('click', () => { paintCart(); openSheet('sheetCart'); });
$('#btnPlace').addEventListener('click', async () => {
  try {
    const items = Object.entries(cart).map(([id, qty]) => ({ id, qty }));
    await api('/api/orders', { method: 'POST', body: JSON.stringify({ table, phone: guest.phone, name: guest.name, items, note: $('#orderNote').value }) });
    cart = {}; $('#orderNote').value = '';
    updateCartBar(); renderMenu(); closeSheets();
    toast('Order placed. The kitchen has it.');
    refreshState(); openOrders();
  } catch (e) { toast(e.message); }
});

/* ---------------- orders and pay ---------------- */
const STEPS = ['Placed', 'Accepted', 'Ready', 'Served'];
const STEP_LABEL = { Placed: 'Received', Accepted: 'Preparing', Ready: 'Ready', Served: 'Served' };
/* Live status panel with the timing animation, ported from the
   Zoka guest app (2026-11-27): one animated scene per status, a
   segmented progress bar, and a countdown that ticks every second.
   The scenes are Zoka's, recoloured to the Demo identity (mint and
   green, no gold outside ratings). Scene order follows the Demo's
   own flow: the Demo's Accepted status is the cooking phase (its
   pill already reads Preparing), Ready gets the cloche, and Served
   gets the green disc with the drawn check.
   The countdown exists only while the food is cooking: the kitchen
   sets prepMinutes when it accepts, so the ready moment is
   acceptedAt + prepMinutes. In Placed there is deliberately no
   timer, and once the order turns Ready the timer box goes away,
   exactly as in Zoka when an order reaches its end state. */
const OS_SCENES = [
  // Placed: receipt with a pulsing ring
  '<svg class="os-scene" data-s="0" width="56" height="56" viewBox="0 0 56 56" aria-hidden="true">' +
  '<rect x="17" y="8" width="22" height="40" rx="3" fill="#FAF7F0"/>' +
  '<rect x="21" y="14" width="14" height="3" rx="1.5" fill="#35873F"/>' +
  '<rect x="21" y="21" width="14" height="3" rx="1.5" fill="#C9D4CC"/>' +
  '<rect x="21" y="28" width="10" height="3" rx="1.5" fill="#C9D4CC"/>' +
  '<circle cx="28" cy="40" r="3.4" fill="none" stroke="#79C77E" stroke-width="2">' +
  '<animate attributeName="r" values="3.4;4.6;3.4" dur="1.2s" repeatCount="indefinite"/>' +
  '<animate attributeName="opacity" values="1;.4;1" dur="1.2s" repeatCount="indefinite"/>' +
  '</circle></svg>',
  // Accepted (cooking): pan with rising steam and a live flame
  '<svg class="os-scene" data-s="1" width="56" height="56" viewBox="0 0 56 56" aria-hidden="true">' +
  '<g stroke="#A7E8C5" stroke-width="2.4" fill="none" stroke-linecap="round">' +
  '<path d="M20 16 q3 -4 0 -8"><animate attributeName="d" values="M20 16 q3 -4 0 -8;M20 16 q-3 -4 0 -8;M20 16 q3 -4 0 -8" dur="1.1s" repeatCount="indefinite"/><animate attributeName="opacity" values="0;1;0" dur="1.1s" repeatCount="indefinite"/></path>' +
  '<path d="M28 15 q3 -4 0 -8"><animate attributeName="d" values="M28 15 q-3 -4 0 -8;M28 15 q3 -4 0 -8;M28 15 q-3 -4 0 -8" dur="1.3s" repeatCount="indefinite"/><animate attributeName="opacity" values="0;1;0" dur="1.3s" begin="0.3s" repeatCount="indefinite"/></path>' +
  '<path d="M36 16 q3 -4 0 -8"><animate attributeName="d" values="M36 16 q3 -4 0 -8;M36 16 q-3 -4 0 -8;M36 16 q3 -4 0 -8" dur="1s" repeatCount="indefinite"/><animate attributeName="opacity" values="0;1;0" dur="1s" begin="0.6s" repeatCount="indefinite"/></path>' +
  '</g>' +
  '<path d="M10 24 h32 l-4 12 a6 6 0 0 1 -6 4 h-8 a6 6 0 0 1 -6 -4 z" fill="#2C3D31" stroke="#A7E8C5" stroke-width="1.6"/>' +
  '<rect x="41" y="26" width="10" height="4" rx="2" fill="#A7E8C5"/>' +
  '<path fill="#E8862E"><animate attributeName="d" values="M20 50 q2 -6 4 0 q2 -8 4 0 q2 -6 4 0 q1 3 -1 4 h-10 q-2 -1 -1 -4;M20 50 q2 -8 4 0 q2 -5 4 0 q2 -8 4 0 q1 3 -1 4 h-10 q-2 -1 -1 -4;M20 50 q2 -6 4 0 q2 -8 4 0 q2 -6 4 0 q1 3 -1 4 h-10 q-2 -1 -1 -4" dur="0.7s" repeatCount="indefinite"/></path>' +
  '</svg>',
  // Ready: cloche lifting, check drawn under it
  '<svg class="os-scene" data-s="2" width="56" height="56" viewBox="0 0 56 56" aria-hidden="true">' +
  '<g><animateTransform attributeName="transform" type="translate" values="0 0;0 -5;0 -5;0 0" keyTimes="0;0.35;0.8;1" dur="2.8s" repeatCount="indefinite"/>' +
  '<path d="M12 34 a16 13 0 0 1 32 0 z" fill="#A7E8C5"/>' +
  '<rect x="25.6" y="17" width="4.8" height="4" rx="2" fill="#A7E8C5"/></g>' +
  '<rect x="9" y="36" width="38" height="3.4" rx="1.7" fill="#79C77E"/>' +
  '<path class="os-check" d="M21 47 L26 52 L36 42" fill="none" stroke="#7BD9A8" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>',
  // Served: green disc, expanding ring, check draws itself
  '<svg class="os-scene" data-s="3" width="56" height="56" viewBox="0 0 56 56" aria-hidden="true">' +
  '<circle cx="28" cy="28" r="21" fill="#35873F"/>' +
  '<circle class="os-ring" cx="28" cy="28" r="21" fill="none" stroke="#A7E8C5" stroke-width="2"/>' +
  '<path class="os-check" d="M18 29 L25 36 L39 21" fill="none" stroke="#fff" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>'
];
const OS_TEXT = [
  { title: 'Order placed', sub: 'We have sent it to the kitchen' },
  { title: 'Cooking now', sub: 'Your food is on the flame' },
  { title: 'Your food is ready', sub: 'It will be served at your table' },
  { title: 'Served', sub: 'Enjoy your meal' }
];
function readyMsOf(o) { return o.acceptedAt + o.prepMinutes * 60000; }
function statusPanelHtml(o) {
  const idx = STEPS.indexOf(o.status);
  if (idx < 0) return '';
  const scenes = OS_SCENES.map((s, k) => k === idx ? s.replace('class="os-scene"', 'class="os-scene on"') : s).join('');
  const segs = STEPS.map((s, k) => '<div class="os-seg' + (k <= idx ? ' done' : '') + '"></div>').join('');
  const timed = o.status === 'Accepted' && o.acceptedAt && o.prepMinutes;
  const timerBox = timed ? '<div class="mo-timerbox"><span>READY IN</span><b class="os-timer" data-ready-ms="' + readyMsOf(o) + '">..</b></div>' : '';
  const readyLine = timed ? '<div class="mo-readyline countdown-about" data-ready-ms="' + readyMsOf(o) + '">Ready in about .. min</div>' : '';
  return '<div class="mo-status"><div class="os-scenes">' + scenes + '</div>' +
    '<div class="mo-status-main"><div class="mo-status-title">' + OS_TEXT[idx].title + '</div><div class="mo-status-sub">' + OS_TEXT[idx].sub + '</div>' +
    '<div class="os-segs">' + segs + '</div>' + readyLine + '</div>' + timerBox + '</div>';
}
/* Tick every countdown in place once a second, the way Zoka does,
   so the number runs without rebuilding the order cards. At zero
   the timer holds at 00:00 and the line flips to Ready soon. */
function tickTimers() {
  const now = Date.now();
  $$('.os-timer[data-ready-ms]').forEach(el => {
    const s = Math.round((+el.dataset.readyMs - now) / 1000);
    el.textContent = s <= 0 ? '00:00' : Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  });
  $$('.countdown-about[data-ready-ms]').forEach(el => {
    const s = Math.round((+el.dataset.readyMs - now) / 1000);
    el.textContent = s <= 0 ? 'Ready soon' : 'Ready in about ' + Math.max(1, Math.ceil(s / 60)) + ' min';
  });
}
setInterval(tickTimers, 1000);
function orderCard(o, mine) {
  const items = o.items.map(it => '<div class="lineItem"><span>' + it.name + ' × ' + it.qty + '</span><span>' + money(it.price * it.qty) + '</span></div>').join('');
  return '<div class="orderCard"><div class="row" style="padding:0; border:none"><b>Order #' + o.id.slice(1) + '</b>' +
    '<span class="statusPill' + (o.paid ? ' paid' : '') + '">' + (o.status === 'Cancelled' ? 'Cancelled' : STEP_LABEL[o.status] || o.status) + (o.paid ? ' · Paid' : '') + '</span></div>' +
    items +
    (o.note ? '<div class="tiny muted">Note: ' + o.note + '</div>' : '') +
    (o.status !== 'Cancelled' ? statusPanelHtml(o) : '') +
    '<div class="lineItem" style="font-weight:700"><span>Total</span><span>' + money(billAmounts([o]).total) + '</span></div></div>';
}
let ordersSig = '';
function renderOrders() {
  if (!state) return;
  /* Rebuild only when something real changed, so the status scene
     animations survive the 4 second refresh, the same guard Zoka
     uses. The countdown itself is kept live by tickTimers. */
  const sig = state.myOrders.map(o => [o.id, o.status, o.paid ? 1 : 0, o.acceptedAt || 0, o.prepMinutes || 0].join(':')).join('|')
    + '#' + state.myDue + '/' + state.tableDue
    + '#' + ((state.cashRequests || []).map(r => r.id + ':' + r.scope + ':' + (r.own ? 1 : 0)).join(','));
  if (sig === ordersSig && $('#ordersList').innerHTML) { tickTimers(); return; }
  ordersSig = sig;
  const mine = state.myOrders.slice().sort((a, b) => b.createdAt - a.createdAt);
  $('#ordersList').innerHTML = mine.length ? mine.map(o => orderCard(o, true)).join('') : '<div class="muted">No orders yet. Your orders will show here with live status.</div>';
  const active = state.myOrders.filter(o => ['Placed', 'Accepted', 'Ready'].includes(o.status)).length;
  $('#orderBdg').classList.toggle('hidden', !active);
  $('#orderBdg').textContent = active;
  const pa = $('#payArea');
  /* Once this guest's own bill is fully paid they can have the
     bill on their own WhatsApp: one tap shares the bill as an
     image (see openGuestWhatsAppBill below), with the text bill
     as the fallback where file sharing is unavailable. */
  const myPaid = state.myOrders.filter(o => o.paid && o.status !== 'Cancelled');
  const waHtml = (state.myDue === 0 && myPaid.length) ? '<button class="btn ghost" id="waBill" style="margin-top:8px">Get bill on WhatsApp</button>' : '';
  if (state.tableDue > 0) {
    /* An open cash request shows here too, so My Orders never
       offers a payment the cashier is already walking over for:
       the scopes it covers pause, and the guest who asked can
       cancel from here as well as from the pay sheet. */
    const cs = cashState();
    let html = '';
    if (cs.mine) html += '<div class="card" style="margin-bottom:10px"><b>Cash payment requested.</b><div class="small muted">The counter is sending someone to your table to collect the cash.</div><button class="btn ghost" id="cashCancelOrders" style="margin-top:8px">Cancel cash request</button></div>';
    else if (cs.tableReq) html += '<div class="card" style="margin-bottom:10px"><b>Cash payment requested for the whole table.</b><div class="small muted">The team will bring the printed bill to your table.</div></div>';
    if (state.myDue > 0 && !scopePaused('mine')) html += '<button class="btn" id="payMine">Pay my bill · ' + money(state.myDue) + '</button>';
    if (!scopePaused('table')) html += '<button class="btn ghost" id="payTable" style="margin-top:8px">Pay whole table · ' + money(state.tableDue) + '</button>';
    pa.innerHTML = html + waHtml;
    const pm = $('#payMine'); if (pm) pm.addEventListener('click', () => openPay('mine'));
    const pt = $('#payTable'); if (pt) pt.addEventListener('click', () => openPay('table'));
    const cc = $('#cashCancelOrders'); if (cc && cs.mine) cc.addEventListener('click', () => cancelCash(cs.mine.id));
  } else pa.innerHTML = (state.myOrders.length ? '<div class="small" style="color:var(--green2); font-weight:700">All settled. Thank you.</div>' : '') + waHtml;
  const wb = $('#waBill'); if (wb) wb.addEventListener('click', openGuestWhatsAppBill);
  tickTimers();
}
/* WhatsApp bill text for the guest's own paid orders, matching
   what the printed bill shows. This is now the fallback where
   sharing the bill image is not available: WhatsApp opens with
   the text ready and the guest presses send. A WhatsApp
   Business provider API could send this automatically later. */
function waPhoneIntl(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return '91' + d;
  return d;
}
function guestBillText() {
  const list = state.myOrders.filter(o => o.paid && o.status !== 'Cancelled');
  const lines = [];
  for (const o of list) {
    for (const it of o.items) { lines.push(it.name + ' x ' + it.qty + '  ' + money(it.price * it.qty)); }
  }
  const b = billAmounts(list);
  const when = new Date(list.length ? Math.max.apply(null, list.map(o => o.createdAt)) : Date.now());
  return settings.cafeName + '\nTable ' + table + '\n' +
    when.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' + when.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) + '\n' +
    lines.join('\n') +
    '\nSubtotal  ' + money(b.subtotal) +
    '\nCGST 2.5%  ' + money2(b.cgst) +
    '\nSGST 2.5%  ' + money2(b.sgst) +
    (b.tip ? '\nTip  ' + money(b.tip) : '') +
    '\nTotal  ' + money(b.total) + '\nPaid. Thank you for visiting.';
}
/* The guest's own bill as structured data for the bill image,
   from the same paid orders as the text bill above. */
function guestBillData() {
  const list = state.myOrders.filter(o => o.paid && o.status !== 'Cancelled');
  const lines = [];
  for (const o of list) {
    for (const it of o.items) { lines.push([it.name + ' x ' + it.qty, it.price * it.qty]); }
  }
  const b = billAmounts(list);
  const when = new Date(list.length ? Math.max.apply(null, list.map(o => o.createdAt)) : Date.now());
  return {
    cafeName: settings.cafeName, tagline: settings.tagline || '',
    tableLabel: 'Table ' + table, guestName: guest.name || '',
    dateText: when.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' + when.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }),
    lines, breakup: gstBreakupRows(b), tip: b.tip, total: b.total,
    fileBase: 'bill-' + table,
    title: settings.cafeName + ' bill, Table ' + table,
    shareText: 'My bill from ' + settings.cafeName + ', Table ' + table
  };
}
/* ---------- bill image (Sam, 2026-11-27) ----------
   The bill as a picture, drawn on a canvas from the same lines
   as the text bill, so the image always matches the bill. A
   wa.me link cannot attach a file, so the image travels through
   the share sheet instead: the guest picks WhatsApp there and
   the bill image attaches. Where file sharing is not available
   the text bill below still opens, exactly as before. */
function billImageCanvas(data) {
  const W = 720, PAD = 44, SCALE = 2;
  const scratch = document.createElement('canvas').getContext('2d');
  const F = {
    cafe: '700 42px system-ui, sans-serif',
    sub: '400 25px system-ui, sans-serif',
    head: '600 27px system-ui, sans-serif',
    item: '400 29px system-ui, sans-serif',
    total: '700 34px system-ui, sans-serif',
    paid: '700 29px system-ui, sans-serif'
  };
  const labelW = W - PAD * 2 - 170;
  const wrap = (text, font, maxW) => {
    scratch.font = font;
    const out = []; let line = '';
    for (const w of String(text).split(' ')) {
      const t = line ? line + ' ' + w : w;
      if (scratch.measureText(t).width > maxW && line) { out.push(line); line = w; } else line = t;
    }
    if (line) out.push(line);
    return out.length ? out : [''];
  };
  const rows = data.lines.map(l => ({ parts: wrap(l[0], F.item, labelW), amount: l[1] }));
  const breakup = data.breakup || [];
  let H = 40 + 54 + (data.tagline ? 34 : 0) + 40 + 36 + 26;
  for (const r of rows) H += r.parts.length * 42;
  H += 26 + breakup.length * 42 + (data.tip ? 42 : 0) + 52 + 50 + 42;
  const cv = document.createElement('canvas');
  cv.width = W * SCALE; cv.height = H * SCALE;
  const c = cv.getContext('2d');
  c.scale(SCALE, SCALE);
  c.fillStyle = '#FFFFFF'; c.fillRect(0, 0, W, H);
  c.fillStyle = '#14201A'; c.textBaseline = 'top';
  let y = 40;
  c.font = F.cafe; c.textAlign = 'center';
  c.fillText(data.cafeName, W / 2, y); y += 54;
  if (data.tagline) { c.font = F.sub; c.fillStyle = '#5A6B60'; c.fillText(data.tagline, W / 2, y); y += 34; c.fillStyle = '#14201A'; }
  c.font = F.head;
  c.fillText(data.tableLabel + (data.guestName ? ' · ' + data.guestName : ''), W / 2, y); y += 40;
  c.font = F.sub; c.fillStyle = '#5A6B60';
  c.fillText(data.dateText, W / 2, y); y += 36; c.fillStyle = '#14201A';
  const sep = () => { c.strokeStyle = '#9DB4A6'; c.lineWidth = 2; c.setLineDash([8, 6]); c.beginPath(); c.moveTo(PAD, y + 12); c.lineTo(W - PAD, y + 12); c.stroke(); c.setLineDash([]); y += 26; };
  sep();
  c.font = F.item; c.textAlign = 'left';
  for (const r of rows) {
    r.parts.forEach((p, i) => c.fillText(p, PAD, y + i * 42));
    c.textAlign = 'right'; c.fillText(money(r.amount), W - PAD, y); c.textAlign = 'left';
    y += r.parts.length * 42;
  }
  sep();
  for (const br of breakup) { c.font = F.item; c.fillText(br[0], PAD, y); c.textAlign = 'right'; c.fillText(br[1], W - PAD, y); c.textAlign = 'left'; y += 42; }
  if (data.tip) { c.font = F.item; c.fillText('Tip', PAD, y); c.textAlign = 'right'; c.fillText(money(data.tip), W - PAD, y); c.textAlign = 'left'; y += 42; }
  c.font = F.total; c.fillText('Total', PAD, y); c.textAlign = 'right'; c.fillText(money(data.total), W - PAD, y); c.textAlign = 'left'; y += 52;
  c.font = F.paid; c.fillStyle = '#35873F'; c.textAlign = 'center';
  c.fillText('Paid. Thank you for visiting.', W / 2, y);
  return cv;
}
async function openGuestWhatsAppBill() {
  try {
    const data = guestBillData();
    const cv = billImageCanvas(data);
    const png = await new Promise(res => cv.toBlob(res, 'image/png'));
    const file = png ? new File([png], data.fileBase + '.png', { type: 'image/png' }) : null;
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: data.title, text: data.shareText }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
  } catch (e) { /* the text bill below still opens */ }
  window.open('https://wa.me/' + waPhoneIntl(guest.phone) + '?text=' + encodeURIComponent(guestBillText()), '_blank');
}
function openOrders() { renderOrders(); openSheet('sheetOrders'); }
$('#btnOrders').addEventListener('click', () => { refreshState().then(openOrders); });

/* ---------------- printed bill pay link ----------------
   The QR printed on a bill with money due opens this app with an
   opaque token. This view reads the bill behind the token and
   pays exactly those orders through the normal pay routes, so a
   bill settled at the counter in the meantime reads as already
   paid and can never be settled twice. */
let plToken = '', plData = null, plJustPaid = false;
async function loadPayLink(token) {
  plToken = token;
  $('#plMenuLink').href = '?table=' + encodeURIComponent(table);
  try {
    plData = await api('/api/paylink?token=' + encodeURIComponent(token));
    paintPayLink();
  } catch (e) {
    $('#plInfo').textContent = e.message;
    $('#plBody').innerHTML = '';
  }
}
function paintPayLink() {
  const d = plData; if (!d) return;
  const scopeLabel = d.scope === 'table' ? 'Whole table bill' : d.scope === 'combined' ? 'Combined bill' : 'Bill for ' + (d.name || 'you');
  $('#plInfo').innerHTML = '<b>Table ' + d.table + '</b> · ' + scopeLabel;
  if (!d.hasBill) { $('#plBody').innerHTML = '<div class="small muted" style="margin-top:10px">This bill could not be found. Please ask the cafe team for help.</div>'; return; }
  if (d.due <= 0) {
    $('#plBody').innerHTML = '<div style="text-align:center; margin-top:12px"><div style="font-size:17px; font-weight:800; color:var(--green2)">' +
      (plJustPaid ? 'Paid. Thank you.' : 'This bill is already paid.') + '</div>' +
      '<div class="small muted" style="margin-top:4px">' + (plJustPaid ? 'Your payment is complete.' : 'Thank you for visiting.') + '</div></div>';
    return;
  }
  const plBreak = (d.subtotal != null)
    ? '<div class="lineItem"><span>Subtotal</span><span>' + money(d.subtotal) + '</span></div>' +
      '<div class="lineItem"><span>CGST 2.5%</span><span>' + money2(d.cgst) + '</span></div>' +
      '<div class="lineItem"><span>SGST 2.5%</span><span>' + money2(d.sgst) + '</span></div>'
    : '';
  if (d.cashOpen) {
    /* A cash request is already open for this bill: the online
       option pauses, exactly as on the pay sheet, until the
       cashier visit happens or the request is cancelled. */
    $('#plBody').innerHTML = plBreak + '<div class="lineItem" style="font-weight:800; font-size:16px"><span>Amount due</span><span>' + money(d.due) + '</span></div>' +
      '<div class="card" style="margin-top:10px; text-align:center">' +
      '<div style="font-weight:700">Cash payment requested. The counter is sending someone to your table to collect the cash.</div>' +
      '<button class="btn ghost" id="plCashCancel" style="margin-top:10px">Cancel cash request</button></div>';
    $('#plMsg').textContent = '';
    $('#plCashCancel').addEventListener('click', payLinkCashCancel);
    return;
  }
  /* Exactly two ways to pay here too: by cash, or online
     through Razorpay. */
  $('#plBody').innerHTML = plBreak + '<div class="lineItem" style="font-weight:800; font-size:16px"><span>Amount due</span><span>' + money(d.due) + '</span></div>' +
    '<div style="height:8px"></div><button class="btn" id="plCash">Pay Cash</button>' +
    '<div class="tiny muted" style="margin-top:6px">The counter will send someone to your table with your printed bill to collect the cash.</div>' +
    (payConfig.configured ? '<button class="btn ghost" id="plRzp" style="margin-top:8px">Pay online</button>' : '<div class="tiny muted" style="margin-top:8px">Online payment is not configured yet.</div>');
  $('#plMsg').textContent = '';
  $('#plCash').addEventListener('click', payLinkCash);
  const rz = $('#plRzp'); if (rz) rz.addEventListener('click', payLinkRazorpay);
}
function payLinkError(msg) {
  const el = $('#plMsg');
  el.textContent = msg; el.style.color = 'var(--red)';
}
async function payLinkCash() {
  try {
    await api('/api/paylink/cash', { method: 'POST', body: JSON.stringify({ token: plToken }) });
    plData = await api('/api/paylink?token=' + encodeURIComponent(plToken));
    paintPayLink();
  } catch (e) { payLinkError(e.message); }
}
async function payLinkCashCancel() {
  try {
    await api('/api/paylink/cash/cancel', { method: 'POST', body: JSON.stringify({ token: plToken }) });
    plData = await api('/api/paylink?token=' + encodeURIComponent(plToken));
    paintPayLink();
  } catch (e) { payLinkError(e.message); }
}
async function payLinkRazorpay() {
  let order;
  try {
    order = await api('/api/pay/razorpay/order', { method: 'POST', body: JSON.stringify({ payToken: plToken, tip: 0 }) });
  } catch (e) { payLinkError(e.message); return; }
  try { await loadRazorpayScript(); }
  catch (e) { payLinkError('Could not open the payment window. Check your connection and try again.'); return; }
  const rzp = new Razorpay({
    key: order.keyId, amount: order.amount, currency: 'INR', order_id: order.orderId,
    name: settings.cafeName, description: 'Table ' + plData.table + ' bill',
    /* The guest already gave their name and number to the app,
       so the checkout opens with them filled in and Razorpay
       does not stop to ask for a mobile number again. A bill
       that names no single guest leaves prefill empty. */
    prefill: plData.prefill ? { name: plData.prefill.name, contact: '+91' + plData.prefill.contact } : {},
    hidden: { contact: true },
    config: rzpDisplayConfig(),
    theme: { color: '#35873F' },
    handler: async resp => {
      try {
        await api('/api/pay/razorpay/verify', { method: 'POST', body: JSON.stringify({ payToken: plToken, razorpay_order_id: resp.razorpay_order_id, razorpay_payment_id: resp.razorpay_payment_id, razorpay_signature: resp.razorpay_signature }) });
        plJustPaid = true;
        plData = await api('/api/paylink?token=' + encodeURIComponent(plToken));
        paintPayLink();
      } catch (e) { payLinkError(e.message); }
    },
    modal: { ondismiss: () => payLinkError('Payment was not completed.') }
  });
  rzp.open();
}

/* ---------------- pay by cash ----------------
   Pressing Pay by cash raises a cash payment request for exactly
   the scope on the sheet. The pay area then waits: the team
   brings the printed bill to the table and marks the bill paid
   in cash on their screen, and this guest's screen follows on
   the next poll. While a request covers a scope, the online
   options for that scope pause; the guest can cancel their own
   request at any time and the pay options come back. */
function cashState() {
  const list = (state && state.cashRequests) || [];
  return { mine: list.find(r => r.own) || null, tableReq: list.find(r => r.scope === 'table') || null };
}
function scopePaused(scope) {
  const cs = cashState();
  if (scope === 'table') return !!cs.tableReq;
  return !!(cs.mine || cs.tableReq);
}
async function requestCash() {
  try {
    await api('/api/cash-requests', { method: 'POST', body: JSON.stringify({ table, phone: guest.phone, name: guest.name, scope: payScope, tip: currentTip() }) });
    toast('Cash payment requested.');
    await refreshState();
    if ($('#sheetPay').classList.contains('open')) paintPayCash();
    renderOrders();
  } catch (e) { showPayError(e.message); }
}
async function cancelCash(id) {
  try {
    await api('/api/cash-requests/' + id + '/cancel', { method: 'POST', body: JSON.stringify({ phone: guest.phone }) });
    toast('Cash request cancelled.');
    await refreshState();
    if ($('#sheetPay').classList.contains('open')) paintPayCash();
    renderOrders();
  } catch (e) { toast(e.message); }
}
function paintPayCash() {
  const area = $('#cashArea');
  if (!area || !state) return;
  const cs = cashState();
  const due = payScope === 'mine' ? state.myDue : state.tableDue;
  /* The bill behind this sheet was settled while the sheet was
     open, most often by the cashier marking the cash request
     paid: show the paid state, never a stale pay form. Once the
     paid state is on screen the poll leaves it alone, so the
     rating stars under it are not rebuilt every few seconds. */
  if (due <= 0 && paySheetHadDue) {
    if ($('#payDone').classList.contains('hidden')) markPaySheetPaid(paySheetDueAtOpen);
    /* The paid block can land a beat before the server state
       that feeds the rating list (a Razorpay success shows paid
       on the verify answer, the settled orders arrive with the
       next poll). If dishes are waiting to be rated and the
       rating area is still hidden, build it once; after that the
       poll leaves the stars alone, as before. */
    else if (state.unrated && state.unrated.length && $('#rateArea').classList.contains('hidden')) buildRateList();
    return;
  }
  if (scopePaused(payScope)) {
    setPayControlsVisible(false);
    area.innerHTML = '<div class="card" style="margin-top:10px; text-align:center">' +
      '<div style="font-weight:700">Cash payment requested. The counter is sending someone to your table to collect the cash.</div>' +
      (cs.mine
        ? '<button class="btn ghost" id="btnCashCancel" style="margin-top:10px">Cancel cash request</button>'
        : '<div class="small muted" style="margin-top:6px">A guest at your table asked to pay the whole table bill in cash.</div>') +
      '</div>';
    const cb = $('#btnCashCancel');
    if (cb) cb.addEventListener('click', () => cancelCash(cs.mine.id));
    return;
  }
  setPayControlsVisible(true);
  area.innerHTML = '<button class="btn" id="btnCash">Pay Cash</button>' +
    '<div class="tiny muted" style="margin-top:6px">The counter will send someone to your table with your printed bill to collect the cash.</div>';
  $('#btnCash').addEventListener('click', requestCash);
}

/* ---------------- pay sheet feedback ----------------
   A successful payment must be unmissable on the sheet itself
   (Sam, 2026-11-27): the sheet flips to a paid state with the
   rating prompt under it, and a failed payment writes its reason
   into the sheet, where it stays, instead of only flashing a
   toast the guest can miss. */
let paySheetHadDue = false, paySheetDueAtOpen = 0, paySheetOrderIds = [];
function setPayControlsVisible(v) {
  for (const id of ['tipLabel', 'tipRow', 'tipCustom']) { const el = $('#' + id); if (el) el.style.display = v ? '' : 'none'; }
  $('#rzpArea').style.display = v ? '' : 'none';
}
function showPayError(msg) {
  const el = $('#payMsg');
  if (el) { el.textContent = msg; el.style.color = 'var(--red)'; }
  toast(msg);
}
function markPaySheetPaid(paidTotal) {
  setPayControlsVisible(false);
  $('#cashArea').innerHTML = '';
  $('#payMsg').textContent = '';
  if (payScope === 'table') {
    $('#payLines').innerHTML = '<div class="lineItem"><span>Whole table bill</span><span>Paid</span></div>';
  } else if (state) {
    const settled = state.myOrders.filter(o => paySheetOrderIds.includes(o.id));
    $('#payLines').innerHTML = settled.length
      ? settled.map(o => '<div class="lineItem"><span>Order #' + o.id.slice(1) + '</span><span>Paid · ' + money(billAmounts([o]).total) + '</span></div>').join('')
      : '<div class="lineItem"><span>Your bill</span><span>Paid</span></div>';
  }
  $('#payGrandLabel').textContent = 'Paid';
  $('#payGrand').textContent = money(paidTotal || 0);
  $('#payDone').classList.remove('hidden');
  buildRateList();
}

function openPay(scope) {
  /* Once paid, the payment options disappear (Sam, 2026-11-27):
     the entry buttons in My Orders only render while their scope
     has money due, and this guard closes the last gap, a tap that
     lands in the moment between a payment settling and the list
     rebuilding. A sheet for a settled scope never opens. */
  const dueNow = state ? (scope === 'mine' ? state.myDue : state.tableDue) : 0;
  if (dueNow <= 0) { toast('This bill is already paid.'); return; }
  payScope = scope; tipSel = 0;
  $$('#tipRow button').forEach(b => b.classList.toggle('on', b.dataset.tip === '0'));
  $('#tipCustom').value = '';
  const due = scope === 'mine' ? state.myDue : state.tableDue;
  paySheetHadDue = due > 0;
  paySheetDueAtOpen = due;
  paySheetOrderIds = scope === 'mine' ? state.myOrders.filter(o => !o.paid && o.status !== 'Cancelled').map(o => o.id) : [];
  $('#payTitle').textContent = scope === 'mine' ? 'Pay my bill' : 'Pay whole table';
  /* Privacy: a guest only ever sees their own orders. Paying the whole
     table shows the combined table total as one line, never whose
     orders make it up. */
  let lines;
  if (scope === 'table') {
    /* The whole table scope still shows only one combined figure
       for the other guests' food (privacy), with the GST breakup
       of the combined bill under it: the breakup carries amounts
       only, never whose orders make them up. */
    const tb = state.tableBill || billAmounts([]);
    lines = '<div class="lineItem"><span>Whole table bill</span><span>' + money(due) + '</span></div>' +
      '<div class="lineItem"><span>Subtotal</span><span>' + money(tb.subtotal) + '</span></div>' +
      '<div class="lineItem"><span>CGST 2.5%</span><span>' + money2(tb.cgst) + '</span></div>' +
      '<div class="lineItem"><span>SGST 2.5%</span><span>' + money2(tb.sgst) + '</span></div>';
  } else {
    const orders = state.myOrders.filter(o => !o.paid && o.status !== 'Cancelled');
    const mb = billAmounts(orders);
    /* With a single order its amount is the subtotal, so the order
       line is skipped and the Subtotal row carries the figure on
       its own (Sam, 2026-11-27). Per order lines return when there
       are two or more orders to tell apart. */
    lines = (orders.length > 1 ? orders.map(o => '<div class="lineItem"><span>Order #' + o.id.slice(1) + '</span><span>' + money(o.total + (o.packaging || 0)) + '</span></div>').join('') : '') +
      '<div class="lineItem"><span>Subtotal</span><span>' + money(mb.subtotal) + '</span></div>' +
      '<div class="lineItem"><span>CGST 2.5%</span><span>' + money2(mb.cgst) + '</span></div>' +
      '<div class="lineItem"><span>SGST 2.5%</span><span>' + money2(mb.sgst) + '</span></div>';
  }
  $('#payLines').innerHTML = lines +
    '<div class="lineItem"><span>Tip</span><span id="payTipLine">' + money(0) + '</span></div>';
  $('#payGrandLabel').textContent = 'You pay';
  $('#payGrand').textContent = money(due);
  $('#rateArea').classList.add('hidden');
  /* Fresh sheet, fresh feedback: no paid block, no old error, and
     every control visible until the cash state says otherwise. */
  $('#payMsg').textContent = '';
  $('#payDone').classList.add('hidden');
  setPayControlsVisible(true);
  openSheet('sheetPay');
  /* Pay online is the one online option: it opens the Razorpay
     checkout, where UPI, cards and netbanking live. Without keys
     configured the option cannot be pressed and the sheet says
     so; Pay by cash above it always works. The old in app Pay
     now demo button is gone (Sam, 2026-11-27): guests pay by
     cash or online, nothing else. */
  const rzpArea = $('#rzpArea');
  if (payConfig.configured) {
    rzpArea.innerHTML = '<button class="btn ghost" id="btnRzpPay" style="margin-top:8px">Pay online</button>' +
      '<div class="tiny muted" style="margin-top:6px">UPI, cards and netbanking, through Razorpay.</div>';
    $('#btnRzpPay').addEventListener('click', payWithRazorpay);
  } else {
    rzpArea.innerHTML = '<div class="tiny muted" style="margin-top:8px">Online payment is not configured yet.</div>';
  }
  /* Pay by cash sits above Pay online, and the cash state
     decides whether this sheet shows the pay form, the cash
     waiting state, or the paid state. */
  paintPayCash();
}
/* How the Razorpay checkout opens (Sam, 2026-11-27): straight
   on the payment methods, UPI first, and never stopping to ask
   for a mobile number the guest already gave the app. Code side
   that is three documented checkout options working together:
   prefill carries the guest's name and number, hidden.contact
   keeps the contact field off the screen entirely, and the
   display configuration puts one UPI block first (the UPI apps
   through the intent flow, plus the UPI QR) with cards,
   netbanking and wallets in a second block, and Razorpay's own
   default blocks off. The collect flow is left out on purpose:
   Razorpay deprecated UPI collect in February 2026. */
function rzpDisplayConfig() {
  return {
    display: {
      blocks: {
        upi: { name: 'Pay using UPI', instruments: [{ method: 'upi', flows: ['intent', 'qr'], apps: ['google_pay', 'phonepe', 'paytm', 'bhim'] }] },
        other: { name: 'Other payment methods', instruments: [{ method: 'card' }, { method: 'netbanking' }, { method: 'wallet' }] }
      },
      sequence: ['block.upi', 'block.other'],
      preferences: { show_default_blocks: false }
    }
  };
}
let rzpScriptPromise = null;
function loadRazorpayScript() {
  if (window.Razorpay) return Promise.resolve();
  if (!rzpScriptPromise) {
    rzpScriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.onload = resolve;
      s.onerror = () => { rzpScriptPromise = null; reject(new Error('checkout load failed')); };
      document.head.appendChild(s);
    });
  }
  return rzpScriptPromise;
}
async function payWithRazorpay() {
  let order;
  try {
    order = await api('/api/pay/razorpay/order', { method: 'POST', body: JSON.stringify({ table, phone: guest.phone, scope: payScope, tip: currentTip() }) });
  } catch (e) { showPayError(e.message); return; }
  try { await loadRazorpayScript(); }
  catch (e) { showPayError('Could not open the payment window. Check your connection and try again.'); return; }
  const rzp = new Razorpay({
    key: order.keyId, amount: order.amount, currency: 'INR', order_id: order.orderId,
    name: settings.cafeName, description: 'Table ' + table + ' bill',
    prefill: { name: guest.name, contact: '+91' + guest.phone },
    hidden: { contact: true },
    config: rzpDisplayConfig(),
    theme: { color: '#35873F' },
    handler: async resp => {
      try {
        await api('/api/pay/razorpay/verify', { method: 'POST', body: JSON.stringify({ table, phone: guest.phone, razorpay_order_id: resp.razorpay_order_id, razorpay_payment_id: resp.razorpay_payment_id, razorpay_signature: resp.razorpay_signature }) });
        toast('Paid. Thank you.');
        await refreshState();
        renderOrders();
        markPaySheetPaid(Math.round((order.amount || 0) / 100));
      } catch (e) { showPayError(e.message); }
    },
    modal: { ondismiss: () => toast('Payment was not completed.') }
  });
  rzp.open();
}
$$('#tipRow button').forEach(b => b.addEventListener('click', () => {
  tipSel = +b.dataset.tip; $('#tipCustom').value = '';
  $$('#tipRow button').forEach(x => x.classList.toggle('on', x === b));
  syncPayTip();
}));
$('#tipCustom').addEventListener('input', syncPayTip);
function currentTip() { return $('#tipCustom').value ? Math.max(0, parseInt($('#tipCustom').value) || 0) : tipSel; }
function syncPayTip() {
  const due = payScope === 'mine' ? state.myDue : state.tableDue;
  const line = $('#payTipLine'); if (line) line.textContent = money(currentTip());
  $('#payGrand').textContent = money(due + currentTip());
}
function buildRateList() {
  if (!state || !state.unrated.length) { $('#rateArea').classList.add('hidden'); return; }
  $('#rateArea').classList.remove('hidden');
  $('#rateList').innerHTML = state.unrated.map(u =>
    '<div class="row"><span>' + u.name + '</span><span class="stars" data-rate="' + u.orderId + '|' + u.dishId + '">' +
    [1, 2, 3, 4, 5].map(n => '<button data-star="' + n + '">★</button>').join('') + '</span></div>').join('');
  $$('#rateList [data-rate]').forEach(row => {
    row.querySelectorAll('[data-star]').forEach(btn => btn.addEventListener('click', async () => {
      const parts = row.dataset.rate.split('|');
      try {
        await api('/api/ratings', { method: 'POST', body: JSON.stringify({ phone: guest.phone, orderId: parts[0], dishId: parts[1], stars: +btn.dataset.star }) });
        row.querySelectorAll('[data-star]').forEach((b, i) => b.classList.toggle('on', i < +btn.dataset.star));
        toast('Thanks for rating');
        const m = await api('/api/menu'); menuCats = m.categories; dishById = {}; for (const c of menuCats) for (const d of c.items) dishById[d.id] = d;
        renderMenu(); refreshState();
      } catch (e) { toast(e.message); }
    }));
  });
}

/* ---------------- review ---------------- */
let reviewStarsVal = 5;
function buildReviewStars() {
  $('#reviewStars').innerHTML = [1, 2, 3, 4, 5].map(n => '<button data-star="' + n + '" class="' + (n <= 5 ? 'on' : '') + '">★</button>').join('');
  $$('#reviewStars button').forEach(b => b.addEventListener('click', () => {
    reviewStarsVal = +b.dataset.star;
    $$('#reviewStars button').forEach((x, i) => x.classList.toggle('on', i < reviewStarsVal));
  }));
}
$('#btnReview').addEventListener('click', async () => {
  try {
    await api('/api/reviews', { method: 'POST', body: JSON.stringify({ table, phone: guest.phone, name: guest.name, stars: reviewStarsVal, text: $('#reviewText').value }) });
    $('#reviewCard').classList.add('hidden');
    toast('Review sent. Thank you.');
  } catch (e) { toast(e.message); }
});

/* ---------------- chat ---------------- */
let lastMsgCount = 0;
async function loadChat() {
  const r = await api('/api/messages?table=' + encodeURIComponent(table) + '&phone=' + encodeURIComponent(guest.phone));
  const box = $('#chatBox');
  box.innerHTML = r.messages.length ? r.messages.map(m =>
    '<div class="msg ' + (m.from === 'guest' && m.phone === guest.phone ? 'me' : 'them') + '"><span class="who">' +
    (m.from === 'staff' ? 'Cafe team' : m.name) + '</span>' + m.text.replace(/</g, '&lt;') + '</div>').join('') : '<div class="muted small">Say hello to the cafe team. Ask for anything you need.</div>';
  box.scrollTop = box.scrollHeight;
  if (r.messages.length > lastMsgCount && lastMsgCount > 0) { /* badge handled in poll */ }
  lastMsgCount = r.messages.length;
  $('#chatBdg').classList.add('hidden');
}
$('#btnChat').addEventListener('click', () => { openSheet('sheetChat'); loadChat(); });
$('#btnChatSend').addEventListener('click', sendChat);
$('#chatInput').addEventListener('keydown', e => { if (e.key === 'Enter') sendChat(); });
async function sendChat() {
  const text = $('#chatInput').value.trim(); if (!text) return;
  try {
    await api('/api/messages', { method: 'POST', body: JSON.stringify({ table, phone: guest.phone, name: guest.name, text }) });
    $('#chatInput').value = ''; loadChat();
  } catch (e) { toast(e.message); }
}

/* ---------------- game: tic tac toe ---------------- */
let ttt = Array(9).fill(''), tttOver = false;
function buildGame() {
  $('#tttBoard').innerHTML = ttt.map((v, i) => '<button data-cell="' + i + '">' + v + '</button>').join('');
  $$('#tttBoard button').forEach(b => b.addEventListener('click', () => tttMove(+b.dataset.cell)));
}
function tttWinner(b) {
  const lines = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
  for (const L of lines) if (b[L[0]] && b[L[0]] === b[L[1]] && b[L[1]] === b[L[2]]) return { who: b[L[0]], line: L };
  return b.every(x => x) ? { who: 'draw' } : null;
}
function tttMove(i) {
  if (tttOver || ttt[i]) return;
  ttt[i] = 'X';
  let w = tttWinner(ttt);
  if (!w) {
    const empty = ttt.map((v, ix) => v ? null : ix).filter(v => v !== null);
    let pick = null;
    for (const mark of ['O', 'X']) { // win first, then block
      for (const ix of empty) { const copy = ttt.slice(); copy[ix] = mark; if (tttWinner(copy) && tttWinner(copy).who === mark) { pick = ix; break; } }
      if (pick !== null) break;
    }
    if (pick === null) pick = ttt[4] === '' ? 4 : empty[Math.floor(Math.random() * empty.length)];
    ttt[pick] = 'O';
    w = tttWinner(ttt);
  }
  buildGame();
  if (w) {
    tttOver = true;
    if (w.line) w.line.forEach(ix => $$('#tttBoard button')[ix].classList.add('win'));
    $('#tttMsg').textContent = w.who === 'X' ? 'You win. Nicely played.' : w.who === 'O' ? 'The cafe computer wins this one.' : 'A draw. Well matched.';
  }
}
$('#tttReset').addEventListener('click', () => { ttt = Array(9).fill(''); tttOver = false; $('#tttMsg').textContent = ''; buildGame(); });

/* ---------------- state polling ---------------- */
async function refreshState() {
  if (!guest || !table) return;
  try {
    state = await api('/api/guest/state?table=' + encodeURIComponent(table) + '&phone=' + encodeURIComponent(guest.phone));
    /* A rename lands here first: adopt the new table code before
       anything else reads this answer, so the badge, the stored
       login and every later call use the new name from this poll
       on, with the session itself untouched. */
    adoptTable(state.table);
    /* session status drives the waiting, accepted and declined flow */
    const st = state.sessionStatus;
    if (st !== sessionStatus) {
      sessionStatus = st;
      if (st === 'active' && (curView === 'viewWait' || curView === 'viewDeclined')) {
        show('viewHub');
        toast('Your seat is confirmed. You can order now.');
      } else if (st === 'pending' && curView === 'viewMain') {
        showWait();
      } else if (st === 'joining' && curView !== 'viewWait') {
        showJoinWait();
      } else if ((st === 'declined' || st === 'join-denied') && curView !== 'viewDeclined') {
        show('viewDeclined');
      } else if (st === 'removed' && curView !== 'viewLogin') {
        guest = null;
        localStorage.removeItem('demoGuest_' + table);
        show('viewLogin');
        $('#loginErr').textContent = 'The cafe team ended your seat at this table. Please ask the staff for help.';
        return;
      } else if ((st === 'taken' || st === null) && (curView === 'viewMain' || curView === 'viewWait')) {
        guest = null;
        localStorage.removeItem('demoGuest_' + table);
        show('viewLogin');
        $('#loginErr').textContent = st === 'taken'
          ? 'This table already has a guest signed in. If you are together, please ask the cafe team for help.'
          : 'Your session has ended. Please sign in again to order.';
        return;
      }
    }
    const wb = $('#welcomeBack');
    if (welcomeBackFlag) { wb.classList.remove('hidden'); wb.textContent = 'Welcome back, ' + guest.name.split(' ')[0] + '. Good to see you again.'; }
    else wb.classList.add('hidden');
    $('#reviewCard').classList.toggle('hidden', !(state.visitDone && !state.reviewed));
    syncStripCooldowns();
    if ($('#sheetOrders').classList.contains('open')) renderOrders();
    /* The open pay sheet follows the cash state on every poll, so
       a cash request the staff just settled flips the waiting
       sheet to its paid state on its own. */
    if ($('#sheetPay').classList.contains('open')) paintPayCash();
    if ($('#sheetChat').classList.contains('open')) loadChat();
  } catch (e) { /* quiet poll */ }
}
document.addEventListener('click', e => { if (e.target.matches('[data-close]')) closeSheets(); });
$('#sheetBack').addEventListener('click', closeSheets);

boot().then(() => {
  renderMenu(); updateCartBar();
  pollTimer = setInterval(refreshState, 4000);
});
