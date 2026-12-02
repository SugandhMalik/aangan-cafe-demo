'use strict';
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const money = n => '₹' + Number(n || 0).toLocaleString('en-IN');
const money2 = n => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = s => String(s == null ? '' : s).replace(/</g, '&lt;');
/* GST breakup (Sam, 2026-11-27): the same rule as the server,
   CGST 2.5 percent and SGST 2.5 percent of the subtotal, each
   rounded to 2 decimals, the grand total rounded to the nearest
   rupee, and a tip added after GST, never taxed. Every bill the
   staff side prints or sends is totalled through here so it
   always matches what the guest was charged. */
const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
function billAmounts(list) {
  const subtotal = list.reduce((s, o) => s + o.total + (o.packaging || 0), 0);
  const tip = list.reduce((s, o) => s + (o.tip || 0), 0);
  const cgst = r2(subtotal * 0.025), sgst = r2(subtotal * 0.025);
  const grand = Math.round(subtotal + cgst + sgst);
  return { subtotal, cgst, sgst, tip, grand, total: grand + tip };
}
const orderGrand = o => billAmounts([o]).total;
/* The three tax rows of a printed bill, shared by every print. */
function gstPrintRows(b) {
  return '<div class="r"><span>Subtotal</span><span>' + money(b.subtotal) + '</span></div>' +
    '<div class="r"><span>CGST 2.5%</span><span>' + money2(b.cgst) + '</span></div>' +
    '<div class="r"><span>SGST 2.5%</span><span>' + money2(b.sgst) + '</span></div>';
}
/* The tax rows of a bill as canvas data for the bill image. */
function gstBreakupRows(b) {
  return [['Subtotal', money(b.subtotal)], ['CGST 2.5%', money2(b.cgst)], ['SGST 2.5%', money2(b.sgst)]];
}
const ROLE_NAMES = { kitchen: 'Kitchen and Counter', manager: 'Manager', admin: 'Owner' };
const SECTIONS = {
  kitchen: [['orders', 'Accept Orders'], ['floor', 'Floor View'], ['flooredit', 'Floor Edit'], ['requests', 'Requests'], ['messages', 'Messages'], ['sold', 'Sold Data'], ['menu', 'Menu On Off'], ['manual', 'Manual Order'], ['bills', 'Bill Request'], ['platform', 'Platform Order'], ['inventory', 'Inventory']],
  manager: [['floor', 'Floor View'], ['flooredit', 'Floor Edit'], ['requests', 'Requests'], ['bills', 'Bill Request'], ['inventory', 'Inventory'], ['blocked', 'Blocked Numbers']],
  admin: [['dashboard', 'Dashboard'], ['floor', 'Floor View'], ['menumgr', 'Menu Manager'], ['inventory', 'Inventory'], ['attendance', 'Staff Attendance'], ['profit', 'Profit Report'], ['customers', 'Customers'], ['settings', 'Settings']]
};
let pin = sessionStorage.getItem('demoPin') || '';
let role = null;
let section = null;
let ov = null;       // staff overview
let dash = null;     // admin dashboard
let repMode = 'week', repAnchor = '', repData = null; // owner period report explorer: mode, anchor day key, last fetched report
let topWin = 'all'; // Top 5 dishes card window: all (every paid order), week (current week, Sun to Sat), month (current month); module state so a poll driven repaint keeps the picked window
let openThread = null;
let selTable = null;
let floorArea = null;      // legacy: the floor is a single canvas now; the picture lives on the first area record
let floorSel = null;       // table selected in the owner floor editor
let floorGroup = [];       // tables caught by the floor drag selection (group move)
let floorDragActive = false; // true mid drag; the 5s poll must not rebuild the floor then
let floorTouchDrag = false;  // a touch pointer is down on a tile; the canvas touchmove guard blocks scroll takeover while this is set
let floorDragMoved = false;  // suppresses the click that follows a drag
let floorEdit = false;     // Edit floor mode on the kitchen and manager floors: drag and table shape/seats editing, off means the normal working floor
let floorAttnMap = new Map(); // table code -> { jobs, top, rank } for the floor now on screen
let notifTable = null;       // table whose notifications screen is open
let attnBannerState = null;  // { code, go, at, ago } while the floor banner shows
let histData = null, histTable = null, histDay = null; // floor panel History section state
let panelBills = null, panelBillsTable = null, panelBillDay = '', panelTablePrev = null, panelBillsLoading = false; // floor panel Bills list state
let platSource = 'Phone';
let manItems = {}, platItems = {};
let soldDay = null;        // day key picked on the Sold Data screen; null means today
let soldPast = null;       // { day, orders, total } fetched for the picked past day
let menuQuery = '';        // Menu On Off search text, kept across poll rebuilds
let menuMgrQuery = '';     // Menu Manager search text, kept across poll rebuilds
let attDate = '';          // Staff Attendance picked date, '' means today; kept across poll rebuilds
let invDelArm = '';        // Inventory item id armed for delete, two tap confirm like tables
let invDay = '';           // Inventory Used in kitchen picked day, '' means today; kept across poll rebuilds so a repaint never snaps it back
let invUsedCache = null;   // { date, records, total } last fetched day of kitchen use, so a repaint can paint instantly and then refetch
const dishImgEdits = {};   // dishId -> downscaled image data URI picked in Menu Manager, waiting for that row's Save
let manTable = null, manGuest = '__new', manGuestDirty = false, manOtpSentFor = '', manOtpHint = '';
let manForm = { name: '', phone: '', otp: '', note: '', search: '' }; // Manual Order fields, kept across poll rebuilds
let lastFloorSig = '';     // signature of the floor last painted; a poll with the same signature never rebuilds the floor
let lastOwnerSig = '';     // signature of the data the Owner views last painted; an Owner poll with the same signature never rebuilds the view
let lastNavSig = '';       // signature of the sidebar nav last painted (role, section, badge counts)
let fpDelArm = '';         // table code the floor panel Delete button is armed for (two tap confirm); empty means not armed

async function api(path, opts) {
  const headers = { 'Content-Type': 'application/json' };
  if (pin) headers['x-demo-pin'] = pin;
  const r = await fetch(path, Object.assign({ headers }, opts || {}));
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 2200); }
function timeAgo(ts) { const m = Math.max(0, Math.round((Date.now() - ts) / 60000)); return m < 1 ? 'just now' : m + ' min ago'; }

/* ---------------- login ---------------- */
async function tryLogin(code) {
  pin = code;
  try {
    const r = await api('/api/staff/overview');
    role = r.role; ov = r;
    sessionStorage.setItem('demoPin', pin);
    section = SECTIONS[role][0][0];
    $('#staffLogin').classList.add('hidden');
    $('#staffShell').classList.remove('hidden');
    $('#sideCafe').textContent = r.settings.cafeName;
    $('#sideRole').textContent = ROLE_NAMES[role];
    buildNav(); render();
  } catch (e) {
    pin = ''; $('#pinErr').textContent = 'That code did not work. Try 2345, 3456 or 1234.';
  }
}
$('#btnPin').addEventListener('click', () => tryLogin($('#pinInput').value.trim()));
$$('#staffLogin [data-code]').forEach(b => b.addEventListener('click', () => tryLogin(b.dataset.code)));
$('#logoutLink').addEventListener('click', e => { e.preventDefault(); sessionStorage.removeItem('demoPin'); location.reload(); });

function buildNav() {
  /* The nav is rebuilt only when something it shows has changed
     (the section, or a badge count); a poll with the same nav
     leaves the existing buttons and their handlers alone. */
  const navSig = role + '|' + section + '|' + (ov ? ov.requests.length : 0) + '|' + (ov ? ov.threads.reduce((s, t) => s + t.unread, 0) : 0);
  if (navSig === lastNavSig && $('#sideNav').children.length) return;
  lastNavSig = navSig;
  $('#sideNav').innerHTML = SECTIONS[role].map(([id, label]) =>
    '<button class="navBtn' + (id === section ? ' on' : '') + '" data-sec="' + id + '">' + label +
    (id === 'requests' && ov ? '<span class="bdg" data-bdg="requests">' + ov.requests.length + '</span>' : '') +
    (id === 'messages' && ov ? '<span class="bdg" data-bdg="messages">' + ov.threads.reduce((s, t) => s + t.unread, 0) + '</span>' : '') +
    '</button>').join('');
  $$('#sideNav .navBtn').forEach(b => b.addEventListener('click', () => { section = b.dataset.sec; selTable = null; floorSel = null; floorGroup = []; floorEdit = b.dataset.sec === 'flooredit'; openThread = null; buildNav(); render(); }));
  $$('#sideNav [data-bdg]').forEach(b => { if (b.textContent === '0') b.style.display = 'none'; });
}

/* ---------------- shared bits ---------------- */
function badgeHtml(o) {
  if (o.platform) return '<span class="badge src">' + esc(o.source) + ' order</span>';
  if (o.guestPhone === 'counter' || o.guestPhone === 'platform') return '';
  return o.visitNumber > 1 ? '<span class="badge">Repeat · Visit ' + o.visitNumber + '</span>' : '<span class="badge new">New guest</span>';
}
function timerHtml(o) {
  if (o.status === 'Accepted' && o.acceptedAt && o.prepMinutes) {
    const left = Math.max(0, Math.round((o.acceptedAt + o.prepMinutes * 60000 - Date.now()) / 60000));
    return '<span class="timerTxt">Ready in about ' + left + ' min</span>';
  }
  if (o.status === 'Placed') return '<span class="timerTxt">Waiting ' + timeAgo(o.createdAt) + '</span>';
  return '';
}
function orderCard(o, withActions) {
  const items = o.items.map(it => '<div class="lineItem"><span>' + esc(it.name) + ' × ' + it.qty + '</span><span>' + money(it.price * it.qty) + '</span></div>').join('');
  let actions = '';
  if (withActions) {
    if (o.status === 'Placed') actions = '<div class="actions"><select id="prep_' + o.id + '">' + [10, 15, 20, 25, 30].map(m => '<option' + (m === 20 ? ' selected' : '') + '>' + m + '</option>').join('') + '</select><span class="small muted">min</span>' +
      '<button class="btn sm" data-act="accept" data-id="' + o.id + '">Accept</button>' +
      '<button class="btn sm red" data-act="cancel" data-id="' + o.id + '">Decline</button></div>';
    else if (o.status === 'Accepted') actions = '<div class="actions"><button class="btn sm" data-act="ready" data-id="' + o.id + '">Mark ready</button></div>';
    else if (o.status === 'Ready') actions = '<div class="actions"><button class="btn sm" data-act="served" data-id="' + o.id + '">Served</button></div>';
    else if (o.status === 'Served' && !o.paid) actions = '<div class="actions"><span class="chip">Served · waiting for payment</span></div>';
  }
  return '<div class="orderCard' + (o.platform ? ' platform' : '') + '">' +
    '<div class="row" style="padding-top:0"><span><b>' + (o.platform ? esc(o.customerName) : 'Table ' + o.table) + '</b> · <span class="muted">#' + o.id.slice(1) + '</span> ' + badgeHtml(o) + '</span><span class="chip">' + o.status + (o.paid ? ' · Paid' : '') + '</span></div>' +
    '<div class="small muted">' + (o.platform ? 'Platform order · never added to a table bill' : esc(o.guestName) + ' · ' + esc(o.guestPhone)) + ' · ' + timeAgo(o.createdAt) + ' ' + timerHtml(o) + '</div>' +
    items +
    (o.packaging ? '<div class="lineItem"><span>Packaging</span><span>' + money(o.packaging) + '</span></div>' : '') +
    (o.note ? '<div class="small" style="margin-top:4px">Note: ' + esc(o.note) + '</div>' : '') +
    '<div class="lineItem" style="font-weight:800"><span>Total</span><span>' + money(orderGrand(o)) + '</span></div>' +
    actions + '</div>';
}
function bindOrderActions(root) {
  root.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', async () => {
    const id = b.dataset.id, act = b.dataset.act;
    const map = { accept: 'Accepted', ready: 'Ready', served: 'Served', cancel: 'Cancelled' };
    const body = { status: map[act] };
    if (act === 'accept') { const sel = document.getElementById('prep_' + id); body.prepMinutes = sel ? +sel.value : 20; }
    try { await api('/api/orders/' + id + '/status', { method: 'PATCH', body: JSON.stringify(body) }); toast('Order updated'); refresh(); }
    catch (e) { toast(e.message); }
  }));
}
/* One bill aggregation shared by the printed bill and the
   WhatsApp bill, so both always show the same lines and total. */
function collectBill(tableCode, person) {
  const os = ov.orders.concat(ov.soldToday).filter(o => o.table === tableCode && !o.platform && o.status !== 'Cancelled' && (!person || o.guestPhone === person.phone));
  const seen = new Set(); const uniq = os.filter(o => !seen.has(o.id) && seen.add(o.id));
  const lines = [];
  for (const o of uniq) { for (const it of o.items) { lines.push([it.name + ' × ' + it.qty, it.price * it.qty]); } }
  /* The bill total is the GST inclusive grand total from the one
     shared helper: total here already includes CGST, SGST and
     the tip, exactly what the guest pays. */
  const b = billAmounts(uniq);
  return { lines, subtotal: b.subtotal, cgst: b.cgst, sgst: b.sgst, tip: b.tip, total: b.total, orders: uniq };
}
/* WhatsApp bill (live, tap to send): the bill goes as an image
   file through the share sheet (see shareBillImage below), with
   this text as the fallback where file sharing is unavailable:
   WhatsApp opens with the guest's number and the full bill text
   ready, and staff press send there. No provider API and no
   automatic sending today. Future upgrade path: a WhatsApp
   Business provider API could post this same bill automatically;
   see the README note. */
function waPhoneIntl(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return '91' + d;
  return d;
}
function billTextFor(tableCode, person) {
  const b = collectBill(tableCode, person);
  const now = new Date();
  const out = [ov.settings.cafeName, 'Table ' + tableCode + (person ? ' · ' + person.name : ''),
    now.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' + now.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })];
  for (const l of b.lines) out.push(l[0].replace('×', 'x') + '  ' + money(l[1]));
  out.push('Subtotal  ' + money(b.subtotal));
  out.push('CGST 2.5%  ' + money2(b.cgst));
  out.push('SGST 2.5%  ' + money2(b.sgst));
  if (b.tip) out.push('Tip  ' + money(b.tip));
  out.push('Total  ' + money(b.total));
  out.push('Paid. Thank you for visiting.');
  return out.join('\n');
}
async function openWhatsAppBill(tableCode, person, phoneOverride) {
  const phone = waPhoneIntl(phoneOverride || (person && person.phone));
  if (!phone) { toast('No phone number for this guest'); return; }
  await shareBillImage(billImageData(tableCode, person), () =>
    window.open('https://wa.me/' + phone + '?text=' + encodeURIComponent(billTextFor(tableCode, person)), '_blank'));
}
/* The same bill as structured data for the bill image, built from
   collectBill so the picture always matches the printed bill. */
function billImageData(tableCode, person) {
  const b = collectBill(tableCode, person);
  const now = new Date();
  return {
    cafeName: ov.settings.cafeName, tagline: ov.settings.tagline || '',
    tableLabel: 'Table ' + tableCode, guestName: person ? person.name : '',
    dateText: now.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' + now.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }),
    lines: b.lines, breakup: gstBreakupRows(b), tip: b.tip, total: b.total,
    fileBase: 'bill-' + tableCode + (person ? '-' + String(person.phone || '') : ''),
    title: ov.settings.cafeName + ' bill, Table ' + tableCode,
    shareText: 'Your bill from ' + ov.settings.cafeName + ', Table ' + tableCode
  };
}
/* ---------- bill image and PDF (Sam, 2026-11-27) ----------
   The WhatsApp bill as a file, not a text message. A wa.me link
   cannot attach a file, so the bill is drawn as an image on a
   canvas from the same collectBill lines the printed bill uses,
   and sent through the phone's share sheet, where the sender
   picks WhatsApp and the image attaches. Where file sharing is
   not available (a desktop browser, say), the image and a PDF of
   it download instead and the text bill still opens, so the old
   route keeps working. The PDF is a small hand rolled wrapper
   around the same image as a JPEG; no outside libraries. */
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
function billPdfBlob(jpegBuf, ptW, ptH, pxW, pxH) {
  const enc = new TextEncoder();
  const parts = []; const offsets = {}; let len = 0;
  const push = b => { parts.push(b); len += b.length; };
  const s = t => enc.encode(t);
  push(s('%PDF-1.4\n'));
  offsets[1] = len; push(s('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));
  offsets[2] = len; push(s('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'));
  offsets[3] = len; push(s('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + ptW + ' ' + ptH + '] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n'));
  const content = 'q\n' + ptW + ' 0 0 ' + ptH + ' 0 0 cm\n/Im1 Do\nQ\n';
  offsets[4] = len; push(s('4 0 obj\n<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream\nendobj\n'));
  offsets[5] = len; push(s('5 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + pxW + ' /Height ' + pxH + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpegBuf.byteLength + ' >>\nstream\n'));
  push(new Uint8Array(jpegBuf)); push(s('\nendstream\nendobj\n'));
  const xrefAt = len;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  push(s(xref + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xrefAt + '\n%%EOF'));
  return new Blob(parts, { type: 'application/pdf' });
}
function canvasBlob(cv, type, q) { return new Promise(res => cv.toBlob(res, type, q)); }
async function billImageFiles(data) {
  const cv = billImageCanvas(data);
  const png = await canvasBlob(cv, 'image/png');
  const jpg = await canvasBlob(cv, 'image/jpeg', 0.92);
  let pdf = null;
  if (jpg) pdf = billPdfBlob(await jpg.arrayBuffer(), cv.width / 2, cv.height / 2, cv.width, cv.height);
  return { png, pdf };
}
function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
async function shareBillImage(data, textFallback) {
  try {
    const f = await billImageFiles(data);
    const pngFile = f.png ? new File([f.png], data.fileBase + '.png', { type: 'image/png' }) : null;
    if (pngFile && navigator.canShare && navigator.canShare({ files: [pngFile] })) {
      try { await navigator.share({ files: [pngFile], title: data.title, text: data.shareText }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
    if (f.png) downloadBlob(f.png, data.fileBase + '.png');
    if (f.pdf) downloadBlob(f.pdf, data.fileBase + '.pdf');
    if (f.png || f.pdf) toast('Bill image saved. Opening the text bill too.');
  } catch (e) { /* the text bill below still goes out */ }
  textFallback();
}
/* ---------------- QR codes for printed bills ----------------
   A small self contained QR encoder (byte mode, error level M,
   versions 1 to 8), so a printed bill can carry a working pay QR
   without calling any outside service at print time: printing
   keeps working offline. Written from the QR specification:
   Reed Solomon over GF(256) with primitive polynomial 0x11d,
   block interleaving, and the mask picked by the standard
   penalty rules. The pay link itself carries only an opaque
   token from the server, never a guest phone number. */
const QR_EC_TABLE = {
  1: [10, [[1, 16]]], 2: [16, [[1, 28]]], 3: [26, [[1, 44]]], 4: [18, [[2, 32]]],
  5: [24, [[2, 43]]], 6: [16, [[4, 27]]], 7: [18, [[4, 31]]], 8: [22, [[2, 38], [2, 39]]]
};
const QR_ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42] };
const QR_REMAIN = { 1: 0, 2: 7, 3: 7, 4: 7, 5: 7, 6: 7, 7: 0, 8: 0 };
const GF_EXP = [], GF_LOG = [];
(function () {
  let x = 1;
  for (let i = 0; i < 255; i++) { GF_EXP[i] = x; GF_LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();
function gfMul(a, b) { return a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0; }
function rsGenDesc(deg) {
  let poly = [1]; // ascending coefficients
  for (let i = 0; i < deg; i++) {
    const r = GF_EXP[i];
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) { next[j] ^= gfMul(poly[j], r); next[j + 1] ^= poly[j]; }
    poly = next;
  }
  return poly.slice().reverse(); // descending, leading coefficient 1
}
function rsEncode(data, genDesc) {
  const deg = genDesc.length - 1;
  const res = new Array(deg).fill(0);
  for (const b of data) {
    const factor = b ^ res[0];
    res.shift(); res.push(0);
    if (factor) for (let i = 0; i < deg; i++) res[i] ^= gfMul(genDesc[i + 1], factor);
  }
  return res;
}
function qrFinalBits(bytes, version) {
  const ecLen = QR_EC_TABLE[version][0], groups = QR_EC_TABLE[version][1];
  const dataCw = groups.reduce((s, g) => s + g[0] * g[1], 0);
  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(4, 4); // byte mode indicator 0100
  push(bytes.length, 8); // byte mode length field, versions 1 to 9
  for (const b of bytes) push(b, 8);
  const capBits = dataCw * 8;
  for (let i = Math.min(4, capBits - bits.length); i > 0; i--) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) { let v = 0; for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]; data.push(v); }
  const pads = [0xec, 0x11];
  for (let k = 0; data.length < dataCw; k++) data.push(pads[k % 2]);
  const gen = rsGenDesc(ecLen);
  const blocks = [];
  let off = 0;
  for (const g of groups) for (let k = 0; k < g[0]; k++) { const chunk = data.slice(off, off + g[1]); off += g[1]; blocks.push({ data: chunk, ec: rsEncode(chunk, gen) }); }
  const out = [];
  const maxData = Math.max.apply(null, blocks.map(b => b.data.length));
  for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]);
  for (let i = 0; i < ecLen; i++) for (const b of blocks) out.push(b.ec[i]);
  const finalBits = [];
  for (const b of out) for (let i = 7; i >= 0; i--) finalBits.push((b >>> i) & 1);
  for (let i = 0; i < QR_REMAIN[version]; i++) finalBits.push(0);
  return finalBits;
}
function qrMaskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return (r * c) % 2 + (r * c) % 3 === 0;
    case 6: return ((r * c) % 2 + (r * c) % 3) % 2 === 0;
    default: return ((r + c) % 2 + (r * c) % 3) % 2 === 0;
  }
}
function qrFormatBits(mask) {
  let rem = mask; // error level M contributes the two high bits 00
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((mask << 10) | rem) ^ 0x5412;
}
function qrMatrix(bits, version, mask) {
  const size = version * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(null));
  const set = (x, y, v) => { if (x >= 0 && x < size && y >= 0 && y < size) m[y][x] = v; };
  function finder(cx, cy) {
    for (let dy = -1; dy <= 7; dy++) for (let dx = -1; dx <= 7; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || x >= size || y < 0 || y >= size) continue;
      const inSq = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
      m[y][x] = inSq && (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4)) ? 1 : 0;
    }
  }
  finder(0, 0); finder(size - 7, 0); finder(0, size - 7);
  for (let i = 8; i < size - 8; i++) { m[6][i] = i % 2 === 0 ? 1 : 0; m[i][6] = i % 2 === 0 ? 1 : 0; }
  const centers = QR_ALIGN[version];
  for (const cy of centers) for (const cx of centers) {
    if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) m[cy + dy][cx + dx] = Math.max(Math.abs(dx), Math.abs(dy)) === 1 ? 0 : 1;
  }
  m[size - 8][8] = 1; // dark module
  // reserve the format information cells so data keeps out of them
  const fmtCells = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8]];
  for (const [x, y] of fmtCells) m[y][x] = 0;
  for (let i = 0; i < 8; i++) m[8][size - 1 - i] = 0;
  for (let i = 0; i < 7; i++) m[size - 1 - i][8] = 0;
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vbits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = (vbits >>> i) & 1;
      set(size - 11 + (i % 3), Math.floor(i / 3), bit);
      set(Math.floor(i / 3), size - 11 + (i % 3), bit);
    }
  }
  let i = 0, upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col = 5;
    for (let k = 0; k < size; k++) {
      const row = upward ? size - 1 - k : k;
      for (const dx of [0, 1]) {
        const x = col - dx;
        if (m[row][x] !== null) continue;
        let bit = i < bits.length ? bits[i++] : 0;
        if (qrMaskBit(mask, row, x)) bit ^= 1;
        m[row][x] = bit;
      }
    }
    upward = !upward;
  }
  const fb = qrFormatBits(mask);
  const fbit = n => (fb >>> n) & 1;
  for (let n = 0; n <= 5; n++) set(8, n, fbit(n));
  set(8, 7, fbit(7)); set(8, 8, fbit(8)); set(7, 8, fbit(9));
  for (let n = 9; n < 15; n++) set(14 - n, 8, fbit(n));
  for (let n = 0; n < 8; n++) set(size - 1 - n, 8, fbit(n));
  for (let n = 8; n < 15; n++) set(8, size - 15 + n, fbit(n));
  set(8, size - 8, 1);
  return m;
}
function qrPenalty(m) {
  const size = m.length;
  let score = 0;
  const runScore = line => {
    let run = 1, s = 0;
    for (let i = 1; i <= line.length; i++) {
      if (i < line.length && line[i] === line[i - 1]) run++;
      else { if (run >= 5) s += run - 2; run = 1; }
    }
    return s;
  };
  for (let y = 0; y < size; y++) score += runScore(m[y]);
  for (let x = 0; x < size; x++) score += runScore(m.map(row => row[x]));
  for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++)
    if (m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) score += 3;
  const pats = ['10111010000', '00001011101'];
  const scan = line => {
    const s = line.join('');
    let n = 0;
    for (let i = 0; i + 11 <= s.length; i++) if (pats.includes(s.substr(i, 11))) n++;
    return n;
  };
  for (let y = 0; y < size; y++) score += scan(m[y]) * 40;
  for (let x = 0; x < size; x++) score += scan(m.map(row => row[x])) * 40;
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  const k = Math.ceil(Math.abs(dark * 20 - size * size * 10) / (size * size)) - 1;
  if (k > 0) score += k * 10;
  return score;
}
function qrSvg(text, scale) {
  const bytes = Array.from(new TextEncoder().encode(text));
  let version = 0;
  for (let v = 1; v <= 8; v++) {
    const cap = QR_EC_TABLE[v][1].reduce((s, g) => s + g[0] * g[1], 0);
    if (bytes.length <= Math.floor((cap * 8 - 12) / 8)) { version = v; break; }
  }
  if (!version) return '';
  const bits = qrFinalBits(bytes, version);
  let best = null, bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const m = qrMatrix(bits, version, mask);
    const sc = qrPenalty(m);
    if (sc < bestScore) { bestScore = sc; best = m; }
  }
  const size = version * 4 + 17, quiet = 4, sc = scale || 4;
  let path = '';
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (best[y][x]) path += 'M' + (x + quiet) + ' ' + (y + quiet) + 'h1v1h-1z';
  const dim = (size + quiet * 2) * sc;
  return '<svg class="payQr" xmlns="http://www.w3.org/2000/svg" width="' + dim + '" height="' + dim + '" viewBox="0 0 ' + (size + quiet * 2) + ' ' + (size + quiet * 2) + '"><rect width="100%" height="100%" fill="#ffffff"/><path d="' + path + '" fill="#000000"/></svg>';
}
/* The QR block for a printed bill: only while money is still due.
   A fully paid bill gets no QR at all. The link opens this app on
   the pay view for exactly this bill; the token behind it is
   resolved by the server at every step, so a bill paid at the
   counter meanwhile can never be paid a second time. */
async function payQrBlock(tableCode, scope, phones, due) {
  if (!(due > 0)) return '';
  try {
    const r = await api('/api/paylink/token', { method: 'POST', body: JSON.stringify({ table: tableCode, scope, phones: phones || undefined, phone: phones && phones.length ? phones[0] : undefined }) });
    const url = location.origin + '/?table=' + encodeURIComponent(tableCode) + '&pay=' + r.token;
    const svg = qrSvg(url, 4);
    if (!svg) return '<hr><div class="c">Pay this bill online: ' + esc(url) + '</div>';
    return '<hr><div class="c">' + svg + '</div><div class="c"><b>Scan to pay this bill online</b></div><div class="c">' + money(due) + ' still due</div>';
  } catch (e) {
    return '';
  }
}
function dueForPrint(tableCode, person) {
  const os = ov.orders.concat(ov.soldToday).filter(o => o.table === tableCode && !o.platform && o.status !== 'Cancelled' && (!person || o.guestPhone === person.phone));
  const seen = new Set(); const uniq = os.filter(o => !seen.has(o.id) && seen.add(o.id));
  /* The pay QR amount is the GST inclusive due, the same figure
     the pay link charges. */
  return billAmounts(uniq.filter(o => !o.paid)).grand;
}
async function printBill(tableCode, person) {
  const bill = collectBill(tableCode, person);
  const lines = bill.lines, tip = bill.tip;
  const due = dueForPrint(tableCode, person);
  const qr = await payQrBlock(tableCode, person ? 'mine' : 'table', person ? [person.phone] : null, due);
  const w = window.open('', '_blank', 'width=380,height=600');
  w.document.write('<html><head><title>Bill</title><style>body{font-family:monospace;padding:18px;color:#000}h2{text-align:center;margin:4px 0}.c{text-align:center}.r{display:flex;justify-content:space-between;padding:2px 0}hr{border:none;border-top:1px dashed #000}</style></head><body>' +
    '<h2>' + esc(ov.settings.cafeName) + '</h2><div class="c">' + esc(ov.settings.tagline) + '</div><hr>' +
    '<div class="r"><span>Table</span><span>' + tableCode + '</span></div>' +
    (person ? '<div class="r"><span>Guest</span><span>' + esc(person.name) + '</span></div>' : '<div class="r"><span>Whole table bill</span><span></span></div>') +
    '<hr>' + lines.map(l => '<div class="r"><span>' + esc(l[0]) + '</span><span>' + money(l[1]) + '</span></div>').join('') +
    gstPrintRows(bill) +
    (tip ? '<div class="r"><span>Tip</span><span>' + money(tip) + '</span></div>' : '') +
    '<hr><div class="r"><b>Total</b><b>' + money(bill.total) + '</b></div>' +
    qr +
    '<hr><div class="c">Thank you for visiting</div><script>window.print()</script></body></html>');
  w.document.close();
}
/* Combined bill (ported from the live system's guest selection
   printing, 2026-11-27): one printed bill covering the people staff
   ticked, with a named section per person holding only their own
   orders and their own subtotal, and one grand total at the end.
   This is staff paper, so names belong on it; the guest side never
   sees another guest's bill. */
async function printCombinedBill(tableCode, people) {
  const os = ov.orders.concat(ov.soldToday).filter(o => o.table === tableCode && !o.platform && o.status !== 'Cancelled');
  const seen = new Set(); const uniq = os.filter(o => !seen.has(o.id) && seen.add(o.id));
  const sections = [];
  const combinedOrders = [];
  let due = 0;
  for (const p of people) {
    const mine = uniq.filter(o => o.guestPhone === p.phone);
    if (!mine.length) continue;
    combinedOrders.push.apply(combinedOrders, mine);
    const lines = [];
    let sub = 0, secTip = 0;
    for (const o of mine) { for (const it of o.items) { lines.push([it.name + ' × ' + it.qty, it.price * it.qty]); sub += it.price * it.qty; } secTip += o.tip || 0; }
    sections.push({ name: p.name, lines, sub, tip: secTip });
  }
  if (!sections.length) { toast('Tick at least one guest with orders'); return; }
  /* One combined bill, one GST computation on its whole
     subtotal; the pay QR due follows the same bill. */
  const cb = billAmounts(combinedOrders);
  due = billAmounts(combinedOrders.filter(o => !o.paid)).grand;
  const qr = await payQrBlock(tableCode, 'combined', people.map(p => p.phone), due);
  const w = window.open('', '_blank', 'width=380,height=600');
  w.document.write('<html><head><title>Bill</title><style>body{font-family:monospace;padding:18px;color:#000}h2{text-align:center;margin:4px 0}.c{text-align:center}.r{display:flex;justify-content:space-between;padding:2px 0}hr{border:none;border-top:1px dashed #000}</style></head><body>' +
    '<h2>' + esc(ov.settings.cafeName) + '</h2><div class="c">' + esc(ov.settings.tagline) + '</div><hr>' +
    '<div class="r"><span>Table</span><span>' + tableCode + '</span></div>' +
    '<div class="r"><span>Combined bill</span><span>' + sections.length + (sections.length === 1 ? ' guest' : ' guests') + '</span></div>' +
    sections.map(s => '<hr><div class="r"><b>' + esc(s.name) + '</b><span></span></div>' +
      s.lines.map(l => '<div class="r"><span>' + esc(l[0]) + '</span><span>' + money(l[1]) + '</span></div>').join('') +
      '<div class="r"><span>Subtotal</span><span>' + money(s.sub) + '</span></div>').join('') +
    '<hr>' + gstPrintRows(cb) +
    (cb.tip ? '<div class="r"><span>Tip</span><span>' + money(cb.tip) + '</span></div>' : '') +
    '<div class="r"><b>Grand total</b><b>' + money(cb.total) + '</b></div>' +
    qr +
    '<hr><div class="c">Thank you for visiting</div><script>window.print()</script></body></html>');
  w.document.close();
}
/* Wire every combined print button inside root: the ticked people
   are read from the checkboxes in the same block as the button
   (the table card on the floor panel and Bill Request screens, or
   the single notifications row, which uses its own checkbox class
   so the two blocks never read each other's ticks). */
function wireCombined(root) {
  root.querySelectorAll('[data-print-combined]').forEach(b => {
    if (b.dataset.cbWired) return; // the notifications paint and the section render can both reach one button
    b.dataset.cbWired = '1';
    b.addEventListener('click', () => {
    const code = b.dataset.printCombined;
    const t = ov.tables.find(x => x.code === code);
    if (!t) return;
    const row = b.closest('.notif-row');
    const scope = row || b.closest('.card') || root;
    const phones = Array.from(scope.querySelectorAll((row ? '.cbPersonN' : '.cbPerson') + ':checked')).map(c => c.dataset.phone);
    const people = t.people.filter(p => phones.includes(p.phone));
    if (!people.length) { toast('Tick at least one guest to combine'); return; }
    printCombinedBill(code, people);
    });
  });
}

/* ---------------- sections ---------------- */
function render() {
  const m = $('#staffMain');
  if (!ov) return;
  /* Keep the floor pan where the user left it (Sam, 2026-11-27):
     the 5 second refresh rebuilds this HTML from scratch, and a
     fresh floor wrap starts unscrolled, so a phone user who had
     panned across the 960px canvas got snapped back to the corner
     on every poll. Capture the wrap's scroll before the rebuild
     and put it back on the new wrap afterwards. The notifications
     screen is the other panel staff read mid scroll on this same
     rebuild, so its scroll is preserved the same way. Drag and
     drag select are unaffected: a drag already blocks the refresh
     outright, and the restore runs after the fresh floor is built
     with its handlers bound. */
  const oldWrap = m.querySelector('.floorWrap');
  const pan = oldWrap ? { left: oldWrap.scrollLeft, top: oldWrap.scrollTop } : null;
  const oldNotif = m.querySelector('.notifScreen');
  const notifTop = oldNotif && !oldNotif.classList.contains('hidden') ? oldNotif.scrollTop : null;
  const fn = { orders: rOrders, floor: rFloor, flooredit: rFloor, requests: rRequests, messages: rMessages, sold: rSold, menu: rMenu, manual: rManual, bills: rBills, platform: rPlatform, blocked: rBlocked, dashboard: rDashboard, menumgr: rMenuMgr, inventory: rInventory, attendance: rAttendance, profit: rProfit, customers: rCustomers, settings: rSettings }[section];
  if (fn) fn(m);
  if (pan) { const w = m.querySelector('.floorWrap'); if (w) { w.scrollLeft = pan.left; w.scrollTop = pan.top; } }
  if (notifTop != null) { const n = m.querySelector('.notifScreen'); if (n) n.scrollTop = notifTop; }
  if (section === 'floor' || section === 'flooredit') lastFloorSig = floorSig();
}
/* The floor signature (Sam, 2026-11-27, "floor view keeps
   reloading"): everything that can change how the floor looks,
   and nothing else. The overview payload itself carries no
   clock fields, so two polls over an unchanged cafe produce
   the same signature; waiting times are not in it, because they
   are painted from createdAt stamps and refreshed in place. */
function floorSig() {
  if (!ov) return '';
  return JSON.stringify([ov.tables, ov.requests, ov.areas, ov.settings.cafeName,
    ov.orders.map(o => o.id + ':' + o.status + ':' + (o.paid ? 1 : 0)).join(',')]);
}
/* Waiting texts on the floor screens tick in place from their
   createdAt stamps, so a poll that changes nothing never has to
   rebuild the floor just to move a clock. */
function paintWaitTexts() {
  $$('#staffMain [data-wait]').forEach(el => { el.textContent = notifWaitText(+el.dataset.wait); });
}
function rOrders(m) {
  const live = ov.orders.filter(o => o.status !== 'Served');
  const servedDue = ov.orders.filter(o => o.status === 'Served');
  m.innerHTML = '<h2>Accept Orders</h2>' + pendingBannerHtml() +
    (live.length ? live.map(o => orderCard(o, true)).join('') : '<div class="card muted">No active orders right now. New orders appear here on their own.</div>') +
    (servedDue.length ? '<h3 style="margin:16px 0 10px">Served, waiting for payment</h3>' + servedDue.map(o => orderCard(o, true)).join('') : '');
  bindOrderActions(m);
  bindPending(m);
}
/* ---------------- floor view ----------------
   One canvas per area. Tables sit at their saved x and y, drawn in
   their shape with seat dots around them. Owner and Manager can drag
   tables, one at a time or as a drag selected group; the Owner also
   gets the editor panel and the floor picture controls. Kitchen sees
   the same layout, read only. */
/* Seats read as chairs around the table (ported from the live
   system, 2026-11-27): small rounded blocks turned to face the
   table, one per seat, just outside the table edge, around the
   circle for a round table and along the perimeter otherwise. */
function seatDotsHTML(t) {
  const n = Math.max(0, Math.min(24, parseInt(t.seats, 10) || 0));
  if (!n) return '';
  /* These numbers are the base tile footprint in staff.css; the two
     must stay in step so the chairs ring the table edge exactly. */
  const w = t.shape === 'rectangle' ? 128 : 85;
  const h = t.shape === 'rectangle' ? 72 : 85;
  const pts = [];
  if (t.shape === 'round') {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      pts.push([w / 2 + Math.cos(a) * (w / 2 + 10), h / 2 + Math.sin(a) * (h / 2 + 10), (a * 180 / Math.PI) + 90]);
    }
  } else {
    /* Chairs belong to a side, never to a corner (Sam, 2026-11-28):
       seats are shared across the four sides in proportion to the
       side lengths, opposite sides first on a tie so the layout
       stays balanced, and each side's chairs form a centred group
       along that side. One chair on a side sits exactly at its
       centre; several spread evenly inside the side, never
       reaching the corners. */
    const sideDefs = [
      { key: 'top', len: w, wgt: w },
      { key: 'bottom', len: w, wgt: w },
      { key: 'right', len: h, wgt: h },
      { key: 'left', len: h, wgt: h }
    ];
    const counts = { top: 0, bottom: 0, right: 0, left: 0 };
    for (let k = 0; k < n; k++) {
      let best = sideDefs[0], bestScore = -1;
      for (const sd of sideDefs) {
        const score = sd.wgt / (counts[sd.key] + 1);
        if (score > bestScore + 1e-9) { bestScore = score; best = sd; }
      }
      counts[best.key]++;
    }
    for (const sd of sideDefs) {
      const c = counts[sd.key];
      for (let j = 0; j < c; j++) {
        const f = (j + 1) / (c + 1);
        if (sd.key === 'top') pts.push([f * w, -10, 0]);
        else if (sd.key === 'bottom') pts.push([f * w, h + 10, 180]);
        else if (sd.key === 'right') pts.push([w + 10, f * h, 90]);
        else pts.push([-10, f * h, 270]);
      }
    }
  }
  return pts.map(([x, y, rot]) => '<i class="seat-chair" style="left:' + (x / w * 100).toFixed(1) + '%;top:' + (y / h * 100).toFixed(1) + '%;transform:translate(-50%,-50%) rotate(' + rot + 'deg)"></i>').join('');
}
/* The table's size from the owner floor editor: a scale factor on
   the standard tile footprint, 1 unless the owner changed it. The
   tile and its chairs scale together so the whole table reads as
   one bigger or smaller table. */
function tableSize(t) {
  const s = parseFloat(t && t.size);
  return Number.isFinite(s) ? Math.min(1.6, Math.max(0.7, s)) : 1;
}
/* The table's rotation from the floor editor: degrees clockwise,
   0 unless the table was turned. The tile and its chair wrap share
   the one transform, so the whole table turns as a single unit. */
function tableRotation(t) {
  const r = parseFloat(t && t.rotation);
  return Number.isFinite(r) ? ((Math.round(r) % 360) + 360) % 360 : 0;
}
function tableTransform(t) {
  return 'translate(-50%,-50%) scale(' + tableSize(t) + ') rotate(' + tableRotation(t) + 'deg)';
}
function seatDotsWrapHTML(t) {
  return '<div class="seat-dots-wrap ftw-' + t.shape + '" data-dots-for="' + t.code + '" style="left:' + (t.x * 100).toFixed(1) + '%;top:' + (t.y * 100).toFixed(1) + '%;transform:' + tableTransform(t) + '">' + seatDotsHTML(t) + '</div>';
}
function seatDotsLayerHTML(list) {
  if (!list.length) return '';
  return '<div class="seat-dots-layer">' + list.map(seatDotsWrapHTML).join('') + '</div>';
}
/* ---------- Floor attention board (ported from the live system,
   2026-11-27) ----------
   Every table tile says what its guests are doing, and the tile
   itself carries the payment state: red while any of today's bills
   at the table are still due, green once they are fully paid, and
   the plain neutral look while the table has no bills today. When
   the table needs a person, the tile also carries the single
   most urgent job as a pill with a queue number badge showing who
   to attend first across the floor. Jobs come from the feeds the
   demo already keeps: placed orders, the open service requests,
   and a guest session waiting to be accepted. Urgency colours: red
   for food waiting to be accepted, orange for the bill and the
   waiter call, yellow for ordering approvals and the small service
   calls. Green stays the all clear state: no badge, no pill. */
const ATTN_RANK = { red: 0, orange: 1, yellow: 2 };
const REQ_JOBS = {
  'Bill please': { label: 'Bill please', cls: 'orange' },
  'Cash payment': { label: 'Pay Cash, counter to collect', cls: 'orange' },
  'Call waiter': { label: 'Calling waiter', cls: 'orange' },
  'Water': { label: 'Water', cls: 'yellow' },
  'Clean table': { label: 'Clean table', cls: 'yellow' },
  'Cutlery': { label: 'Cutlery', cls: 'yellow' },
  'Tissues': { label: 'Tissues', cls: 'yellow' }
};
function firstNameOf(name) { return String(name || 'Guest').trim().split(/\s+/)[0] || 'Guest'; }
function tableJobs(t) {
  const jobs = [];
  const placed = ov.orders.filter(o => o.table === t.code && !o.platform && o.status === 'Placed');
  if (placed.length) jobs.push({ key: 'food', label: 'Accept food order', cls: 'red', go: 'food', at: Math.min.apply(null, placed.map(o => o.createdAt)) });
  for (const r of ov.requests) {
    if (r.table !== t.code) continue;
    const meta = REQ_JOBS[r.type] || { label: r.type, cls: 'yellow' };
    const ex = jobs.find(j => j.key === 'req-' + r.type);
    if (ex) { if (r.createdAt < ex.at) ex.at = r.createdAt; }
    else jobs.push({ key: 'req-' + r.type, label: meta.label, cls: meta.cls, go: 'reqs', at: r.createdAt });
  }
  if (t.sessionStatus === 'pending') jobs.push({ key: 'session', label: 'Allow ordering', cls: 'yellow', go: 'session', at: t.sessionSince || Date.now() });
  for (const j of (t.joinAsks || [])) jobs.push({ key: 'join-' + j.phone, label: 'Allow ' + firstNameOf(j.name) + ' to join', cls: 'yellow', go: 'join', at: j.at || Date.now() });
  return jobs;
}
/* Rank the tables that have jobs: the urgency class of the most
   urgent job first, and inside a class the table whose oldest
   waiting job started first goes first. */
function buildAttnMap(list) {
  const entries = [];
  for (const t of list) {
    const jobs = tableJobs(t);
    if (!jobs.length) continue;
    const top = jobs.slice().sort((a, b) => ATTN_RANK[a.cls] - ATTN_RANK[b.cls] || a.at - b.at)[0];
    const oldest = Math.min.apply(null, jobs.map(j => j.at));
    entries.push({ code: t.code, jobs, top, oldest });
  }
  entries.sort((a, b) => ATTN_RANK[a.top.cls] - ATTN_RANK[b.top.cls] || a.oldest - b.oldest);
  const map = new Map();
  entries.forEach((e, i) => map.set(e.code, { jobs: e.jobs, top: e.top, rank: i + 1 }));
  return map;
}
/* The state pill under the table name: Help (a service call is
   open), Bill (served bills are unpaid), Eating (food served and
   nothing cooking), Ordering (a session is live or an order is
   placed or cooking), and no pill at all for a free table. */
function floorStatePillFor(t) {
  if (ov.requests.some(r => r.table === t.code)) return { label: 'Help', cls: 'st-help' };
  if (t.hasServedUnpaid) return { label: 'Bill', cls: 'st-bill' };
  const cooking = ov.orders.some(o => o.table === t.code && !o.platform && (o.status === 'Accepted' || o.status === 'Ready'));
  if (t.servedToday && !cooking) return { label: 'Eating', cls: 'st-eating' };
  if (t.occupied || ov.orders.some(o => o.table === t.code && !o.platform && o.status === 'Placed')) return { label: 'Ordering', cls: 'st-ordering' };
  return null;
}
function floorStatusLine(t) {
  if (t.sessionStatus === 'pending') return 'Waiting for accept';
  if (!t.occupied) return 'Free';
  const live = ov.orders.some(o => o.table === t.code && !o.platform);
  if (t.todayBills > 0 && t.todayDue <= 0 && !live) return 'Paid, ready to free';
  return 'Occupied';
}
function floorTableHtml(t) {
  const st = t.sessionStatus === 'pending' ? 'pending' : (t.occupied ? 'busy' : 'free');
  const info = floorAttnMap.get(t.code);
  const pill = floorStatePillFor(t);
  /* Payment state is the tile colour now, not a word on the tile:
     red while money is still due on today's bills, green once
     today's bills are fully paid, and neither while the table has
     no bills today. */
  const payCls = t.todayBills > 0 ? (t.todayDue > 0 ? ' pay-due' : ' pay-paid') : '';
  let h = '<div class="floorTable ft-' + t.shape + ' st-' + st + payCls + (floorSel === t.code ? ' sel' : '') + (floorGroup.includes(t.code) ? ' gsel' : '') + (info ? ' has-attn' : '') + '" data-ftable="' + t.code + '" title="' + t.code + ' · ' + t.seats + ' seats"' +
    ' style="left:' + (t.x * 100).toFixed(1) + '%;top:' + (t.y * 100).toFixed(1) + '%;transform:' + tableTransform(t) + (info ? ';z-index:' + (100 - info.rank) : '') + '">';
  if (info) h += '<span class="ft-badge urg-' + info.top.cls + '">' + String(info.rank).padStart(2, '0') + '</span>';
  h += '<b>' + t.code + '</b>';
  if (t.dishPhotos && t.dishPhotos.length) h += '<span class="ft-photos">' + t.dishPhotos.map(s => '<img class="ft-photo" src="' + esc(s) + '" alt="">').join('') + '</span>';
  if (pill) h += '<span class="ft-state ' + pill.cls + '">' + pill.label + '</span>';
  else h += '<span>' + floorStatusLine(t) + '</span>';
  if (t.sessionStatus === 'pending' && t.sessionGuest) h += '<small class="guestLine">' + esc(firstNameOf(t.sessionGuest.name)) + ' is waiting</small>';
  else if (t.occupied && t.sessionGuest && !(t.dishPhotos && t.dishPhotos.length)) h += '<small class="guestLine">' + esc(firstNameOf(t.sessionGuest.name)) + '</small>';
  if (info) {
    const more = info.jobs.length - 1;
    const flip = t.x >= 0.62 ? ' flip' : '';
    h += '<button type="button" class="ft-pill urg-' + info.top.cls + flip + '" data-attn-pill="' + t.code + '"><span class="ft-pill-txt">' + esc(info.top.label) + '</span>' + (more > 0 ? '<span class="ft-more">+' + more + '</span>' : '') + '</button>';
  }
  return h + '</div>';
}
/* ---------- Table notifications (ported from the live system,
   2026-11-27) ----------
   One list per table showing everything that table's guests are
   asking for, each item with its waiting time and its own action.
   It lives in two places: the separate notifications screen that a
   job pill tap opens, and the top of the floor table panel. Rows
   are ranked the same way as the floor: food orders first, then
   bill and waiter calls, then the rest, oldest first inside a
   class. */
function notifWaitText(ts) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  const m = Math.floor(s / 60);
  return m < 1 ? 'just now' : m < 60 ? m + ' min' : Math.floor(m / 60) + ' hr ' + (m % 60) + ' min';
}
function tableNotifItems(code) {
  const items = [];
  for (const o of ov.orders) {
    if (o.table === code && !o.platform && o.status === 'Placed') items.push({ cls: 0, at: o.createdAt, type: 'food', order: o, key: 'food-' + o.id });
  }
  for (const r of ov.requests) {
    if (r.table !== code) continue;
    if (r.type === 'Cash payment') { items.push({ cls: 1, at: r.createdAt, type: 'cash', req: r, key: 'cash-' + r.id }); continue; }
    const isBill = r.type === 'Bill please';
    items.push({ cls: (isBill || r.type === 'Call waiter') ? 1 : 2, at: r.createdAt, type: isBill ? 'bill' : 'req', req: r, key: 'req-' + r.id });
  }
  const t = ov.tables.find(x => x.code === code);
  if (t && t.sessionStatus === 'pending') items.push({ cls: 2, at: t.sessionSince || Date.now(), type: 'session', key: 'sess-' + code });
  if (t) for (const j of (t.joinAsks || [])) items.push({ cls: 2, at: j.at || Date.now(), type: 'join', ask: j, key: 'join-' + j.phone });
  return items.sort((a, b) => a.cls - b.cls || a.at - b.at);
}
function notifRowHTML(it, code) {
  if (it.type === 'food') { const o = it.order; return '<div class="notif-row urg-red">' +
    '<p class="pay-note"><b>Food order waiting</b> · ' + esc(o.guestName || 'Guest') + ' · ' + o.items.map(x => x.qty + ' × ' + esc(x.name)).join(', ') + ' · ' + money(billAmounts([o]).grand) + '</p>' +
    '<p class="pay-note">Waiting <span data-wait="' + o.createdAt + '">' + notifWaitText(o.createdAt) + '</span></p>' +
    '<div class="actions"><select data-nprep="' + o.id + '">' + [10, 15, 20, 25, 30].map(mn => '<option' + (mn === 20 ? ' selected' : '') + '>' + mn + '</option>').join('') + '</select><span class="small muted">min</span>' +
    '<button class="btn sm" type="button" data-naccept="' + o.id + '">Accept order</button></div></div>'; }
  if (it.type === 'bill') { const r = it.req; const t = ov.tables.find(x => x.code === code);
    const multi = t && t.people.length >= 2;
    const rp = t && r.phone ? t.people.find(p => p.phone === r.phone) : null;
    const waBtn = rp && rp.due === 0 && rp.bill > 0 ? '<button class="btn sm ghost" type="button" data-nwa-guest="' + esc(r.phone) + '">WhatsApp bill</button>' : '';
    return '<div class="notif-row urg-orange">' +
    '<p class="pay-note"><b>Bill requested</b>' + (r.name ? ' · For ' + esc(r.name) : '') + '</p>' +
    '<p class="pay-note">Waiting <span data-wait="' + r.createdAt + '">' + notifWaitText(r.createdAt) + '</span></p>' +
    (multi ? '<p class="pay-note">Combine bills for: ' + t.people.map(p => '<label class="cbLbl"><input type="checkbox" class="cbPersonN" data-phone="' + esc(p.phone) + '" checked> ' + esc(firstNameOf(p.name)) + '</label>').join(' ') + '</p>' : '') +
    '<div class="actions">' + (r.phone ? '<button class="btn sm" type="button" data-nprint-guest="' + esc(r.phone) + '">Print ' + esc(firstNameOf(r.name)) + ' bill</button>' : '') +
    (multi ? '<button class="btn sm" type="button" data-print-combined="' + code + '">Print combined bill</button>' : '') +
    '<button class="btn sm ghost" type="button" data-nprint-table="1">Print whole table bill</button>' +
    waBtn +
    '<button class="btn sm ghost" type="button" data-ndone="' + r.id + '">Mark done</button></div></div>'; }
  if (it.type === 'cash') { const r = it.req; return '<div class="notif-row urg-orange">' +
    '<p class="pay-note"><b>Cash payment requested</b> · ' + esc(r.name || 'Guest') + ' · ' + cashScopeLabel(r) + ' · ' + money(cashDueNow(r)) + ' due now' + (r.tip ? ' · includes tip ' + money(r.tip) : '') + '</p>' +
    '<p class="pay-note">Waiting <span data-wait="' + r.createdAt + '">' + notifWaitText(r.createdAt) + '</span> · Counter: send someone to the table to collect the cash, with the printed bill</p>' +
    '<div class="actions"><button class="btn sm ghost" type="button" data-ncash-print="' + r.id + '">Print bill</button>' +
    '<button class="btn sm" type="button" data-ncash-paid="' + r.id + '">Mark paid in cash</button></div></div>'; }
  if (it.type === 'join') { const j = it.ask; return '<div class="notif-row urg-yellow">' +
    '<p class="pay-note"><b>Guest asking to join</b> · ' + esc(j.name) + ' · ' + esc(j.phone) + '</p>' +
    '<p class="pay-note">Waiting <span data-wait="' + it.at + '">' + notifWaitText(it.at) + '</span> · They will order under their own name and bill</p>' +
    '<div class="actions"><button class="btn sm" type="button" data-njoin-allow="' + esc(j.phone) + '">Allow</button>' +
    '<button class="btn sm red" type="button" data-njoin-deny="' + esc(j.phone) + '">Deny</button></div></div>'; }
  if (it.type === 'req') { const r = it.req; return '<div class="notif-row urg-yellow">' +
    '<p class="pay-note"><b>' + esc(r.type) + '</b> · Asked by ' + esc(r.name || 'Guest') + '</p>' +
    '<p class="pay-note">Waiting <span data-wait="' + r.createdAt + '">' + notifWaitText(r.createdAt) + '</span></p>' +
    '<div class="actions"><button class="btn sm ghost" type="button" data-ndone="' + r.id + '">Mark done</button></div></div>'; }
  const t = ov.tables.find(x => x.code === code);
  return '<div class="notif-row urg-yellow">' +
    '<p class="pay-note"><b>Guest waiting to order</b>' + (t && t.sessionGuest ? ' · ' + esc(t.sessionGuest.name) + ' · ' + esc(t.sessionGuest.phone) : '') + '</p>' +
    '<p class="pay-note">Waiting <span data-wait="' + it.at + '">' + notifWaitText(it.at) + '</span></p>' +
    '<div class="actions"><button class="btn sm" type="button" data-nsess-allow="1">Allow</button>' +
    '<button class="btn sm red" type="button" data-nsess-deny="1">Deny</button></div></div>';
}
function notifListHTML(code, inScreen) {
  const items = tableNotifItems(code);
  if (!items.length) return inScreen ? '<p class="muted small">Nothing is waiting at this table right now.</p>' : '';
  return (inScreen ? '' : '<h4 class="notifHead">Notifications</h4>') + items.map(it => notifRowHTML(it, code)).join('');
}
function wireNotifActions(root) {
  root.querySelectorAll('[data-naccept]').forEach(b => b.addEventListener('click', async () => {
    const sel = root.querySelector('[data-nprep="' + b.dataset.naccept + '"]');
    try { await api('/api/orders/' + b.dataset.naccept + '/status', { method: 'PATCH', body: JSON.stringify({ status: 'Accepted', prepMinutes: sel ? +sel.value : 20 }) }); toast('Order accepted'); refresh(); }
    catch (e) { toast(e.message); }
  }));
  root.querySelectorAll('[data-ndone]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/requests/' + b.dataset.ndone + '/done', { method: 'PATCH', body: '{}' }); toast('Request cleared'); refresh(); }
    catch (e) { toast(e.message); }
  }));
  root.querySelectorAll('[data-nprint-guest]').forEach(b => b.addEventListener('click', () => {
    const code = b.closest('[data-code]').dataset.code;
    const t = ov.tables.find(x => x.code === code);
    const person = t ? t.people.find(p => p.phone === b.dataset.nprintGuest) : null;
    printBill(code, person);
  }));
  root.querySelectorAll('[data-nprint-table]').forEach(b => b.addEventListener('click', () => {
    printBill(b.closest('[data-code]').dataset.code, null);
  }));
  root.querySelectorAll('[data-nwa-guest]').forEach(b => b.addEventListener('click', () => {
    const code = b.closest('[data-code]').dataset.code;
    const t = ov.tables.find(x => x.code === code);
    const person = t ? t.people.find(p => p.phone === b.dataset.nwaGuest) : null;
    if (person) openWhatsAppBill(code, person);
  }));
  root.querySelectorAll('[data-ncash-print]').forEach(b => b.addEventListener('click', () => printCashBill(b.dataset.ncashPrint)));
  root.querySelectorAll('[data-ncash-paid]').forEach(b => b.addEventListener('click', () => markCashPaid(b.dataset.ncashPaid)));
  root.querySelectorAll('[data-nsess-allow]').forEach(b => b.addEventListener('click', async () => {
    const code = b.closest('[data-code]').dataset.code;
    try { await api('/api/tables/' + code + '/session/accept', { method: 'POST', body: '{}' }); toast('Guest accepted at table ' + code); refresh(); }
    catch (e) { toast(e.message); }
  }));
  root.querySelectorAll('[data-nsess-deny]').forEach(b => b.addEventListener('click', async () => {
    const code = b.closest('[data-code]').dataset.code;
    try { await api('/api/tables/' + code + '/session/decline', { method: 'POST', body: '{}' }); toast('Guest declined at table ' + code); refresh(); }
    catch (e) { toast(e.message); }
  }));
  root.querySelectorAll('[data-njoin-allow]').forEach(b => b.addEventListener('click', async () => {
    const code = b.closest('[data-code]').dataset.code;
    try { await api('/api/tables/' + code + '/session/join/allow', { method: 'POST', body: JSON.stringify({ phone: b.dataset.njoinAllow }) }); toast('Guest allowed in at table ' + code); refresh(); }
    catch (e) { toast(e.message); }
  }));
  root.querySelectorAll('[data-njoin-deny]').forEach(b => b.addEventListener('click', async () => {
    const code = b.closest('[data-code]').dataset.code;
    try { await api('/api/tables/' + code + '/session/join/deny', { method: 'POST', body: JSON.stringify({ phone: b.dataset.njoinDeny }) }); toast('Join request denied at table ' + code); refresh(); }
    catch (e) { toast(e.message); }
  }));
  wireCombined(root);
}
/* Fill every notifications list on screen (the floor table panel
   and the notifications screen) from the same data as the floor,
   so the pills, badges, ranks and banner move with it. */
function paintNotifs() {
  $$('.notifList').forEach(el => {
    if (el.dataset.screen === '1') el.dataset.code = notifTable || '';
    el.innerHTML = el.dataset.code ? notifListHTML(el.dataset.code, el.dataset.screen === '1') : '';
    wireNotifActions(el);
  });
  const scr = $('#notifScreen');
  if (scr) {
    scr.classList.toggle('hidden', !notifTable);
    if (notifTable) { const tt = $('#notifTitle'); if (tt) tt.textContent = 'Notifications · Table ' + notifTable; }
  }
}
function openTableNotifs(code) {
  notifTable = code;
  paintNotifs();
}
function closeTableNotifs() {
  notifTable = null;
  const scr = $('#notifScreen');
  if (scr) scr.classList.add('hidden');
}
/* ---------- Floor banner (ported from the live system, 2026-11-27)
   Fixed under the kitchen floor: it names the table at the head of
   the attention queue, its top job in plain words, the open request
   kinds at that table, and how long the top job has been waiting,
   with a Go button that opens that table's notifications screen.
   Hidden when nothing needs attention. */
function paintAttnBanner() {
  const el = $('#attnBanner');
  if (!el) return;
  let top = null;
  for (const [code, info] of floorAttnMap) if (info.rank === 1) top = { code, info };
  if (!top) { attnBannerState = null; el.classList.add('hidden'); el.innerHTML = ''; return; }
  const job = top.info.top;
  const reqLabels = top.info.jobs.filter(j => j.key.indexOf('req-') === 0).map(j => j.label);
  const words = job.go === 'food' ? 'Food order waiting' : job.go === 'session' ? 'Guest waiting to order' : job.go === 'join' ? 'Guest asking to join' : 'Called';
  attnBannerState = { code: top.code, go: job.go, at: job.at, ago: job.go === 'reqs' };
  el.classList.remove('hidden');
  el.innerHTML = '<span class="attn-banner-txt"><b>' + esc(top.code) + ' needs help</b>' +
    '<span>' + words + '</span>' +
    (reqLabels.length ? '<span>' + reqLabels.map(esc).join(' + ') + '</span>' : '') +
    '<span class="attn-banner-time" data-attn-time></span></span>' +
    '<button type="button" class="btn sm" data-attn-go>Go</button>';
  const goBtn = el.querySelector('[data-attn-go]');
  if (goBtn) goBtn.addEventListener('click', () => { if (attnBannerState) openTableNotifs(attnBannerState.code); });
  paintAttnBannerTime();
}
function paintAttnBannerTime() {
  const el = document.querySelector('[data-attn-time]');
  if (!el || !attnBannerState) return;
  let s = Math.floor((Date.now() - attnBannerState.at) / 1000);
  if (!Number.isFinite(s) || s < 0) s = 0;
  el.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') + (attnBannerState.ago ? ' ago' : '');
}
setInterval(paintAttnBannerTime, 1000);
/* ---------- Floor panel History (ported from the live system,
   2026-11-27) ----------
   The History section sits at the very bottom of the floor table
   panel and works by date selection only: a dropdown lists the
   days that have bills at this table, newest first, and no bills
   show until staff pick a date. A date expands to that day's bills
   grouped per guest, each printable, plus the whole table bill
   for the date. */
function histDayLabel(day) {
  const d = new Date(day + 'T12:00:00');
  return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
}
async function loadHistory(code) {
  histTable = code; histDay = null;
  try { histData = await api('/api/staff/table-history?table=' + encodeURIComponent(code)); }
  catch (e) { histData = null; }
  paintHistory();
}
function paintHistory() {
  const el = $('#panelHistory'); if (!el) return;
  if (!histData || histTable !== selTable) { el.innerHTML = ''; return; }
  let html = '<h4 class="notifHead">History</h4>';
  if (!histData.days.length) { el.innerHTML = html + '<p class="muted small">No bills at this table yet.</p>'; return; }
  const todayK = new Date().toISOString().slice(0, 10);
  html += '<label class="lbl">Pick a date</label><select class="field" id="histDateSel" style="margin-top:2px"><option value="">Select a date</option>' +
    histData.days.map(d => '<option value="' + d.day + '"' + (histDay === d.day ? ' selected' : '') + '>' + histDayLabel(d.day) + (d.day === todayK ? ' · Today' : '') + ' · ' + (d.due <= 0 ? 'Paid ' + money(d.total) : 'Due ' + money(d.due) + ' of ' + money(d.total)) + '</option>').join('') + '</select>';
  if (histDay) {
    const d = histData.days.find(x => x.day === histDay);
    if (d) {
      html += '<div class="row"><span><b>' + histDayLabel(d.day) + '</b></span><span class="chip">' + (d.due <= 0 ? 'Paid ' + money(d.total) : 'Due ' + money(d.due) + ' of ' + money(d.total)) + '</span></div>' +
        d.guests.map(g => '<div class="histGuest"><div class="row"><span>' + esc(g.name || 'Guest') + ' <span class="muted tiny">' + esc(g.phone || '') + '</span></span><span class="chip">' + (g.due <= 0 ? 'PAID' : 'Still due ' + money(g.due)) + '</span></div>' +
          g.orders.map(o => '<p class="pay-note">#' + o.id.slice(1) + ' · ' + esc(o.time) + ' · ' + o.items.map(it => it.qty + ' × ' + esc(it.name)).join(', ') + ' · ' + money(o.total) + (o.paid ? '' : ' · not paid') + '</p>').join('') +
          '<p class="pay-note">Total ' + money(g.total) + (g.due > 0 ? ' · still due ' + money(g.due) : ' · PAID') + '</p>' +
          '<div class="actions"><button class="btn sm ghost" type="button" data-hist-print="' + esc(g.phone) + '">Print bill</button></div></div>').join('') +
        '<div class="actions"><button class="btn sm ghost" type="button" data-hist-print-table="1">Print whole table bill for this date</button></div>';
    }
  }
  el.innerHTML = html;
  const sel = $('#histDateSel');
  if (sel) sel.addEventListener('change', () => { histDay = sel.value || null; paintHistory(); });
  el.querySelectorAll('[data-hist-print]').forEach(b => b.addEventListener('click', () => printHistoryBill(histTable, histDay, b.dataset.histPrint)));
  el.querySelectorAll('[data-hist-print-table]').forEach(b => b.addEventListener('click', () => printHistoryBill(histTable, histDay, null)));
}
async function printHistoryBill(code, day, phone) {
  if (!histData) return;
  const d = histData.days.find(x => x.day === day); if (!d) return;
  const guests = phone ? d.guests.filter(g => g.phone === phone) : d.guests;
  const lines = [];
  let subtotal = 0, tipTotal = 0;
  for (const g of guests) for (const o of g.orders) { for (const it of o.items) { lines.push([it.name + ' × ' + it.qty, it.price * it.qty]); subtotal += it.price * it.qty; } tipTotal += o.tip || 0; }
  const hb = { subtotal, cgst: r2(subtotal * 0.025), sgst: r2(subtotal * 0.025) };
  const histTotal = Math.round(subtotal + hb.cgst + hb.sgst) + tipTotal;
  const person = phone && guests.length ? guests[0] : null;
  /* The pay QR only makes sense for today's bills: a past day in
     this demo is always settled, and the link settles the orders
     that are due right now, which are today's. */
  const due = guests.reduce((s, g) => s + g.due, 0);
  const qr = day === todayKey() ? await payQrBlock(code, phone ? 'mine' : 'table', phone ? [phone] : null, due) : '';
  const w = window.open('', '_blank', 'width=380,height=600');
  w.document.write('<html><head><title>Bill</title><style>body{font-family:monospace;padding:18px;color:#000}h2{text-align:center;margin:4px 0}.c{text-align:center}.r{display:flex;justify-content:space-between;padding:2px 0}hr{border:none;border-top:1px dashed #000}</style></head><body>' +
    '<h2>' + esc(ov.settings.cafeName) + '</h2><div class="c">' + esc(ov.settings.tagline) + '</div><hr>' +
    '<div class="r"><span>Table</span><span>' + code + '</span></div>' +
    '<div class="r"><span>Date</span><span>' + histDayLabel(day) + '</span></div>' +
    (person ? '<div class="r"><span>Guest</span><span>' + esc(person.name) + '</span></div>' : '<div class="r"><span>Whole table bill</span><span></span></div>') +
    '<hr>' + lines.map(l => '<div class="r"><span>' + esc(l[0]) + '</span><span>' + money(l[1]) + '</span></div>').join('') +
    gstPrintRows(hb) +
    (tipTotal ? '<div class="r"><span>Tip</span><span>' + money(tipTotal) + '</span></div>' : '') +
    '<hr><div class="r"><b>Total</b><b>' + money(histTotal) + '</b></div>' +
    qr +
    '<hr><div class="c">Thank you for visiting</div><script>window.print()</script></body></html>');
  w.document.close();
}
function todayKey() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
/* ---------- Floor panel Bills list (Sam, 2026-11-27, final model)
   The main list is only the guests of the table's currently
   active session, most recent first; while a guest is seated
   their bill never appears anywhere else. A date dropdown holds
   the bills of guests whose table was marked free, a Today entry
   included for tables freed earlier today, and picking a date
   swaps the list to that day's freed bills, with per guest Print
   bill and WhatsApp bill and the combined print ticks working
   from whichever day is on screen. The moment the table is freed
   the session guests leave the main list and their bills appear
   under the dropdown's Today entry. The History section further
   down the panel is a separate feature and keeps its own order. */
async function loadPanelBills(code) {
  if (panelBillsLoading) { paintPanelBills(); return; }
  panelBillsLoading = true;
  try {
    panelBills = await api('/api/staff/table-bills?table=' + encodeURIComponent(code));
    panelBillsTable = code;
  } catch (e) { /* keep whatever is on screen */ }
  panelBillsLoading = false;
  paintPanelBills();
}
function pbRowHtml(p, cbClass, canCash) {
  return '<div class="row"><span>' + (cbClass ? '<input type="checkbox" class="' + cbClass + '" data-phone="' + esc(p.phone) + '" checked> ' : '') + esc(p.name) + ' <span class="muted tiny">' + esc(p.phone) + '</span></span>' +
    '<span>' + (p.due ? '<b>' + money(p.due) + ' due</b>' : 'Settled') + ' of ' + money(p.bill) + '</span>' +
    '<span>' + (canCash && p.due > 0 ? '<button class="btn sm" data-pb-cash="' + esc(p.phone) + '">Accept cash payment</button> ' : '') + '<button class="btn sm ghost" data-pb-print="' + esc(p.phone) + '">Print bill</button>' +
    (p.due === 0 && p.bill > 0 ? ' <button class="btn sm ghost" data-pb-wa="' + esc(p.phone) + '">WhatsApp bill</button>' : '') + '</span></div>';
}
function paintPanelBills() {
  const el = $('#panelBills');
  if (!el || !selTable) return;
  if (!panelBills || panelBillsTable !== selTable) {
    el.innerHTML = '<div class="tiny muted" style="margin:8px 0 2px; font-weight:700">Bills</div><div class="muted small">Loading bills</div>';
    return;
  }
  const d = panelBills;
  const t = ov.tables.find(x => x.code === selTable);
  let html = '<div style="display:flex; align-items:center; gap:8px; margin:10px 0 4px"><span class="tiny muted" style="font-weight:700">Bills</span>' +
    '<select class="field" id="billDaySel" style="margin:0; max-width:250px"><option value="">Current guests</option>' +
    d.days.map(x => '<option value="' + x.day + '"' + (panelBillDay === x.day ? ' selected' : '') + '>' + histDayLabel(x.day) + (x.day === todayKey() ? ' · Today' : '') + ' · ' + money(x.total) + '</option>').join('') + '</select></div>';
  let people = null, dayObj = null;
  if (!panelBillDay) {
    if (!d.sessionActive) html += '<div class="muted">No one is seated at this table right now.</div>';
    else if (!d.sessionPeople.length) html += '<div class="muted">The guests seated now have no bills yet.</div>';
    else {
      people = d.sessionPeople;
      html += (people.length >= 2 ? '<div class="tiny muted" style="margin:2px 0">Tick guests to combine</div>' : '') +
        people.map(p => pbRowHtml(p, people.length >= 2 ? 'cbPbSess' : null, true)).join('') +
        '<div class="actions">' + (t && t.due > 0 ? '<button class="btn sm" data-pb-cash-table="1">Accept cash, whole table</button>' : '') + (people.length >= 2 ? '<button class="btn sm" data-pb-combined="1">Print combined bill</button>' : '') +
        '<button class="btn sm ghost" data-pb-table="1">Print whole table bill</button>' +
        (t && t.due === 0 && t.orderer ? '<button class="btn sm ghost" data-pb-wa-table="1">WhatsApp whole table bill</button>' : '') + '</div>';
    }
  } else {
    dayObj = d.days.find(x => x.day === panelBillDay) || null;
    if (!dayObj || !dayObj.guests.length) html += '<div class="muted">No bills on this date.</div>';
    else {
      people = dayObj.guests;
      html += (people.length >= 2 ? '<div class="tiny muted" style="margin:2px 0">Tick guests to combine</div>' : '') +
        people.map(p => pbRowHtml(p, people.length >= 2 ? 'cbPbDay' : null)).join('') +
        '<div class="actions">' + (people.length >= 2 ? '<button class="btn sm" data-pb-combined="1">Print combined bill</button>' : '') +
        '<button class="btn sm ghost" data-pb-table="1">Print whole table bill</button></div>';
    }
  }
  el.innerHTML = html;
  const sel = $('#billDaySel');
  if (sel) sel.addEventListener('change', () => { panelBillDay = sel.value || ''; paintPanelBills(); });
  if (!people) return;
  const byPhone = ph => people.find(p => p.phone === ph) || null;
  el.querySelectorAll('[data-pb-print]').forEach(b => b.addEventListener('click', () => {
    const p = byPhone(b.dataset.pbPrint); if (!p) return;
    if (dayObj) printDayBill(selTable, dayObj, p.phone); else printBill(selTable, p);
  }));
  el.querySelectorAll('[data-pb-wa]').forEach(b => b.addEventListener('click', () => {
    const p = byPhone(b.dataset.pbWa); if (!p) return;
    if (dayObj) openWhatsAppDayBill(selTable, dayObj, p); else openWhatsAppBill(selTable, p);
  }));
  el.querySelectorAll('[data-pb-cash]').forEach(b => b.addEventListener('click', () => acceptCashFromTableView(b.dataset.pbCash)));
  const ct = el.querySelector('[data-pb-cash-table]');
  if (ct) ct.addEventListener('click', () => acceptCashFromTableView(null));
  const tbl = el.querySelector('[data-pb-table]');
  if (tbl) tbl.addEventListener('click', () => { if (dayObj) printDayBill(selTable, dayObj, null); else printBill(selTable, null); });
  const wat = el.querySelector('[data-pb-wa-table]');
  if (wat) wat.addEventListener('click', () => { if (t) openWhatsAppBill(selTable, null, t.orderer); });
  const comb = el.querySelector('[data-pb-combined]');
  if (comb) comb.addEventListener('click', () => {
    const cls = dayObj ? '.cbPbDay' : '.cbPbSess';
    const phones = Array.from(el.querySelectorAll(cls + ':checked')).map(c => c.dataset.phone);
    const picked = people.filter(p => phones.includes(p.phone));
    if (!picked.length) { toast('Tick at least one guest to combine'); return; }
    if (dayObj) printDayCombinedBill(selTable, dayObj, picked); else printCombinedBill(selTable, picked);
  });
}
/* Prints for a freed day are built from that day's own orders, so
   a past bill never picks up today's items. The pay QR rides
   along only when the day on screen is today and money is due. */
function dayGuestLines(g) {
  const lines = [];
  let subtotal = 0, tip = 0;
  for (const o of g.orders) {
    for (const it of o.items) { lines.push([it.name + ' × ' + it.qty, it.price * it.qty]); subtotal += it.price * it.qty; }
    tip += o.tip || 0;
  }
  const cgst = r2(subtotal * 0.025), sgst = r2(subtotal * 0.025);
  return { lines, subtotal, cgst, sgst, tip, total: Math.round(subtotal + cgst + sgst) + tip };
}
async function printDayBill(code, dayObj, phone) {
  const guests = phone ? dayObj.guests.filter(g => g.phone === phone) : dayObj.guests;
  if (!guests.length) return;
  const lines = [];
  let subtotal = 0, tipTotal = 0;
  for (const g of guests) { const gl = dayGuestLines(g); lines.push.apply(lines, gl.lines); subtotal += gl.subtotal; tipTotal += gl.tip; }
  const db = { subtotal, cgst: r2(subtotal * 0.025), sgst: r2(subtotal * 0.025) };
  const total = Math.round(subtotal + db.cgst + db.sgst) + tipTotal;
  const due = guests.reduce((s, g) => s + g.due, 0);
  const qr = dayObj.day === todayKey() ? await payQrBlock(code, phone ? 'mine' : 'table', phone ? [phone] : null, due) : '';
  const person = phone ? guests[0] : null;
  const w = window.open('', '_blank', 'width=380,height=600');
  w.document.write('<html><head><title>Bill</title><style>body{font-family:monospace;padding:18px;color:#000}h2{text-align:center;margin:4px 0}.c{text-align:center}.r{display:flex;justify-content:space-between;padding:2px 0}hr{border:none;border-top:1px dashed #000}</style></head><body>' +
    '<h2>' + esc(ov.settings.cafeName) + '</h2><div class="c">' + esc(ov.settings.tagline) + '</div><hr>' +
    '<div class="r"><span>Table</span><span>' + code + '</span></div>' +
    '<div class="r"><span>Date</span><span>' + histDayLabel(dayObj.day) + '</span></div>' +
    (person ? '<div class="r"><span>Guest</span><span>' + esc(person.name) + '</span></div>' : '<div class="r"><span>Whole table bill</span><span></span></div>') +
    '<hr>' + lines.map(l => '<div class="r"><span>' + esc(l[0]) + '</span><span>' + money(l[1]) + '</span></div>').join('') +
    gstPrintRows(db) +
    (tipTotal ? '<div class="r"><span>Tip</span><span>' + money(tipTotal) + '</span></div>' : '') +
    '<hr><div class="r"><b>Total</b><b>' + money(total) + '</b></div>' +
    qr +
    '<hr><div class="c">Thank you for visiting</div><script>window.print()</script></body></html>');
  w.document.close();
}
async function printDayCombinedBill(code, dayObj, people) {
  const sections = [];
  let subtotal = 0, tipTotal = 0, due = 0;
  for (const p of people) {
    const g = dayObj.guests.find(x => x.phone === p.phone);
    if (!g) continue;
    const gl = dayGuestLines(g);
    subtotal += gl.subtotal; tipTotal += gl.tip; due += g.due;
    sections.push({ name: g.name, lines: gl.lines, sub: gl.subtotal });
  }
  if (!sections.length) { toast('Tick at least one guest with orders'); return; }
  const db = { subtotal, cgst: r2(subtotal * 0.025), sgst: r2(subtotal * 0.025) };
  const grand = Math.round(subtotal + db.cgst + db.sgst) + tipTotal;
  const qr = dayObj.day === todayKey() ? await payQrBlock(code, 'combined', people.map(p => p.phone), due) : '';
  const w = window.open('', '_blank', 'width=380,height=600');
  w.document.write('<html><head><title>Bill</title><style>body{font-family:monospace;padding:18px;color:#000}h2{text-align:center;margin:4px 0}.c{text-align:center}.r{display:flex;justify-content:space-between;padding:2px 0}hr{border:none;border-top:1px dashed #000}</style></head><body>' +
    '<h2>' + esc(ov.settings.cafeName) + '</h2><div class="c">' + esc(ov.settings.tagline) + '</div><hr>' +
    '<div class="r"><span>Table</span><span>' + code + '</span></div>' +
    '<div class="r"><span>Date</span><span>' + histDayLabel(dayObj.day) + '</span></div>' +
    '<div class="r"><span>Combined bill</span><span>' + sections.length + (sections.length === 1 ? ' guest' : ' guests') + '</span></div>' +
    sections.map(s => '<hr><div class="r"><b>' + esc(s.name) + '</b><span></span></div>' +
      s.lines.map(l => '<div class="r"><span>' + esc(l[0]) + '</span><span>' + money(l[1]) + '</span></div>').join('') +
      '<div class="r"><span>Subtotal</span><span>' + money(s.sub) + '</span></div>').join('') +
    '<hr>' + gstPrintRows(db) +
    (tipTotal ? '<div class="r"><span>Tip</span><span>' + money(tipTotal) + '</span></div>' : '') +
    '<div class="r"><b>Grand total</b><b>' + money(grand) + '</b></div>' +
    qr +
    '<hr><div class="c">Thank you for visiting</div><script>window.print()</script></body></html>');
  w.document.close();
}
async function openWhatsAppDayBill(code, dayObj, person) {
  const gl = dayGuestLines(person);
  const db = { subtotal: gl.subtotal, cgst: gl.cgst, sgst: gl.sgst };
  const data = {
    cafeName: ov.settings.cafeName, tagline: ov.settings.tagline || '',
    tableLabel: 'Table ' + code, guestName: person.name,
    dateText: histDayLabel(dayObj.day),
    lines: gl.lines, breakup: gstBreakupRows(db), tip: gl.tip, total: gl.total,
    fileBase: 'bill-' + code + '-' + String(person.phone || ''),
    title: ov.settings.cafeName + ' bill, Table ' + code,
    shareText: 'Your bill from ' + ov.settings.cafeName + ', Table ' + code
  };
  await shareBillImage(data, () => {
    const out = [ov.settings.cafeName, 'Table ' + code + ' · ' + person.name, histDayLabel(dayObj.day)];
    for (const l of gl.lines) out.push(l[0].replace('×', 'x') + '  ' + money(l[1]));
    out.push('Subtotal  ' + money(db.subtotal));
    out.push('CGST 2.5%  ' + money2(db.cgst));
    out.push('SGST 2.5%  ' + money2(db.sgst));
    if (gl.tip) out.push('Tip  ' + money(gl.tip));
    out.push('Total  ' + money(gl.total));
    out.push('Paid. Thank you for visiting.');
    window.open('https://wa.me/' + waPhoneIntl(person.phone) + '?text=' + encodeURIComponent(out.join('\n')), '_blank');
  });
}
function pendingBannerHtml() {
  const pend = ov.tables.filter(t => t.sessionStatus === 'pending');
  const joins = [];
  for (const t of ov.tables) for (const j of (t.joinAsks || [])) joins.push({ code: t.code, ask: j });
  if (!pend.length && !joins.length) return '';
  return '<div class="pendingBanner"><b>New guest waiting</b>' + pend.map(t =>
    '<div class="pbRow"><span>Table ' + t.code + ' · ' + esc(t.sessionGuest ? t.sessionGuest.name : '') + ' · ' + esc(t.sessionGuest ? t.sessionGuest.phone : '') + '</span>' +
    '<span><button class="btn sm" data-accept="' + t.code + '">Accept</button> <button class="btn sm red" data-decline="' + t.code + '">Decline</button></span></div>').join('') +
    joins.map(x => '<div class="pbRow"><span>Asking to join Table ' + x.code + ' · ' + esc(x.ask.name) + ' · ' + esc(x.ask.phone) + '</span>' +
    '<span><button class="btn sm" data-jaccept="' + x.code + '" data-phone="' + esc(x.ask.phone) + '">Allow</button> <button class="btn sm red" data-jdeny="' + x.code + '" data-phone="' + esc(x.ask.phone) + '">Deny</button></span></div>').join('') + '</div>';
}
function bindPending(root) {
  root.querySelectorAll('[data-accept]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/tables/' + b.dataset.accept + '/session/accept', { method: 'POST', body: '{}' }); toast('Guest accepted at table ' + b.dataset.accept); refresh(); }
    catch (e) { toast(e.message); }
  }));
  root.querySelectorAll('[data-decline]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/tables/' + b.dataset.decline + '/session/decline', { method: 'POST', body: '{}' }); toast('Guest declined at table ' + b.dataset.decline); refresh(); }
    catch (e) { toast(e.message); }
  }));
  root.querySelectorAll('[data-jaccept]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/tables/' + b.dataset.jaccept + '/session/join/allow', { method: 'POST', body: JSON.stringify({ phone: b.dataset.phone }) }); toast('Guest allowed in at table ' + b.dataset.jaccept); refresh(); }
    catch (e) { toast(e.message); }
  }));
  root.querySelectorAll('[data-jdeny]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/tables/' + b.dataset.jdeny + '/session/join/deny', { method: 'POST', body: JSON.stringify({ phone: b.dataset.phone }) }); toast('Join request denied at table ' + b.dataset.jdeny); refresh(); }
    catch (e) { toast(e.message); }
  }));
}
async function saveLayout(t, fields) {
  try { await api('/api/admin/tables/' + t.code + '/layout', { method: 'PATCH', body: JSON.stringify(fields) }); return true; }
  catch (e) { toast(e.message); return false; }
}
async function saveLayoutGroup(list) {
  try {
    await api('/api/admin/tables/layout-batch', { method: 'PATCH', body: JSON.stringify({ tables: list.map(t => ({ code: t.code, x: t.x, y: t.y })) }) });
    return true;
  } catch (e) { toast(e.message); return false; }
}
function paintFloorSel() {
  const canvas = $('.floorCanvas');
  if (canvas) canvas.querySelectorAll('.floorTable').forEach(c => c.classList.toggle('gsel', floorGroup.includes(c.dataset.ftable)));
  const bar = $('#floorSelBar');
  if (!bar) return;
  bar.classList.toggle('hidden', !floorGroup.length);
  const txt = $('#floorSelTxt');
  if (txt) txt.textContent = floorGroup.length === 1 ? '1 table selected' : floorGroup.length + ' tables selected';
}
function repaintFloorChip(code) {
  const canvas = $('.floorCanvas'); if (!canvas) return;
  const t = ov.tables.find(x => x.code === code); if (!t) return;
  if (!floorAttnMap.size) floorAttnMap = buildAttnMap(ov.tables);
  const chip = canvas.querySelector('[data-ftable="' + code + '"]');
  if (chip) { chip.outerHTML = floorTableHtml(t); wireAttnPills(canvas); }
  const layer = canvas.querySelector('.seat-dots-layer');
  if (layer) layer.outerHTML = seatDotsLayerHTML(ov.tables);
}
/* Editor sheet space (Sam, 2026-11-28): while the table editor
   sheet is open it must never cover the floor. The floor wrap
   gives up a bottom inset exactly as tall as the sheet, so the
   whole canvas stays visible in the space above it; closing or
   collapsing the sheet hands the space back. The sheet can also
   collapse to a slim bar (title plus the handle) for a full peek
   at the floor mid edit. */
let fpCollapsed = false;
let fpPanelCode = '';
let fpFitBound = false;
function fitFloorPanel() {
  if (!fpFitBound) { fpFitBound = true; window.addEventListener('resize', fitFloorPanel); }
  const wrap = $('.floorWrap');
  const panel = $('#floorPanel');
  if (!wrap) return;
  if (!panel || panel.classList.contains('hidden')) { wrap.style.paddingBottom = ''; return; }
  wrap.style.paddingBottom = (panel.offsetHeight + 16) + 'px';
}
function paintFloorPanel() {
  const panel = $('#floorPanel'); if (!panel) return;
  const t = floorSel ? ov.tables.find(x => x.code === floorSel) : null;
  panel.classList.toggle('hidden', !t);
  if (!t) { fpPanelCode = ''; fitFloorPanel(); return; }
  if (fpPanelCode !== t.code) { fpPanelCode = t.code; fpCollapsed = false; }
  panel.classList.toggle('collapsed', fpCollapsed);
  $('#fpCode').textContent = 'Table ' + t.code + ' · ' + t.area;
  panel.querySelectorAll('[data-shape]').forEach(b => b.classList.toggle('on', b.dataset.shape === t.shape));
  const si = $('#floorSeatsInput');
  if (si && document.activeElement !== si) si.value = t.seats;
  const sv = $('#fpSizeVal');
  if (sv) sv.textContent = Math.round(tableSize(t) * 100) + '%';
  const sm = $('#fpSizeMinus'); if (sm) sm.disabled = tableSize(t) <= 0.7;
  const sp = $('#fpSizePlus'); if (sp) sp.disabled = tableSize(t) >= 1.6;
  const sr = $('#fpSizeReset'); if (sr) sr.disabled = tableSize(t) === 1;
  const rv = $('#fpRotVal');
  if (rv) rv.textContent = tableRotation(t) + '°';
  const rr = $('#fpRotateReset'); if (rr) rr.disabled = tableRotation(t) === 0;
  const ni = $('#fpNameInput');
  if (ni && document.activeElement !== ni) ni.value = t.code;
  /* The Delete button's label follows the arm state, so a poll
     rebuild between the two taps cannot leave it lying: armed
     for this table it reads Confirm delete, otherwise it is
     disarmed and reads Delete table again. */
  if (fpDelArm && fpDelArm !== t.code) fpDelArm = '';
  const db = $('#fpDeleteBtn');
  if (db) db.textContent = fpDelArm === t.code ? 'Confirm delete' : 'Delete table';
  fitFloorPanel();
}
/* Dragging on empty floor draws a selection rectangle; every table it
   touches joins floorGroup. Dragging one of those tables then moves the
   whole group together. A plain tap on empty floor clears the group. */
function startFloorRectSelect(canvas, e) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (e.pointerType === 'mouse') e.preventDefault(); // stop text selection while selecting
  floorDragActive = true; // hold the poll off from pointerdown, same as the tile drag; cleared on release
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  let curX = sx, curY = sy;
  let rectEl = null, selecting = false;
  const picked = () => {
    const x1 = Math.min(sx, curX), x2 = Math.max(sx, curX), y1 = Math.min(sy, curY), y2 = Math.max(sy, curY);
    const out = [];
    canvas.querySelectorAll('.floorTable').forEach(chip => {
      const t = ov.tables.find(x => x.code === chip.dataset.ftable); if (!t) return;
      const cx = t.x * rect.width, cy = t.y * rect.height;
      const w = chip.offsetWidth, h = chip.offsetHeight;
      if (cx + w / 2 > x1 && cx - w / 2 < x2 && cy + h / 2 > y1 && cy - h / 2 < y2) out.push(t.code);
    });
    return out;
  };
  /* The selection rectangle repaints at most once per animation
     frame, on the latest pointer position, like the table drag. */
  let selRafId = 0, selLastEv = null;
  const move = ev => {
    selLastEv = ev;
    if (selRafId) return;
    selRafId = requestAnimationFrame(() => {
      selRafId = 0;
      const e2 = selLastEv; if (!e2) return;
      const r2 = canvas.getBoundingClientRect(); // fresh each frame, same reason as the table drag
      curX = e2.clientX - r2.left; curY = e2.clientY - r2.top;
      if (!selecting && Math.hypot(e2.clientX - e.clientX, e2.clientY - e.clientY) < 5) return;
      if (!selecting) {
        selecting = true; floorDragActive = true; floorDragMoved = true;
        rectEl = document.createElement('div');
        rectEl.className = 'floorSelRect';
        canvas.appendChild(rectEl);
      }
      rectEl.style.left = Math.min(sx, curX) + 'px';
      rectEl.style.top = Math.min(sy, curY) + 'px';
      rectEl.style.width = Math.abs(curX - sx) + 'px';
      rectEl.style.height = Math.abs(curY - sy) + 'px';
      floorGroup = picked();
      paintFloorSel();
    });
  };
  const up = () => {
    canvas.removeEventListener('pointermove', move);
    canvas.removeEventListener('pointerup', up);
    canvas.removeEventListener('pointercancel', up);
    if (selRafId) { cancelAnimationFrame(selRafId); selRafId = 0; }
    if (rectEl) rectEl.remove();
    floorDragActive = false;
    if (selecting) {
      paintFloorSel();
    } else {
      floorGroup = []; // a plain tap on empty floor clears the selection
      paintFloorSel();
    }
    setTimeout(() => { floorDragMoved = false; }, 60);
  };
  try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* synthetic events */ }
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
}
function bindFloorDrag(canvas) {
  /* Touch scroll takeover guard (Sam, 2026-11-27): some phone
     browsers ignore touch-action and, once a touch on a tile
     starts moving, claim the gesture for scrolling the floor wrap
     or the page; the pointer sequence then ends in pointercancel
     and the table never moves. While a touch drag on a tile is
     live (floorTouchDrag), this non passive touchmove listener
     refuses the takeover, so the pointermove stream keeps flowing
     to the drag. Touches that start on empty canvas are never
     guarded, so panning and drag select there behave exactly as
     before. */
  if (!canvas.dataset.touchGuard) {
    canvas.dataset.touchGuard = '1';
    canvas.addEventListener('touchmove', e => { if (floorTouchDrag) e.preventDefault(); }, { passive: false });
  }
  canvas.addEventListener('pointerdown', e => {
    /* The attention pill is a button, never a drag handle: if the
       drag logic took pointer capture here, the click would be
       retargeted to the tile and the pill would never open the
       Table Notifications screen (found 2026-11-27). */
    if (e.target.closest('[data-attn-pill]')) return;
    const chip = e.target.closest('[data-ftable]');
    if (!chip) { startFloorRectSelect(canvas, e); return; }
    if (e.pointerType === 'mouse') e.preventDefault(); // stop text selection auto scroll mid drag
    if (e.pointerType === 'touch') floorTouchDrag = true;
    /* Hold the 5 second poll off from the moment a pointer lands
       on a tile, not only once it has moved past the drag
       threshold: a rebuild in between would replace the tile under
       the finger and kill the drag before it starts. The release
       handler clears this again, tap included. */
    floorDragActive = true;
    const code = chip.dataset.ftable;
    const t = ov.tables.find(x => x.code === code); if (!t) return;
    /* Pressing a table that is already in the group drags the whole group.
       Pressing any other table makes it the single selection, as before. */
    let members;
    if (floorGroup.length > 1 && floorGroup.includes(code)) {
      members = floorGroup.map(c => ov.tables.find(x => x.code === c)).filter(Boolean);
      if (!members.length) members = [t];
    } else {
      members = [t];
      floorGroup = [code];
      paintFloorSel();
      if (role === 'admin' || floorEdit) {
        floorSel = code;
        canvas.querySelectorAll('.floorTable').forEach(c => c.classList.toggle('sel', c.dataset.ftable === code));
        paintFloorPanel();
      }
    }
    const startX = e.clientX, startY = e.clientY;
    let dragging = false;
    const starts = members.map(m => ({
      t: m, x: m.x, y: m.y, size: tableSize(m), rot: tableRotation(m),
      chip: canvas.querySelector('[data-ftable="' + m.code + '"]'),
      wrap: canvas.querySelector('[data-dots-for="' + m.code + '"]')
    }));
    /* Smooth dragging (Sam, 2026-11-27): while the pointer moves,
       each dragged tile and its chair wrap are carried by a pixel
       translate added to their existing transform, so the browser
       only composites the move and never relays the floor out, and
       the saved positions and the shared model stay untouched
       until the drop. On release the final spot is written to
       left and top once, the translate comes off, and the layout
       is saved exactly once. */
    let dragDx = 0, dragDy = 0;
    const clampedDelta = () => {
      const rect = canvas.getBoundingClientRect();
      let dx = lastX - startX, dy = lastY - startY;
      /* one shared delta for the whole group, clamped so no member
         leaves the canvas; the group keeps its shape and relative
         positions */
      for (const s of starts) {
        dx = Math.max((0.07 - s.x) * rect.width, Math.min((0.93 - s.x) * rect.width, dx));
        dy = Math.max((0.12 - s.y) * rect.height, Math.min((0.88 - s.y) * rect.height, dy));
      }
      return { dx, dy, rect };
    };
    const paintDrag = () => {
      for (const s of starts) {
        const tf = 'translate(-50%,-50%) translate(' + dragDx + 'px,' + dragDy + 'px) scale(' + s.size + ') rotate(' + s.rot + 'deg)';
        if (s.chip) s.chip.style.transform = tf;
        if (s.wrap) s.wrap.style.transform = tf;
      }
    };
    let rafId = 0, lastX = 0, lastY = 0;
    const move = ev => {
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      if (!dragging) {
        dragging = true; floorDragMoved = true; floorDragActive = true;
        starts.forEach(s => { if (s.chip) s.chip.classList.add('dragging'); if (s.wrap) s.wrap.classList.add('dragging'); });
      }
      lastX = ev.clientX; lastY = ev.clientY;
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const d = clampedDelta();
        dragDx = d.dx; dragDy = d.dy;
        paintDrag();
      });
    };
    const up = ev => {
      chip.removeEventListener('pointermove', move);
      chip.removeEventListener('pointerup', up);
      chip.removeEventListener('pointercancel', up);
      floorTouchDrag = false;
      if (!dragging) floorDragActive = false; // a plain tap: release the poll hold taken at pointerdown
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      if (dragging) {
        if (ev && typeof ev.clientX === 'number') { lastX = ev.clientX; lastY = ev.clientY; }
        const d = clampedDelta();
        floorDragActive = false;
        for (const s of starts) {
          s.t.x = Math.round((s.x + d.dx / d.rect.width) * 1000) / 1000;
          s.t.y = Math.round((s.y + d.dy / d.rect.height) * 1000) / 1000;
          const tf = 'translate(-50%,-50%) scale(' + s.size + ') rotate(' + s.rot + 'deg)';
          if (s.chip) { s.chip.style.left = (s.t.x * 100) + '%'; s.chip.style.top = (s.t.y * 100) + '%'; s.chip.style.transform = tf; s.chip.classList.remove('dragging'); }
          if (s.wrap) { s.wrap.style.left = (s.t.x * 100) + '%'; s.wrap.style.top = (s.t.y * 100) + '%'; s.wrap.style.transform = tf; s.wrap.classList.remove('dragging'); }
        }
        if (starts.length > 1) {
          saveLayoutGroup(starts.map(s => s.t)).then(ok => { if (ok) toast(starts.length + ' tables moved'); refresh(); });
        } else {
          saveLayout(t, { x: t.x, y: t.y }).then(ok => { if (ok) toast(code + ' position saved'); refresh(); });
        }
      }
      setTimeout(() => { floorDragMoved = false; }, 60);
    };
    try { chip.setPointerCapture(e.pointerId); } catch (err) { /* synthetic events */ }
    chip.addEventListener('pointermove', move);
    chip.addEventListener('pointerup', up);
    chip.addEventListener('pointercancel', up);
  });
}
/* One single floor (Sam, 2026-11-27): every table sits on the one
   canvas, no area split. The floor picture is kept on the first
   area record and shown under all the tables. */
function wireAttnPills(root) {
  root.querySelectorAll('[data-attn-pill]').forEach(b => b.addEventListener('click', e => {
    e.stopPropagation();
    openTableNotifs(b.dataset.attnPill);
  }));
}
function rFloor(m) {
  const area = ov.areas[0] || { name: '', floorImage: null };
  const list = ov.tables;
  floorAttnMap = buildAttnMap(list);
  /* Edit floor mode (Sam, 2026-11-27): the kitchen and manager
     floors carry an Edit floor button. Outside edit mode the
     floor is the normal working floor (kitchen read only, manager
     as it is today); inside it, tables drag like the manager
     floor and a tap opens the table's shape and seats editor.
     The owner floor keeps its own always on editor and does not
     use this mode. */
  /* The sidebar Floor Edit entry lands here with edit mode
     already on (Sam, 2026-11-27); the Edit floor button inside
     Floor View does the same from the other direction. */
  if (section === 'flooredit') floorEdit = true;
  if (role === 'admin') floorEdit = false;
  const canDrag = role === 'manager' || role === 'admin' || floorEdit;
  let html = '<div class="floorHead"><h2>Floor View</h2>' +
    ((role === 'kitchen' || role === 'manager')
      ? (floorEdit
        ? '<button class="btn sm" id="btnFloorDone" type="button">Done</button>'
        : '<button class="btn sm ghost" id="btnFloorEdit" type="button">Edit floor</button>')
      : '') + '</div>' + pendingBannerHtml() +
    (floorEdit ? '<div class="floorEditBar"><span>Editing floor. Drag tables to move them, or tap a table to change its shape and seats. Tap Done to go back to the live floor.</span><button class="btn sm" id="btnAddTable" type="button">Add table</button></div>' : '') +
    '<div class="floor-legend">' +
    '<span class="fl-item"><i class="fl-dot lg-eating"></i>Eating</span>' +
    '<span class="fl-item"><i class="fl-dot lg-ordering"></i>Ordering</span>' +
    '<span class="fl-item"><i class="fl-dot lg-bill"></i>Bill</span>' +
    '<span class="fl-item"><i class="fl-dot lg-help"></i>Help</span>' +
    '<span class="fl-item"><i class="fl-tile lg-paid"></i>Paid</span>' +
    '<span class="fl-item"><i class="fl-tile lg-due"></i>Unpaid</span></div>';
  if (role === 'admin') {
    html += '<div class="card"><div class="row" style="border:none; padding:0"><span><b>Floor picture</b>' +
      '<div class="tiny muted">Shown under the tables on every floor screen.</div></span>' +
      '<span><label class="btn sm ghost" for="floorImgInput" style="display:inline-block">Upload picture</label>' +
      '<input type="file" id="floorImgInput" accept="image/*" class="hidden">' +
      (area.floorImage ? ' <button class="btn sm red" id="floorImgRemove">Remove</button>' : '') + '</span></div></div>';
  }
  if (canDrag) {
    html += '<div class="floorSelBar hidden" id="floorSelBar"><span id="floorSelTxt"></span><button class="btn sm ghost" id="floorSelClear" type="button">Clear selection</button></div>' +
      '<div class="tiny muted" style="margin:0 0 8px">Tip: drag on empty floor to select several tables, then drag any of them to move them together.</div>';
  }
  html += '<div class="floorWrap"><div class="floorCanvas' + (canDrag ? ' canDrag' : '') + '" data-canvas="floor">' +
    (area.floorImage ? '<div class="floorBg" style="background-image:url(' + area.floorImage + ')"></div><div class="floorShade"></div>' : '') +
    list.map(floorTableHtml).join('') + seatDotsLayerHTML(list) + '</div>';
  if (role === 'admin' || floorEdit) {
    html += '<div class="floorPanel hidden" id="floorPanel">' +
      '<button class="fpHandle" id="fpCollapse" type="button" aria-label="Show or hide the editor controls"><span class="fpGrip"></span><span class="fpChev"></span></button>' +
      '<div class="fpHead"><b id="fpCode"></b><button class="btn sm ghost" id="fpClose" type="button">Close</button></div>' +
      '<div class="fpBody"><div class="fpGrid">' +
      '<div class="fpRow"><span class="fpLbl">Shape</span><span class="pillSrc" style="margin:0">' +
      '<button data-shape="round" type="button">Round</button><button data-shape="square" type="button">Square</button><button data-shape="rectangle" type="button">Rectangle</button></span></div>' +
      '<div class="fpRow"><span class="fpLbl">Seats</span><input class="field" id="floorSeatsInput" type="number" min="1" max="30" inputmode="numeric" style="margin:0; max-width:110px"></div>' +
      '<div class="fpRow"><span class="fpLbl">Size</span><button class="btn sm ghost" id="fpSizeMinus" type="button">Smaller</button><b id="fpSizeVal" style="min-width:52px; text-align:center">100%</b><button class="btn sm ghost" id="fpSizePlus" type="button">Bigger</button><button class="btn sm ghost" id="fpSizeReset" type="button">Reset size</button></div>' +
      '<div class="fpRow"><span class="fpLbl">Rotate</span><button class="btn sm ghost" id="fpRotateBtn" type="button">Rotate</button><b id="fpRotVal" style="min-width:52px; text-align:center">0°</b><button class="btn sm ghost" id="fpRotateReset" type="button">Reset rotation</button></div>' +
      '<div class="fpRow"><span class="fpLbl">Name</span><input class="field" id="fpNameInput" type="text" maxlength="12" style="margin:0; max-width:130px"><button class="btn sm" id="fpRenameBtn" type="button">Rename</button></div>' +
      '<div class="fpRow"><span class="fpLbl">Table</span><button class="btn sm red" id="fpDeleteBtn" type="button">Delete table</button></div>' +
      '</div>' +
      '<div class="tiny muted fpNote">Shape, seats, size and name save at once and show on every floor screen.</div></div></div>';
  }
  html += '</div>';
  html += '<div class="attn-banner hidden" id="attnBanner"></div>';
  if (selTable) {
    const t = ov.tables.find(x => x.code === selTable);
    if (t) {
      /* Opening a different table always lands on its current
         guests; the freed bills dropdown starts closed. */
      if (panelTablePrev !== selTable) { panelTablePrev = selTable; panelBillDay = ''; panelBills = null; panelBillsTable = null; }
      html += '<div class="card" style="margin-top:14px"><h3>Table ' + t.code + ' · ' + t.area + '</h3>' +
        '<div class="notifList" data-code="' + t.code + '"></div>' +
        (t.members && t.members.length ? '<div class="tiny muted" style="margin:8px 0 2px; font-weight:700">Seated at this table</div>' +
          t.members.map(mb => '<div class="row"><span>' + esc(mb.name) + ' <span class="muted tiny">' + esc(mb.phone) + (mb.orderer ? ' · First guest' : ' · Joined') + '</span></span>' +
            (mb.orderer ? '<span class="chip">Ordering</span>' : '<button class="btn sm ghost" data-remove-member="' + esc(mb.phone) + '">Remove</button>') + '</div>').join('') : '') +
        '<div id="panelBills"></div>' +
        '<div class="actions"><button class="btn sm red" id="btnFree">Free this table</button></div>' +
        '<div id="panelHistory"></div></div>';
    }
  }
  html += '<div class="notifScreen hidden" id="notifScreen"><div class="notifCard">' +
    '<div class="notifScreenHead"><b id="notifTitle">Notifications</b><button class="btn sm ghost" id="notifClose" type="button">Close</button></div>' +
    '<div class="notifList" data-screen="1" data-code="' + (notifTable || '') + '"></div>' +
    '<div class="actions"><button class="btn sm" id="notifOpenTable" type="button">Open table</button></div>' +
    '</div></div>';
  m.innerHTML = html;
  bindPending(m);
  wireAttnPills(m);
  const efb = $('#btnFloorEdit');
  if (efb) efb.addEventListener('click', () => { floorEdit = true; selTable = null; render(); });
  const dfb = $('#btnFloorDone');
  if (dfb) dfb.addEventListener('click', () => { floorEdit = false; floorSel = null; floorGroup = []; if (section === 'flooredit') { section = 'floor'; buildNav(); } render(); });
  /* Add table (Sam, 2026-11-27): the server creates the next
     table in the floor's D series, Round with 4 seats at a free
     spot, and it is a real table everywhere at once. It opens
     selected here so its shape and seats editor is one tap
     away, and it drags like every other table in edit mode. */
  const atb = $('#btnAddTable');
  if (atb) atb.addEventListener('click', async () => {
    try {
      const r = await api('/api/admin/tables', { method: 'POST', body: '{}' });
      floorSel = r.table.code; floorGroup = [r.table.code];
      toast('Table ' + r.table.code + ' added');
      await refresh();
      paintFloorPanel();
    } catch (e) { toast(e.message); }
  });
  paintAttnBanner();
  paintNotifs();
  if (selTable) { if (histTable !== selTable) loadHistory(selTable); else paintHistory(); loadPanelBills(selTable); }
  const nc = $('#notifClose');
  if (nc) nc.addEventListener('click', closeTableNotifs);
  const no = $('#notifOpenTable');
  if (no) no.addEventListener('click', () => { const code = notifTable; closeTableNotifs(); if (code) { selTable = code; if (canDrag) floorGroup = [code]; if (role === 'admin') floorSel = code; render(); } });
  const canvas = m.querySelector('.floorCanvas');
  if (canvas) {
    if (canDrag) bindFloorDrag(canvas);
    canvas.addEventListener('click', e => {
      if (floorDragMoved) return;
      const chip = e.target.closest('[data-ftable]');
      if (!chip) return;
      /* In Edit floor mode a tap opens the table's shape and seats
         editor (the drag binding already selected it on press);
         the working table panel stays closed. */
      if (floorEdit) { floorSel = chip.dataset.ftable; paintFloorPanel(); return; }
      selTable = chip.dataset.ftable;
      if (canDrag) floorGroup = [selTable]; // a tap works on this one table only, setup included; kitchen stays read only
      if (role === 'admin') floorSel = selTable;
      render();
    });
  }
  if (canDrag) {
    paintFloorSel();
    const sc = $('#floorSelClear');
    if (sc) sc.addEventListener('click', () => { floorGroup = []; paintFloorSel(); });
  }
  if (role === 'admin' || floorEdit) {
    paintFloorPanel();
    const panel = $('#floorPanel');
    if (panel) {
      panel.querySelectorAll('[data-shape]').forEach(b => b.addEventListener('click', async () => {
        const t = ov.tables.find(x => x.code === floorSel);
        if (!t || t.shape === b.dataset.shape) return;
        t.shape = b.dataset.shape;
        paintFloorPanel(); repaintFloorChip(t.code);
        if (await saveLayout(t, { shape: t.shape })) toast(t.code + ' is now ' + t.shape);
      }));
      const si = $('#floorSeatsInput');
      if (si) si.addEventListener('change', async () => {
        const t = ov.tables.find(x => x.code === floorSel); if (!t) return;
        const n = parseInt(si.value, 10);
        if (!Number.isFinite(n) || n < 1 || n > 30) { toast('Seats must be between 1 and 30'); si.value = t.seats; return; }
        t.seats = n;
        repaintFloorChip(t.code);
        if (await saveLayout(t, { seats: n })) toast(t.code + ' now seats ' + n);
      });
      const stepSize = async delta => {
        const t = ov.tables.find(x => x.code === floorSel); if (!t) return;
        const next = Math.round((tableSize(t) + delta) * 10) / 10;
        if (next < 0.7 || next > 1.6 || next === tableSize(t)) return;
        t.size = next;
        paintFloorPanel(); repaintFloorChip(t.code);
        if (await saveLayout(t, { size: next })) toast(t.code + ' size is now ' + Math.round(next * 100) + '%');
      };
      const smb = $('#fpSizeMinus');
      if (smb) smb.addEventListener('click', () => stepSize(-0.1));
      const spb = $('#fpSizePlus');
      if (spb) spb.addEventListener('click', () => stepSize(0.1));
      /* Reset size (Sam, 2026-11-28): one tap back to the
         standard 100 percent footprint, through the same layout
         save as the steppers, and offered in the Owner editor
         and in Edit floor mode alike. */
      const srb = $('#fpSizeReset');
      if (srb) srb.addEventListener('click', async () => {
        const t = ov.tables.find(x => x.code === floorSel); if (!t) return;
        if (tableSize(t) === 1) return;
        t.size = 1;
        paintFloorPanel(); repaintFloorChip(t.code);
        if (await saveLayout(t, { size: 1 })) toast(t.code + ' size is back to 100%');
      });
      /* Collapse (Sam, 2026-11-28): the handle at the top of the
         sheet folds it to a slim bar, title only, so the whole
         floor can be seen mid edit; tapping it again expands. */
      const hb = $('#fpCollapse');
      if (hb) hb.addEventListener('click', () => { fpCollapsed = !fpCollapsed; paintFloorPanel(); });
      /* Rotate (Sam, 2026-11-28): each tap of Rotate turns the
         table 10 degrees further; Reset rotation returns it to
         0. Saved through the same layout save as the size, and
         the tile and its chairs turn as one unit. */
      const rob = $('#fpRotateBtn');
      if (rob) rob.addEventListener('click', async () => {
        const t = ov.tables.find(x => x.code === floorSel); if (!t) return;
        const next = (tableRotation(t) + 10) % 360;
        t.rotation = next;
        paintFloorPanel(); repaintFloorChip(t.code);
        if (await saveLayout(t, { rotation: next })) toast(t.code + ' rotated to ' + next + '°');
      });
      const rrb = $('#fpRotateReset');
      if (rrb) rrb.addEventListener('click', async () => {
        const t = ov.tables.find(x => x.code === floorSel); if (!t) return;
        if (tableRotation(t) === 0) return;
        t.rotation = 0;
        paintFloorPanel(); repaintFloorChip(t.code);
        if (await saveLayout(t, { rotation: 0 })) toast(t.code + ' rotation is back to 0°');
      });
      /* Rename (Sam, 2026-11-28): the panel's Name field carries
         the table's code; Rename saves the new one and the table
         stays selected under it. Server errors (a name clash
         above all) land in the toast word for word. */
      const rb = $('#fpRenameBtn');
      if (rb) rb.addEventListener('click', async () => {
        const t = ov.tables.find(x => x.code === floorSel); if (!t) return;
        const ni = $('#fpNameInput');
        const name = ((ni && ni.value) || '').trim();
        if (!name) { toast('Type a name for the table first'); return; }
        if (name === t.code) { toast(t.code + ' is already the name'); return; }
        try {
          const r = await api('/api/admin/tables/' + encodeURIComponent(t.code) + '/name', { method: 'PATCH', body: JSON.stringify({ name }) });
          const old = t.code;
          floorSel = r.table.code; floorGroup = [r.table.code];
          if (selTable === old) selTable = r.table.code;
          toast('Table renamed to ' + r.table.code);
          await refresh();
          paintFloorPanel();
        } catch (e) { toast(e.message); }
      });
      /* Delete table (Sam, 2026-11-28): two taps, Delete then
         Confirm delete, so a stray tap never removes a table.
         The server still has the last word: a table with guests
         seated or money open refuses, and its message shows. */
      const db = $('#fpDeleteBtn');
      if (db) db.addEventListener('click', async () => {
        const t = ov.tables.find(x => x.code === floorSel); if (!t) return;
        if (fpDelArm !== t.code) {
          fpDelArm = t.code;
          db.textContent = 'Confirm delete';
          toast('Tap Confirm delete to remove table ' + t.code);
          return;
        }
        fpDelArm = '';
        try {
          await api('/api/admin/tables/' + encodeURIComponent(t.code), { method: 'DELETE' });
          const gone = t.code;
          floorSel = null; floorGroup = [];
          if (selTable === gone) selTable = null;
          toast('Table ' + gone + ' deleted');
          await refresh();
          paintFloorPanel();
        } catch (e) {
          const b2 = $('#fpDeleteBtn'); if (b2) b2.textContent = 'Delete table';
          toast(e.message);
        }
      });
      const fc = $('#fpClose');
      if (fc) fc.addEventListener('click', () => {
        floorSel = null;
        if (canvas) canvas.querySelectorAll('.floorTable').forEach(c => c.classList.remove('sel'));
        paintFloorPanel();
      });
    }
    const fi = $('#floorImgInput');
    if (fi) fi.addEventListener('change', () => {
      const f = fi.files && fi.files[0]; if (!f) return;
      const rd = new FileReader();
      rd.onload = async () => {
        const url = String(rd.result || '');
        if (url.length > 2600000) { toast('That picture is too large. Pick an image file under about 2.5 MB.'); return; }
        try {
          await api('/api/admin/areas/' + encodeURIComponent(area.name) + '/floor-image', { method: 'POST', body: JSON.stringify({ image: url }) });
          toast('Floor picture saved'); refresh();
        } catch (e) { toast(e.message); }
      };
      rd.readAsDataURL(f);
    });
    const fr = $('#floorImgRemove');
    if (fr) fr.addEventListener('click', async () => {
      try {
        await api('/api/admin/areas/' + encodeURIComponent(area.name) + '/floor-image', { method: 'POST', body: JSON.stringify({ image: null }) });
        toast('Floor picture removed'); refresh();
      } catch (e) { toast(e.message); }
    });
  }
  m.querySelectorAll('[data-remove-member]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/tables/' + selTable + '/session/remove-member', { method: 'POST', body: JSON.stringify({ phone: b.dataset.removeMember }) }); toast('Guest removed from table ' + selTable); refresh(); }
    catch (e) { toast(e.message); }
  }));
  const fb = $('#btnFree');
  if (fb) fb.addEventListener('click', async () => {
    try { await api('/api/tables/' + selTable + '/free', { method: 'POST', body: '{}' }); toast('Table freed'); selTable = null; refresh(); }
    catch (e) { toast(e.message); }
  });
}
/* ---------------- pay in cash, staff side ----------------
   A cash request reaches staff in the Requests list, on the
   floor attention board and in the Table Notifications screen,
   always with the amount due right now, which can have grown
   since the guest asked. Print bill takes the printed bill to
   the table; Mark paid in cash settles exactly the orders in
   the request's scope and closes the request. */
function cashDueNow(r) {
  const t = ov.tables.find(x => x.code === r.table);
  if (!t) return 0;
  /* The amount the team collects: the amount due right now for
     the request's scope, plus the tip the guest chose when they
     asked, exactly as the online total includes the tip. */
  let due;
  if (r.scope === 'table') due = t.due;
  else if (r.scope === 'combined') due = (r.phones || []).reduce((s, ph) => { const p = t.people.find(x => x.phone === ph); return s + (p ? p.due : 0); }, 0);
  else { const p = t.people.find(x => x.phone === r.phone); due = p ? p.due : 0; }
  return due + (r.tip || 0);
}
function cashScopeLabel(r) {
  return r.scope === 'table' ? 'Whole table bill' : r.scope === 'combined' ? 'Combined bill' : 'Their own bill';
}
function printCashBill(id) {
  const r = ov.requests.find(x => x.id === id);
  if (!r) return;
  const t = ov.tables.find(x => x.code === r.table);
  if (r.scope === 'combined') {
    const people = (r.phones || []).map(ph => (t && t.people.find(p => p.phone === ph)) || { phone: ph, name: r.name });
    printCombinedBill(r.table, people);
    return;
  }
  const person = r.scope === 'table' ? null : ((t && t.people.find(p => p.phone === r.phone)) || { phone: r.phone, name: r.name });
  printBill(r.table, person);
}
/* Accept a cash payment right in the floor table view (Sam,
   2026-11-27): the counter sends someone to collect a Pay Cash
   payment, and Kitchen and Counter staff accept it here, per
   guest or for the whole table, whether or not the guest raised
   a cash request first. */
async function acceptCashFromTableView(phone) {
  try {
    const r = await api('/api/staff/accept-cash', { method: 'POST', body: JSON.stringify({ table: selTable, phone: phone || undefined }) });
    toast(r.count ? 'Cash payment accepted · ' + money(r.amount) : 'Nothing was due at this table.');
    panelBills = null; panelBillsTable = null;
    refresh();
  } catch (e) { toast(e.message); }
}
async function markCashPaid(id) {
  try {
    const r = await api('/api/cash-requests/' + id + '/mark-paid', { method: 'POST', body: '{}' });
    toast(r.alreadyPaid ? 'That bill was already paid. Cash request closed.' : 'Paid in cash · ' + money(r.amount));
    refresh();
  } catch (e) { toast(e.message); }
}
function cashRequestCard(r) {
  return '<div class="card"><div class="row" style="padding:0; border:none"><span><b>Cash payment</b> · Table ' + r.table + '</span><span class="muted small">' + timeAgo(r.createdAt) + '</span></div>' +
    '<div class="small muted">' + esc(r.name || 'Guest') + ' · ' + cashScopeLabel(r) + ' · ' + money(cashDueNow(r)) + ' due now' + (r.tip ? ' · includes tip ' + money(r.tip) : '') + '</div>' +
    '<div class="actions"><button class="btn sm ghost" data-cash-print="' + r.id + '">Print bill</button><button class="btn sm" data-cash-paid="' + r.id + '">Mark paid in cash</button></div></div>';
}
function rRequests(m) {
  m.innerHTML = '<h2>Requests</h2>' + (ov.requests.length ? ov.requests.map(r =>
    r.type === 'Cash payment' ? cashRequestCard(r) :
    '<div class="card"><div class="row" style="padding:0; border:none"><span><b>' + esc(r.type) + '</b> · Table ' + r.table + '</span><span class="muted small">' + timeAgo(r.createdAt) + '</span></div>' +
    '<div class="small muted">' + esc(r.name || 'Guest') + '</div>' +
    '<div class="actions"><button class="btn sm" data-done="' + r.id + '">Done</button></div></div>').join('')
    : '<div class="card muted">No open requests. Guest requests for water, the waiter, the bill and more land here.</div>');
  m.querySelectorAll('[data-done]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/requests/' + b.dataset.done + '/done', { method: 'PATCH', body: '{}' }); toast('Request cleared'); refresh(); }
    catch (e) { toast(e.message); }
  }));
  m.querySelectorAll('[data-cash-print]').forEach(b => b.addEventListener('click', () => printCashBill(b.dataset.cashPrint)));
  m.querySelectorAll('[data-cash-paid]').forEach(b => b.addEventListener('click', () => markCashPaid(b.dataset.cashPaid)));
}
function rMessages(m) {
  if (!openThread) {
    m.innerHTML = '<h2>Messages</h2>' + (ov.threads.length ? ov.threads.map(t =>
      '<div class="card threadRow" data-thread="' + t.table + '|' + t.phone + '"><div class="row" style="padding:0; border:none"><span><b>Table ' + t.table + '</b> · ' + esc(t.name) + '</span>' +
      (t.unread ? '<span class="unreadDot">' + t.unread + ' new</span>' : '<span class="muted tiny">' + timeAgo(t.last.createdAt) + '</span>') + '</div>' +
      '<div class="small muted">' + esc(t.last.text) + '</div></div>').join('')
      : '<div class="card muted">No chats yet. When a guest messages from their table page, the thread shows here.</div>');
    m.querySelectorAll('[data-thread]').forEach(c => c.addEventListener('click', async () => {
      const parts = c.dataset.thread.split('|');
      openThread = { table: parts[0], phone: parts[1] };
      await api('/api/staff/read', { method: 'POST', body: JSON.stringify(openThread) });
      refresh();
    }));
    return;
  }
  m.innerHTML = '<h2>Table ' + openThread.table + ' chat</h2><div class="card"><div class="chatBox" id="threadBox"></div>' +
    '<div style="display:flex; gap:8px"><input class="field" id="replyText" placeholder="Reply to the guest" style="margin:0"><button class="btn" id="btnReply">Send</button></div>' +
    '<div style="margin-top:10px"><button class="btn sm ghost" id="btnBackThreads">Back to all chats</button></div></div>';
  loadThread();
  $('#btnReply').addEventListener('click', sendReply);
  $('#replyText').addEventListener('keydown', e => { if (e.key === 'Enter') sendReply(); });
  $('#btnBackThreads').addEventListener('click', () => { openThread = null; render(); });
}
async function loadThread() {
  const r = await api('/api/messages?table=' + encodeURIComponent(openThread.table) + '&phone=' + encodeURIComponent(openThread.phone));
  const box = $('#threadBox'); if (!box) return;
  box.innerHTML = r.messages.map(x => '<div class="msg ' + (x.from === 'staff' ? 'me' : 'them') + '"><span class="who">' + (x.from === 'staff' ? 'Cafe team' : esc(x.name)) + '</span>' + esc(x.text) + '</div>').join('');
  box.scrollTop = box.scrollHeight;
}
async function sendReply() {
  const text = $('#replyText').value.trim(); if (!text) return;
  try {
    await api('/api/messages', { method: 'POST', body: JSON.stringify({ table: openThread.table, phone: openThread.phone, text }) });
    $('#replyText').value = ''; loadThread(); refresh(true);
  } catch (e) { toast(e.message); }
}
/* Sold Data date picker (Sam, 2026-11-27): a dropdown of the
   days that have sold data, newest first, Today by default.
   Picking a past date swaps the whole screen to that day: the
   heading names it, the totals are its own, and the cards are
   that day's paid orders in the same format. The seeded history
   now spans about 60 days, so the picker covers about 2 months,
   the same history the Monthly Profit Report and the table
   history read. */
async function loadSoldDay(day) {
  try { const r = await api('/api/staff/sold-orders?day=' + encodeURIComponent(day)); soldPast = { day, orders: r.orders, total: r.total }; }
  catch (e) { soldPast = { day, orders: [], total: 0 }; }
  if (section === 'sold') render();
}
function rSold(m) {
  const tk = todayKey();
  const days = (ov.soldDays || []).slice();
  if (!days.some(d => d.day === tk)) days.unshift({ day: tk, total: 0, count: 0 });
  const sel = soldDay && days.some(d => d.day === soldDay) ? soldDay : tk;
  const isToday = sel === tk;
  let list = null, total = 0;
  if (isToday) { list = ov.soldToday; total = ov.soldTotal; }
  else if (soldPast && soldPast.day === sel) { list = soldPast.orders; total = soldPast.total; }
  else loadSoldDay(sel);
  m.innerHTML = '<h2>Sold Data · ' + (isToday ? 'Today' : histDayLabel(sel)) + '</h2>' +
    '<div class="card"><label class="lbl">Date</label><select class="field" id="soldDaySel" style="margin:0">' +
    days.map(d => '<option value="' + d.day + '"' + (d.day === sel ? ' selected' : '') + '>' + (d.day === tk ? 'Today · ' : '') + histDayLabel(d.day) + ' · ' + money(d.total) + '</option>').join('') + '</select></div>' +
    (list === null ? '<div class="card muted">Loading that day.</div>' :
      '<div class="card"><div class="row"><span>Total sold ' + (isToday ? 'today' : 'that day') + '</span><b style="font-size:17px">' + money(total) + '</b></div>' +
      '<div class="row"><span>Paid orders</span><b>' + list.length + '</b></div></div>' +
      (list.length ? list.slice().sort((a, b) => b.createdAt - a.createdAt).map(o => orderCard(o, false)).join('') : '<div class="card muted">Nothing was paid on this date.</div>'));
  const s = $('#soldDaySel');
  if (s) s.addEventListener('change', () => { soldDay = s.value === tk ? null : s.value; if (soldDay && (!soldPast || soldPast.day !== soldDay)) loadSoldDay(soldDay); render(); });
}
/* Menu On Off search (Sam, 2026-11-27): a search box at the top
   filters dishes by name as staff type; category cards with no
   match fold away, toggles keep working while filtered, and
   clearing the search restores the full list. */
function rMenu(m) {
  const cats = {};
  for (const d of ov.menu) (cats[d.category] = cats[d.category] || []).push(d);
  m.innerHTML = '<h2>Menu On Off</h2>' +
    '<input class="field" id="menuSearch" type="search" placeholder="Search dishes" autocomplete="off">' +
    Object.entries(cats).map(([cat, items]) =>
    '<div class="card" data-menucat><h3>' + esc(cat) + '</h3>' + items.map(d =>
      '<div class="row" data-dishrow data-name="' + esc(d.name.toLowerCase()) + '"><span>' + esc(d.name) + ' <span class="muted">· ' + money(d.price) + '</span></span>' +
      '<label class="switch"><input type="checkbox" data-toggle="' + d.id + '"' + (d.available ? ' checked' : '') + '><span class="tr"></span></label></div>').join('') + '</div>').join('');
  m.querySelectorAll('[data-toggle]').forEach(t => t.addEventListener('change', async () => {
    try { await api('/api/staff/menu/' + t.dataset.toggle + '/toggle', { method: 'PATCH', body: '{}' }); toast('Menu updated'); refresh(true); }
    catch (e) { toast(e.message); }
  }));
  const si = $('#menuSearch');
  if (si) {
    si.value = menuQuery;
    const apply = () => {
      const q = menuQuery.trim().toLowerCase();
      m.querySelectorAll('[data-menucat]').forEach(card => {
        let any = false;
        card.querySelectorAll('[data-dishrow]').forEach(r => { const show = !q || (r.dataset.name || '').includes(q); r.style.display = show ? '' : 'none'; if (show) any = true; });
        card.style.display = any ? '' : 'none';
      });
    };
    si.addEventListener('input', () => { menuQuery = si.value; apply(); });
    apply();
  }
}
function itemPicker(prefix, store) {
  const cats = {};
  for (const d of ov.menu) if (d.available) (cats[d.category] = cats[d.category] || []).push(d);
  return Object.entries(cats).map(([cat, items]) => '<div data-pickcat><div class="tiny muted" style="margin:8px 0 2px; font-weight:700">' + esc(cat) + '</div>' +
    items.map(d => '<div class="row" data-pickrow data-name="' + esc(d.name.toLowerCase()) + '"><span>' + esc(d.name) + ' <span class="muted">· ' + money(d.price) + '</span></span>' +
      '<span><button class="btn sm ghost" data-pick="' + prefix + '|' + d.id + '|-1">−</button> <b id="' + prefix + '_' + d.id + '">' + (store[d.id] || 0) + '</b> <button class="btn sm ghost" data-pick="' + prefix + '|' + d.id + '|1">+</button></span></div>').join('') + '</div>').join('');
}
function bindPicker(m, prefix, store) {
  m.querySelectorAll('[data-pick]').forEach(b => b.addEventListener('click', () => {
    const parts = b.dataset.pick.split('|');
    store[parts[1]] = Math.max(0, (store[parts[1]] || 0) + (+parts[2]));
    const el = document.getElementById(prefix + '_' + parts[1]); if (el) el.textContent = store[parts[1]];
  }));
}
/* Dish search for the pickers: rows hide in place, so the
   steppers and their counts survive filtering untouched, and
   clearing the box brings the whole list back. */
function wirePickerSearch(input, root) {
  if (!input || !root) return;
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    root.querySelectorAll('[data-pickcat]').forEach(cat => {
      let any = false;
      cat.querySelectorAll('[data-pickrow]').forEach(r => { const show = !q || (r.dataset.name || '').includes(q); r.style.display = show ? '' : 'none'; if (show) any = true; });
      cat.style.display = any ? '' : 'none';
    });
  });
  if (input.value) input.dispatchEvent(new Event('input'));
}
/* Manual Order (Sam, 2026-11-27): search the dishes, pick who
   the order is for. A guest already seated at the table asks
   nothing else and the order lands on their bill. A new guest
   gives a name and a 10 digit mobile and confirms with a
   WhatsApp OTP: the code is sent to the guest number, and while
   WhatsApp is not connected the screen says so plainly and
   shows the code here for testing. Form values live in manForm
   so a poll rebuild never wipes a half filled step. */
let manOtpSentAt = 0;
function snapManForm() {
  const g = id => { const el = document.getElementById(id); return el ? el.value : null; };
  const n = g('manNewName'); if (n !== null) manForm.name = n;
  const p = g('manNewPhone'); if (p !== null) manForm.phone = p;
  const o = g('manOtp'); if (o !== null) manForm.otp = o;
  const t = g('manNote'); if (t !== null) manForm.note = t;
  const s = g('manSearch'); if (s !== null) manForm.search = s;
}
function manResendLabel() {
  const b = $('#btnManOtp');
  if (!b) return;
  if (!manOtpSentAt) { b.disabled = false; b.textContent = 'Send code on WhatsApp'; return; }
  const left = Math.ceil((60000 - (Date.now() - manOtpSentAt)) / 1000);
  if (left > 0) { b.disabled = true; b.textContent = 'Resend code in ' + left + 's'; }
  else { b.disabled = false; b.textContent = 'Resend code on WhatsApp'; }
}
setInterval(manResendLabel, 1000);
function rManual(m) {
  snapManForm();
  if (!manTable || !ov.tables.some(t => t.code === manTable)) manTable = ov.tables.length ? ov.tables[0].code : '';
  const t = ov.tables.find(x => x.code === manTable);
  const members = t ? (t.members || []) : [];
  /* Until staff pick a guest themselves, the picker rests on
     the first seated guest, the common case; New guest is one
     tap away in the same list. */
  if (!manGuestDirty) manGuest = members.length ? members[0].phone : '__new';
  else if (manGuest !== '__new' && !members.some(mb => mb.phone === manGuest)) manGuest = members.length ? members[0].phone : '__new';
  if (!members.length) manGuest = '__new';
  const isNew = manGuest === '__new';
  m.innerHTML = '<h2>Manual Order</h2><div class="card"><label class="lbl">Table</label>' +
    '<select class="field" id="manTable">' + ov.tables.map(x => '<option' + (x.code === manTable ? ' selected' : '') + '>' + x.code + '</option>').join('') + '</select>' +
    '<label class="lbl">Guest</label>' +
    '<select class="field" id="manGuest">' +
    members.map(mb => '<option value="' + esc(mb.phone) + '"' + (manGuest === mb.phone ? ' selected' : '') + '>' + esc(mb.name) + ' · ' + esc(mb.phone) + (mb.orderer ? ' · First guest' : '') + '</option>').join('') +
    '<option value="__new"' + (isNew ? ' selected' : '') + '>New guest</option></select>' +
    (isNew ? '<div id="manNewWrap"><label class="lbl">Guest name</label><input class="field" id="manNewName" placeholder="Guest name" autocomplete="off">' +
      '<label class="lbl">Mobile number</label><input class="field" id="manNewPhone" type="tel" inputmode="numeric" maxlength="10" placeholder="10 digit mobile number" autocomplete="off">' +
      '<div class="actions" style="margin:8px 0"><button class="btn sm ghost" id="btnManOtp" type="button">Send code on WhatsApp</button></div>' +
      '<div class="tiny" id="manOtpHint">' + (manOtpHint ? esc(manOtpHint) : 'Send the code, then type the 6 digit code the guest reads out. The code stays good for 5 minutes.') + '</div>' +
      '<label class="lbl">WhatsApp code</label><input class="field" id="manOtp" inputmode="numeric" maxlength="6" placeholder="6 digit code" autocomplete="off"></div>' : '') +
    '<label class="lbl" style="margin-top:10px; display:block">Search dishes</label><input class="field" id="manSearch" type="search" placeholder="Search dishes" autocomplete="off">' +
    '<div id="manPicker">' + itemPicker('man', manItems) + '</div>' +
    '<label class="lbl" style="margin-top:10px; display:block">Note for the kitchen</label><input class="field" id="manNote" placeholder="Optional">' +
    '<button class="btn" id="btnManual" style="width:100%">Send to kitchen</button></div>';
  bindPicker(m, 'man', manItems);
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
  setVal('manNewName', manForm.name); setVal('manNewPhone', manForm.phone); setVal('manOtp', manForm.otp);
  setVal('manNote', manForm.note); setVal('manSearch', manForm.search);
  wirePickerSearch($('#manSearch'), $('#manPicker'));
  manResendLabel();
  $('#manTable').addEventListener('change', e => { manTable = e.target.value; manGuestDirty = false; manOtpHint = ''; manOtpSentFor = ''; manOtpSentAt = 0; manForm.otp = ''; render(); });
  const gs = $('#manGuest');
  if (gs) gs.addEventListener('change', e => { manGuest = e.target.value; manGuestDirty = true; render(); });
  const ob = $('#btnManOtp');
  if (ob) ob.addEventListener('click', async () => {
    snapManForm();
    const name = manForm.name.trim();
    const phone = manForm.phone.replace(/\D/g, '').slice(-10);
    if (!name) { toast('Add the guest name first'); return; }
    if (phone.length !== 10) { toast('Add a 10 digit mobile number'); return; }
    try {
      const r = await api('/api/manual-order/otp', { method: 'POST', body: JSON.stringify({ table: manTable, name, phone }) });
      manOtpSentFor = phone; manOtpSentAt = Date.now(); manForm.otp = '';
      manOtpHint = r.demoMode
        ? 'WhatsApp is not connected yet, so no message was sent. For testing, the code for ' + name + ' is ' + r.demoOtp + '. Read it to the guest and type it below.'
        : 'A 6 digit code has been sent on WhatsApp to ' + phone + '. Type the code the guest reads out. It stays good for 5 minutes.';
      const h = $('#manOtpHint'); if (h) h.textContent = manOtpHint;
      const oi = $('#manOtp'); if (oi) oi.value = '';
      manResendLabel();
      toast(r.demoMode ? 'Demo code ready on this screen' : 'Code sent on WhatsApp');
    } catch (e) { toast(e.message); }
  });
  $('#btnManual').addEventListener('click', async () => {
    snapManForm();
    const items = Object.entries(manItems).filter(([, q]) => q > 0).map(([id, qty]) => ({ id, qty }));
    if (!items.length) { toast('Add at least one item'); return; }
    const body = { table: manTable, items, note: manForm.note };
    let whoName = '';
    if (!isNew) { body.guestPhone = manGuest; const mb = members.find(x => x.phone === manGuest); whoName = mb ? mb.name : 'the guest'; }
    else {
      const name = manForm.name.trim();
      const phone = manForm.phone.replace(/\D/g, '').slice(-10);
      const otp = manForm.otp.trim();
      if (!name) { toast('Add the guest name'); return; }
      if (phone.length !== 10) { toast('Add a 10 digit mobile number'); return; }
      if (manOtpSentFor !== phone || !manOtpSentAt) { toast('Send the WhatsApp code first'); return; }
      if (!otp) { toast('Type the 6 digit code'); return; }
      body.newGuest = { name, phone }; body.otp = otp; whoName = name;
    }
    try {
      await api('/api/manual-order', { method: 'POST', body: JSON.stringify(body) });
      manItems = {}; manOtpHint = ''; manOtpSentFor = ''; manOtpSentAt = 0;
      manForm = { name: '', phone: '', otp: '', note: '', search: '' };
      toast('Order placed for ' + whoName + ' at table ' + manTable);
      section = 'orders'; buildNav(); refresh();
    } catch (e) { toast(e.message); }
  });
}
function rBills(m) {
  /* Tables with money due, plus any table whose bill is fully
     paid, so a settled bill can still be printed or sent on
     WhatsApp from here. The people listed are today's people,
     most recent first (Sam, 2026-11-27): this is a working
     service screen, so yesterday's settled guests do not crowd
     it; their bills live in the floor panel's date dropdown and
     History. A guest with an open request or an unpaid bill is a
     live guest and stays listed while their session is active. */
  const billTables = ov.tables.filter(t => t.due > 0 || t.todayPeople.some(p => p.bill > 0));
  m.innerHTML = '<h2>Bill Request</h2>' + (billTables.length ? billTables.map(t =>
    '<div class="card"><h3>Table ' + t.code + ' · ' + (t.due > 0 ? money(t.due) + ' due' : 'Settled') + '</h3>' +
    t.todayPeople.filter(p => p.bill > 0).map(p => '<div class="row"><span>' + esc(p.name) + '</span><span>' + (p.due > 0 ? '<b>' + money(p.due) + '</b> ' : '<span class="muted">Settled</span> ') + '<button class="btn sm ghost" data-print="' + t.code + '|' + p.phone + '">Print bill</button>' + (p.due === 0 ? ' <button class="btn sm ghost" data-wa="' + t.code + '|' + esc(p.phone) + '">WhatsApp bill</button>' : '') + '</span></div>').join('') +
    (t.todayPeople.filter(p => p.bill > 0).length >= 2 ? '<p class="pay-note" style="margin-top:8px">Combine bills for: ' + t.todayPeople.filter(p => p.bill > 0).map(p => '<label class="cbLbl"><input type="checkbox" class="cbPerson" data-phone="' + esc(p.phone) + '" checked> ' + esc(firstNameOf(p.name)) + '</label>').join(' ') + '</p>' : '') +
    '<div class="actions">' + (t.todayPeople.filter(p => p.bill > 0).length >= 2 ? '<button class="btn sm" data-print-combined="' + t.code + '">Print combined bill</button>' : '') +
    '<button class="btn sm ghost" data-print="' + t.code + '|">Print whole table bill</button>' +
    (t.due === 0 && t.orderer ? '<button class="btn sm ghost" data-wa-table="' + t.code + '">WhatsApp whole table bill</button>' : '') + '</div></div>').join('')
    : '<div class="card muted">No table has a bill right now.</div>');
  m.querySelectorAll('[data-print]').forEach(b => b.addEventListener('click', () => {
    const parts = b.dataset.print.split('|');
    const t = ov.tables.find(x => x.code === parts[0]);
    printBill(parts[0], parts[1] ? t.people.find(p => p.phone === parts[1]) : null);
  }));
  m.querySelectorAll('[data-wa]').forEach(b => b.addEventListener('click', () => {
    const parts = b.dataset.wa.split('|');
    const t = ov.tables.find(x => x.code === parts[0]);
    const person = t ? t.people.find(p => p.phone === parts[1]) : null;
    if (person) openWhatsAppBill(parts[0], person);
  }));
  m.querySelectorAll('[data-wa-table]').forEach(b => b.addEventListener('click', () => {
    const t = ov.tables.find(x => x.code === b.dataset.waTable);
    if (t) openWhatsAppBill(b.dataset.waTable, null, t.orderer);
  }));
  wireCombined(m);
}
function rPlatform(m) {
  const sources = ['Phone', 'Swiggy', 'Zomato', 'Website', 'Other'];
  m.innerHTML = '<h2>Platform Order</h2><div class="card">' +
    '<div class="small muted">For orders that come from outside the tables. They go straight to the kitchen and are never added to any table bill.</div>' +
    '<div class="pillSrc">' + sources.map(s => '<button data-src="' + s + '"' + (s === platSource ? ' class="on"' : '') + '>' + s + '</button>').join('') + '</div>' +
    '<label class="lbl">Customer name</label><input class="field" id="platName" placeholder="Name on the platform order">' +
    itemPicker('plat', platItems) +
    '<label class="lbl" style="margin-top:10px; display:block">Packaging amount in rupees</label><input class="field" id="platPack" type="number" min="0" value="0">' +
    '<label class="lbl">Note for the kitchen</label><input class="field" id="platNote" placeholder="For example, no onion, extra spicy">' +
    '<button class="btn" id="btnPlat" style="width:100%">Send to kitchen</button></div>';
  m.querySelectorAll('[data-src]').forEach(b => b.addEventListener('click', () => { platSource = b.dataset.src; render(); }));
  bindPicker(m, 'plat', platItems);
  $('#btnPlat').addEventListener('click', async () => {
    const items = Object.entries(platItems).filter(([, q]) => q > 0).map(([id, qty]) => ({ id, qty }));
    if (!items.length) { toast('Add at least one item'); return; }
    try {
      await api('/api/platform-order', { method: 'POST', body: JSON.stringify({ source: platSource, customerName: $('#platName').value, items, packaging: +$('#platPack').value || 0, note: $('#platNote').value }) });
      platItems = {}; toast(platSource + ' order sent to the kitchen'); section = 'orders'; buildNav(); refresh();
    } catch (e) { toast(e.message); }
  });
}
function rBlocked(m) {
  m.innerHTML = '<h2>Blocked Numbers</h2><div class="card">' +
    (ov.blocked.length ? ov.blocked.map(p => '<div class="row"><span>' + esc(p) + '</span><button class="btn sm ghost" data-unblock="' + esc(p) + '">Unblock</button></div>').join('') : '<div class="muted">No numbers blocked.</div>') +
    '<label class="lbl" style="margin-top:12px; display:block">Block a number</label>' +
    '<div style="display:flex; gap:8px"><input class="field" id="blockPhone" placeholder="10 digit number" style="margin:0"><button class="btn" id="btnBlock">Block</button></div>' +
    '<div class="tiny muted" style="margin-top:8px">A blocked number cannot log in or order at any table.</div></div>';
  $('#btnBlock').addEventListener('click', async () => {
    try { await api('/api/blocked', { method: 'POST', body: JSON.stringify({ phone: $('#blockPhone').value.replace(/\D/g, '').slice(-10) }) }); toast('Number blocked'); refresh(); }
    catch (e) { toast(e.message); }
  });
  m.querySelectorAll('[data-unblock]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/blocked', { method: 'DELETE', body: JSON.stringify({ phone: b.dataset.unblock }) }); toast('Number unblocked'); refresh(); }
    catch (e) { toast(e.message); }
  }));
}

/* ---------------- admin ---------------- */
async function loadDash() { dash = await api('/api/admin/dashboard'); }
/* Records the signature of the data an Owner view was just
   painted from, so the poll guard in refresh() can tell a
   genuinely unchanged view (leave it alone) from a changed one,
   including on the first poll after login or a section switch,
   where the paint came from a direct render() call. The
   signature is built from exactly the payloads refresh() signs,
   read from the same globals at paint time. */
function noteOwnerPaint(invData) {
  if (role !== 'admin') return;
  lastOwnerSig = section + '|' + JSON.stringify(ov) + '|' + (dash ? JSON.stringify(dash) : '') + '|' + (invData ? JSON.stringify(invData) : '');
}
/* Top 5 dishes card (Sam, 2026-11-28): the three windows
   arrive inside the one dashboard payload, so switching only
   repaints the list inside this card, no refetch and no full
   dashboard render. topWin is module state, so when a data
   change makes the poll repaint the dashboard, the repaint
   reads the same variable and the picked window stays. */
function topDishRows() {
  const list = topWin === 'week' ? dash.topDishesWeek : topWin === 'month' ? dash.topDishesMonth : dash.topDishes;
  return (list || []).map((d, i) => '<div class="row"><span>' + (i + 1) + '. ' + esc(d.name) + '</span><b>' + d.qty + ' sold</b></div>').join('');
}
function paintTopDishes() {
  const box = $('#topDishList'); if (!box) return;
  box.innerHTML = topDishRows();
  document.querySelectorAll('[data-topwin]').forEach(b => b.classList.toggle('on', b.dataset.topwin === topWin));
}
async function rDashboard(m) {
  /* A data driven repaint keeps the painted dashboard on screen
     while the fresh payload loads, instead of flashing Loading. */
  if (!m.querySelector('.statGrid')) m.innerHTML = '<h2>Dashboard</h2><div class="muted">Loading</div>';
  await loadDash();
  if (!repAnchor) repAnchor = dash.today;
  m.innerHTML = '<h2>Dashboard</h2>' +
    '<div class="statGrid">' +
    '<div class="stat"><div class="cap">Sales today</div><div class="num">' + money(dash.salesToday) + '</div></div>' +
    '<div class="stat"><div class="cap">Orders today</div><div class="num">' + dash.ordersToday + '</div></div>' +
    '<div class="stat"><div class="cap">Average bill</div><div class="num">' + money(dash.avgBill) + '</div></div>' +
    '<div class="stat"><div class="cap">Live tables</div><div class="num">' + dash.liveTables + '</div></div></div>' +
    '<div class="card" style="margin-top:12px"><h3>Period report</h3><div id="repExplorer"><div class="muted">Loading</div></div></div>' +
    '<div class="card"><div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap"><h3 style="margin:0">Top 5 dishes</h3>' +
    '<span class="pillSrc" style="margin:0">' + [['all', 'All time'], ['week', 'Week'], ['month', 'Month']].map(([id, label]) => '<button type="button" data-topwin="' + id + '"' + (topWin === id ? ' class="on"' : '') + '>' + label + '</button>').join('') + '</span></div>' +
    '<div id="topDishList">' + topDishRows() + '</div></div>' +
    '<div class="card"><h3>Live orders feed</h3>' + dash.liveFeed.map(o =>
      '<div class="row"><span>' + (o.platform ? esc(o.source) + ' · ' + esc(o.customerName) : 'Table ' + o.table + ' · ' + esc(o.guestName)) + '</span><span class="muted small">' + o.status + ' · ' + money(orderGrand(o)) + '</span></div>').join('') + '</div>' +
    (dash.reviews.length ? '<div class="card"><h3>Guest reviews</h3>' + dash.reviews.slice().reverse().map(r => '<div class="row"><span>' + esc(r.name) + ' · ' + '★'.repeat(r.stars) + '</span><span class="muted small">' + esc(r.text) + '</span></div>').join('') + '</div>' : '');
  m.querySelectorAll('[data-topwin]').forEach(b => b.addEventListener('click', () => { topWin = b.dataset.topwin; paintTopDishes(); }));
  noteOwnerPaint();
  paintReport();
}
/* ---------------- owner period report explorer ----------------
   Day, Week, Month and Year views over the same orders and
   expenses the rest of the dashboard reads. The anchor is one
   day key; each mode derives its own period from it, so
   stepping or switching modes never loses the place. A period
   that is still running shows its sales only, per Sam's
   present period rule; the server decides and sends expenses
   and profit as null. The Day view is the exception: one day
   always reports in full, sales, orders, inventory used,
   salary cost and profit, because the day figures are known
   as they happen. */
function shiftDayKey(k, days) {
  const d = new Date(k + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
async function paintReport() {
  const box = $('#repExplorer'); if (!box) return;
  const anchor = repMode === 'week' || repMode === 'day' ? repAnchor : repMode === 'month' ? repAnchor.slice(0, 7) : repAnchor.slice(0, 4);
  let r;
  try { r = await api(repMode === 'day'
      ? '/api/owner/report?mode=day&date=' + encodeURIComponent(repAnchor)
      : '/api/owner/report?mode=' + repMode + '&anchor=' + encodeURIComponent(anchor)); }
  catch (e) { box.innerHTML = '<div class="muted">' + esc(e.message) + '</div>'; return; }
  repData = r;
  let html = '<span class="pillSrc">' + [['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year']].map(([id, label]) =>
    '<button type="button" data-repmode="' + id + '"' + (repMode === id ? ' class="on"' : '') + '>' + label + '</button>').join('') + '</span>';
  if (repMode === 'day') {
    html += '<div class="repCtl"><button class="btn sm ghost" id="repDayPrev" type="button">Previous</button>' +
      '<input class="field" type="date" id="repDay" value="' + repAnchor + '"' + (dash && dash.today ? ' max="' + dash.today + '"' : '') + ' style="margin:0; max-width:170px">' +
      '<button class="btn sm ghost" id="repDayNext" type="button">Next</button></div>' +
      '<div class="small muted" style="margin:0 0 6px">' + histDayLabel(repAnchor) + (dash && repAnchor === dash.today ? ' · Today' : '') + '</div>';
  } else if (repMode === 'week') {
    html += '<div class="repCtl"><button class="btn sm ghost" id="repPrev" type="button">Previous</button>' +
      '<input class="field" type="date" id="repDate" value="' + repAnchor + '" style="margin:0; max-width:170px">' +
      '<button class="btn sm ghost" id="repNext" type="button">Next</button></div>' +
      '<div class="small muted" style="margin:0 0 6px">' + histDayLabel(r.series[0].day) + ' to ' + histDayLabel(r.series[6].day) + '</div>';
  } else if (repMode === 'month') {
    html += '<div class="repCtl"><input class="field" type="month" id="repMonth" value="' + repAnchor.slice(0, 7) + '" style="margin:0; max-width:190px"></div>';
  } else {
    html += '<div class="repCtl"><input class="field" type="number" id="repYear" min="2000" max="2100" step="1" value="' + repAnchor.slice(0, 4) + '" style="margin:0; max-width:120px"></div>';
  }
  if (repMode === 'day') {
    /* One day in full: the totals first, then every employee
       with their one day salary, counted only when they were
       present that day. A person on leave shows no deduction,
       which is exactly why the day profit above is higher. */
    html += '<div style="margin-top:10px">' +
      '<div class="row"><span>Sales</span><b>' + money(r.sales) + '</b></div>' +
      '<div class="row"><span>Orders</span><b>' + r.orders + '</b></div>' +
      '<div class="row"><span>Inventory used</span><b>' + money(r.inventoryUsed) + '</b></div>' +
      '<div class="row"><span>Salary cost</span><b>' + money(r.salaryCost) + '</b></div>' +
      '<div class="row"><span>Profit</span><b style="color:' + (r.profit >= 0 ? 'var(--green2)' : 'var(--red)') + '">' + money(r.profit) + '</b></div></div>' +
      '<h4 style="margin:14px 0 4px">Staff salary for the day</h4>' +
      (r.employees || []).map(e => '<div class="row"><span>' + esc(e.name) + '<div class="tiny muted">Monthly salary ' + money(e.monthlySalary) + ' · One day salary ' + money2(e.daySalary) + '</div></span>' +
        (e.present
          ? '<span style="text-align:right"><b>' + money2(e.daySalary) + '</b><div class="tiny" style="color:var(--green2)">Present</div></span>'
          : '<span style="text-align:right"><span class="muted">' + money2(0) + '</span><div class="tiny muted">On leave</div></span>') + '</div>').join('') +
      '<div class="tiny muted" style="margin-top:8px">Salary cost counts one day salary for each person marked present that day. Anyone on leave adds nothing, so the profit above already leaves their salary out.</div>';
  } else if (repMode === 'year') {
    const vals = [];
    for (const s of r.series) { vals.push(s.sales); if (s.expenses !== null) vals.push(s.expenses); if (s.profit !== null) vals.push(Math.abs(s.profit)); }
    const max = Math.max.apply(null, vals.concat([1]));
    const h = v => Math.max(2, Math.round(Math.abs(v) / max * 118)) + 'px';
    html += '<div class="chart">' + r.series.map(s =>
      '<div class="barCol"><div class="barGrp">' +
      '<div class="bar" style="height:' + h(s.sales) + '" title="Sales ' + money(s.sales) + '"></div>' +
      (s.expenses !== null ? '<div class="bar exp" style="height:' + h(s.expenses) + '" title="Expenses ' + money(s.expenses) + '"></div>' : '') +
      (s.profit !== null ? '<div class="bar prof" style="height:' + h(s.profit) + '" title="Profit ' + money(s.profit) + '"></div>' : '') +
      '</div><span class="bl">' + s.label + '</span></div>').join('') + '</div>' +
      '<div class="repLegend"><span><span class="sw" style="background:var(--green)"></span>Sales</span>' +
      '<span><span class="sw" style="background:var(--red)"></span>Expenses</span>' +
      '<span><span class="sw" style="background:var(--green2)"></span>Profit</span></div>';
  } else {
    const max = Math.max.apply(null, r.series.map(d => d.sales).concat([1]));
    const dense = repMode === 'month';
    html += '<div class="chart' + (dense ? ' dense' : '') + '">' + r.series.map(d => {
      const showVal = !dense && d.sales > 0;
      const showLbl = !dense || [1, 5, 10, 15, 20, 25].includes(+d.label) || d.day === r.series[r.series.length - 1].day;
      return '<div class="barCol"><span class="bv">' + (showVal ? money(d.sales) : '') + '</span><div class="bar" style="height:' + Math.max(2, Math.round(d.sales / max * 120)) + 'px" title="' + d.day + ' · ' + money(d.sales) + '"></div><span class="bl">' + (showLbl ? d.label : '') + '</span></div>';
    }).join('') + '</div>';
  }
  if (repMode !== 'day') {
  const t = r.totals;
  html += '<div style="margin-top:10px">' +
    '<div class="row"><span>Sales</span><b>' + money(t.sales) + '</b></div>' +
    (t.expenses !== null && t.expenses !== undefined ? '<div class="row"><span>Expenses</span><b>' + money(t.expenses) + '</b></div>' : '') +
    (t.profit !== null && t.profit !== undefined ? '<div class="row"><span>Profit</span><b style="color:' + (t.profit >= 0 ? 'var(--green2)' : 'var(--red)') + '">' + money(t.profit) + '</b></div>' : '') +
    '</div>';
  if (repMode === 'year') {
    html += r.series.map(s => '<div class="row"><span>' + s.label + '</span><span class="muted small">Sales ' + money(s.sales) +
      (s.expenses !== null ? ' · Expenses ' + money(s.expenses) + ' · Profit ' + money(s.profit) : ' · still running') + '</span></div>').join('');
    if (t.partial) html += '<div class="tiny muted" style="margin-top:8px">The current month is still running. Its sales are counted in the totals; expenses and profit cover the completed months only.</div>';
  } else if (r.ongoing) {
    html += '<div class="tiny muted" style="margin-top:8px">This period is still running. Expenses and profit appear once it completes.</div>';
  }
  }
  box.innerHTML = html;
  box.querySelectorAll('[data-repmode]').forEach(b => b.addEventListener('click', () => { repMode = b.dataset.repmode; paintReport(); }));
  const rday = $('#repDay');
  if (rday) rday.addEventListener('change', () => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(rday.value) && !(dash && dash.today && rday.value > dash.today)) { repAnchor = rday.value; paintReport(); }
    else rday.value = repAnchor;
  });
  const pd = $('#repDayPrev');
  if (pd) pd.addEventListener('click', () => { repAnchor = shiftDayKey(repAnchor, -1); paintReport(); });
  const nd = $('#repDayNext');
  if (nd) nd.addEventListener('click', () => { const nx = shiftDayKey(repAnchor, 1); if (dash && dash.today && nx > dash.today) return; repAnchor = nx; paintReport(); });
  const rd = $('#repDate');
  if (rd) rd.addEventListener('change', () => { if (/^\d{4}-\d{2}-\d{2}$/.test(rd.value)) { repAnchor = rd.value; paintReport(); } });
  const pv = $('#repPrev');
  if (pv) pv.addEventListener('click', () => { repAnchor = shiftDayKey(repAnchor, -7); paintReport(); });
  const nx = $('#repNext');
  if (nx) nx.addEventListener('click', () => { repAnchor = shiftDayKey(repAnchor, 7); paintReport(); });
  const rm = $('#repMonth');
  if (rm) rm.addEventListener('change', () => { if (/^\d{4}-\d{2}$/.test(rm.value)) { repAnchor = rm.value + '-01'; paintReport(); } });
  const ry = $('#repYear');
  if (ry) ry.addEventListener('change', () => { const y = parseInt(ry.value, 10); if (Number.isFinite(y) && y >= 2000 && y <= 2100) { repAnchor = y + '-01-01'; paintReport(); } });
}
/* Dish image picked in Menu Manager: drawn onto a canvas at
   most 800 px on the long side and read back as a JPEG data
   URI, so a phone photo lands at a sane size. Anything still
   over the server's guard after downscale is refused here with
   the same message the server would give. */
function downscaleDishImage(file, done) {
  const url = URL.createObjectURL(file);
  const im = new Image();
  im.onload = () => {
    URL.revokeObjectURL(url);
    const scale = Math.min(1, 800 / Math.max(im.naturalWidth, im.naturalHeight));
    const w = Math.max(1, Math.round(im.naturalWidth * scale)), h = Math.max(1, Math.round(im.naturalHeight * scale));
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    cv.getContext('2d').drawImage(im, 0, 0, w, h);
    const uri = cv.toDataURL('image/jpeg', 0.85);
    if (uri.length > 1150000) { toast('That image is too large. Pick a smaller picture.'); return done(null); }
    done(uri);
  };
  im.onerror = () => { URL.revokeObjectURL(url); toast('That file is not a picture. Pick an image file.'); done(null); };
  im.src = url;
}
function rMenuMgr(m) {
  const mgrCats = [];
  for (const d of ov.menu) if (!mgrCats.includes(d.category)) mgrCats.push(d.category);
  m.innerHTML = '<h2>Menu Manager</h2><div class="card"><h3>Add a dish</h3>' +
    '<label class="lbl">Name</label><input class="field" id="ndName">' +
    '<label class="lbl">Price in rupees</label><input class="field" id="ndPrice" type="number" min="1">' +
    '<label class="lbl">Category</label><input class="field" id="ndCat" value="Main Course">' +
    '<label class="lbl">About the dish</label><input class="field" id="ndDesc">' +
    '<label class="lbl"><input type="checkbox" id="ndVeg" checked> Veg</label><div style="height:8px"></div>' +
    '<button class="btn" id="btnAddDish">Add dish</button></div>' +
    '<div class="card"><h3>All dishes</h3>' +
    '<input class="field" id="mmSearch" type="search" placeholder="Search dishes" autocomplete="off">' +
    '<table class="tbl"><tr><th>Dish</th><th>Price</th><th>Category</th><th>On</th><th></th></tr>' +
    ov.menu.map(d => '<tr data-dishrow data-name="' + esc((d.name + ' ' + d.category).toLowerCase()) + '">' +
      '<td><div style="display:flex; gap:10px; align-items:center"><img data-thumb="' + d.id + '" src="' + esc(dishImgEdits[d.id] || d.img) + '" alt="" style="width:52px; height:52px; object-fit:cover; border-radius:10px; border:1px solid var(--border); background:var(--surface2)">' +
      '<span>' + esc(d.name) + '<div class="tiny muted">' + esc(d.category) + '</div></span></div></td>' +
      '<td><input data-price="' + d.id + '" type="number" value="' + d.price + '" style="width:84px; background:var(--surface2); color:var(--text); border:1px solid var(--border); border-radius:8px; padding:6px"></td>' +
      '<td><select data-cat="' + d.id + '" style="background:var(--surface2); color:var(--text); border:1px solid var(--border); border-radius:8px; padding:6px; max-width:150px">' +
      mgrCats.map(c => '<option value="' + esc(c) + '"' + (c === d.category ? ' selected' : '') + '>' + esc(c) + '</option>').join('') + '</select></td>' +
      '<td><label class="switch"><input type="checkbox" data-mtoggle="' + d.id + '"' + (d.available ? ' checked' : '') + '><span class="tr"></span></label></td>' +
      '<td><button class="btn sm ghost" data-saveprice="' + d.id + '">Save</button> <button class="btn sm red" data-deldish="' + d.id + '">Delete</button>' +
      '<div style="display:flex; gap:6px; margin-top:8px; align-items:center"><input data-imgurl="' + d.id + '" placeholder="Image link" style="width:110px; background:var(--surface2); color:var(--text); border:1px solid var(--border); border-radius:8px; padding:6px">' +
      '<label class="btn sm ghost" style="margin:0">Change<input data-imgfile="' + d.id + '" type="file" accept="image/*" hidden></label></div></td></tr>').join('') + '</table></div>';
  $('#btnAddDish').addEventListener('click', async () => {
    try {
      await api('/api/admin/menu', { method: 'POST', body: JSON.stringify({ name: $('#ndName').value, price: +$('#ndPrice').value, category: $('#ndCat').value, desc: $('#ndDesc').value, veg: $('#ndVeg').checked }) });
      toast('Dish added'); refresh();
    } catch (e) { toast(e.message); }
  });
  m.querySelectorAll('[data-saveprice]').forEach(b => b.addEventListener('click', async () => {
    const id = b.dataset.saveprice;
    const inp = m.querySelector('[data-price="' + id + '"]');
    const cat = m.querySelector('[data-cat="' + id + '"]');
    const urlInp = m.querySelector('[data-imgurl="' + id + '"]');
    const body = { price: +inp.value, category: cat ? cat.value : undefined };
    /* A picked file (held as a downscaled data URI) wins over
       the link box; with neither, the image is left alone. */
    if (dishImgEdits[id]) body.img = dishImgEdits[id];
    else if (urlInp && urlInp.value.trim()) body.img = urlInp.value.trim();
    try {
      await api('/api/admin/menu/' + id, { method: 'PATCH', body: JSON.stringify(body) });
      delete dishImgEdits[id];
      toast('Dish saved'); refresh(true);
    }
    catch (e) { toast(e.message); }
  }));
  /* Menu Manager search (Sam, 2026-11-28): the Menu On Off
     pattern, filtering the rows in place by dish name and
     category, never rebuilding the list under the typist. */
  const mm = $('#mmSearch');
  if (mm) {
    mm.value = menuMgrQuery;
    const apply = () => {
      const q = menuMgrQuery.trim().toLowerCase();
      m.querySelectorAll('[data-dishrow]').forEach(r => { r.style.display = !q || (r.dataset.name || '').includes(q) ? '' : 'none'; });
    };
    mm.addEventListener('input', () => { menuMgrQuery = mm.value; apply(); });
    apply();
  }
  m.querySelectorAll('[data-imgfile]').forEach(inp => inp.addEventListener('change', () => {
    const f = inp.files && inp.files[0]; if (!f) return;
    const id = inp.dataset.imgfile;
    downscaleDishImage(f, uri => {
      if (!uri) return;
      dishImgEdits[id] = uri;
      const th = m.querySelector('[data-thumb="' + id + '"]'); if (th) th.src = uri;
      toast('Image ready. Tap Save to use it.');
    });
  }));
  m.querySelectorAll('[data-mtoggle]').forEach(t => t.addEventListener('change', async () => {
    try { await api('/api/admin/menu/' + t.dataset.mtoggle, { method: 'PATCH', body: JSON.stringify({ available: t.checked }) }); refresh(true); }
    catch (e) { toast(e.message); }
  }));
  m.querySelectorAll('[data-deldish]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/admin/menu/' + b.dataset.deldish, { method: 'DELETE' }); toast('Dish deleted'); refresh(); }
    catch (e) { toast(e.message); }
  }));
  noteOwnerPaint();
}
async function rAttendance(m) {
  if (!m.querySelector('#attDatePick')) m.innerHTML = '<h2>Staff Attendance</h2><div class="muted">Loading</div>';
  await loadDash();
  const today = dash.today;
  if (!attDate) attDate = today;
  const sel = attDate;
  /* The month summary follows the picked date (Sam, 2026-11-28).
     It is counted here from the raw marks with exactly the
     server's pro rata rule: monthly salary times days present,
     divided by days in that month. */
  const mk = sel.slice(0, 7);
  const dim = new Date(+sel.slice(0, 4), +sel.slice(5, 7), 0).getDate();
  const summary = dash.staffList.map(s => {
    const rec = dash.attendanceRaw[s.id] || {};
    let present = 0, absent = 0;
    for (const d of Object.keys(rec)) if (d.startsWith(mk)) { if (rec[d] === 'present') present++; else absent++; }
    return { name: s.name, salary: s.salary, present, absent, earned: Math.round(s.salary * present / dim) };
  });
  m.innerHTML = '<h2>Staff Attendance</h2><div class="card"><h3>Mark attendance · ' + sel + '</h3>' +
    '<input class="field" id="attDatePick" type="date" value="' + sel + '" max="' + today + '">' +
    dash.staffList.map(s => {
      const st = (dash.attendanceRaw[s.id] || {})[sel] || '';
      return '<div class="row"><span>' + esc(s.name) + ' <span class="muted tiny">' + esc(s.role) + ' · ' + money(s.salary) + ' a month</span></span>' +
        '<span><button class="btn sm' + (st === 'present' ? '' : ' ghost') + '" data-att="' + s.id + '|present">Present</button> ' +
        '<button class="btn sm' + (st === 'absent' ? ' red' : ' ghost') + '" data-att="' + s.id + '|absent">Absent</button></span></div>';
    }).join('') + '</div>' +
    '<div class="card"><h3>Month summary · ' + mk + '</h3><table class="tbl"><tr><th>Staff</th><th>Days present</th><th>Days absent</th><th>Salary earned</th></tr>' +
    summary.map(a => '<tr><td>' + esc(a.name) + '</td><td>' + a.present + '</td><td>' + a.absent + '</td><td>' + money(a.earned) + ' <span class="muted tiny">of ' + money(a.salary) + '</span></td></tr>').join('') + '</table>' +
    '<div class="tiny muted" style="margin-top:8px">Salary earned is counted pro rata: monthly salary times days present, divided by days in the month.</div></div>';
  const dp = $('#attDatePick');
  if (dp) dp.addEventListener('change', () => { attDate = dp.value || today; render(); });
  m.querySelectorAll('[data-att]').forEach(b => b.addEventListener('click', async () => {
    const parts = b.dataset.att.split('|');
    try { await api('/api/admin/attendance', { method: 'POST', body: JSON.stringify({ staffId: parts[0], date: sel, status: parts[1] }) }); toast('Attendance saved'); render(); }
    catch (e) { toast(e.message); }
  }));
  noteOwnerPaint();
}
/* Inventory (Sam, 2026-11-28): stock in by quantity and price,
   and Take to kitchen as the consumption action. What is taken
   counts as an expense on the day, which the Profit Report and
   the period report pick up from the same records shown here.
   Categories and the kitchen role (Sam, 2026-11-28): every item
   sits under one category picked from a stored list, staff can
   add a new category from the Add item form, and the stock list
   is grouped by category in the stored list order. The Kitchen
   role opens this section to see what is left and to take
   stock; the stock keeping controls (add item, add stock,
   delete item, add category) show only for Owner and Manager,
   and the server refuses them for Kitchen as well. The Used in
   kitchen card is the end of day consumed view: pick a day and
   it lists what was taken that day with times and values plus
   the day total, while the stock list above stays the left
   view. The picked day is module state, so a poll repaint
   refetches the same day and never resets it to today. */
function invUsedRowsHTML(u) {
  const fmtQ = q => String(Math.round(q * 1000) / 1000);
  if (!u) return '<div class="muted">Loading</div>';
  if (!u.records.length) return '<div class="muted">Nothing was taken to the kitchen on this day.</div>';
  const byName = { kitchen: 'Kitchen', manager: 'Manager', admin: 'Owner' };
  return u.records.map(c => {
    const bits = [];
    if (c.at) bits.push(new Date(c.at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }));
    if (c.by) bits.push('Taken by ' + (byName[c.by] || c.by));
    return '<div class="row"><span>' + esc(c.name) + (bits.length ? '<div class="tiny muted">' + esc(bits.join(' · ')) + '</div>' : '') + '</span><span>' + fmtQ(c.qty) + ' ' + esc(c.unit) + ' · ' + money(c.value) + '</span></div>';
  }).join('') +
    '<div class="row" style="border-top:1px solid var(--border); margin-top:6px; padding-top:8px"><span><b>Total for the day</b></span><span><b>' + money(u.total) + '</b></span></div>';
}
async function loadInvUsed() {
  const day = invDay || todayKey();
  try { invUsedCache = await api('/api/inventory/consumption?date=' + day); }
  catch (e) { invUsedCache = { date: day, records: [], total: 0 }; }
  const box = $('#invUsedBox');
  if (box) box.innerHTML = invUsedRowsHTML(invUsedCache);
}
async function rInventory(m) {
  let d;
  try { d = await api('/api/inventory'); }
  catch (e) { m.innerHTML = '<h2>Inventory</h2><div class="card">' + esc(e.message) + '</div>'; return; }
  const fmtQ = q => String(Math.round(q * 1000) / 1000);
  const inp = 'background:var(--surface2); color:var(--text); border:1px solid var(--border); border-radius:8px; padding:6px';
  const escA = s => esc(s).replace(/"/g, '&quot;');
  const canEdit = role === 'manager' || role === 'admin';
  if (!invDay) invDay = todayKey();
  const cats = Array.isArray(d.categories) ? d.categories : [];
  const itemRow = it => {
    const used = d.usedThisMonth[it.id] || { qty: 0, value: 0 };
    return '<div style="border-top:1px solid var(--border); padding:10px 0">' +
      '<div class="row"><span><b>' + esc(it.name) + '</b><div class="tiny muted">' + (it.category ? esc(it.category) + ' · ' : '') + 'Used this month: ' + fmtQ(used.qty) + ' ' + esc(it.unit) + ' · ' + money(used.value) + '</div></span>' +
      '<span style="text-align:right"><b>' + fmtQ(it.stockQty) + ' ' + esc(it.unit) + '</b><div class="tiny muted">' + money(it.pricePerUnit) + ' per ' + esc(it.unit) + ' · stock value ' + money(Math.round(it.stockQty * it.pricePerUnit * 100) / 100) + '</div></span></div>' +
      (canEdit ? '<div style="display:flex; gap:6px; margin-top:8px; flex-wrap:wrap; align-items:center"><input data-stockqty="' + it.id + '" type="number" step="any" placeholder="Qty" style="width:76px; ' + inp + '"><input data-stockprice="' + it.id + '" type="number" step="any" placeholder="New price" style="width:100px; ' + inp + '"><button class="btn sm ghost" data-addstock="' + it.id + '">Add stock</button></div>' : '') +
      '<div style="display:flex; gap:6px; margin-top:6px; flex-wrap:wrap; align-items:center"><input data-issueqty="' + it.id + '" type="number" step="any" placeholder="Qty" style="width:76px; ' + inp + '"><button class="btn sm" data-issue="' + it.id + '">Take to kitchen</button>' +
      (canEdit ? '<button class="btn sm' + (invDelArm === it.id ? ' red' : ' ghost') + '" data-delitem="' + it.id + '">' + (invDelArm === it.id ? 'Confirm delete' : 'Delete') + '</button>' : '') + '</div></div>';
  };
  /* Group order: the stored category list first, then any
     category an item carries that is not in the list, in first
     seen order, and items with no category last of all. */
  const byCat = new Map();
  for (const it of d.items) {
    const c = String(it.category || '').trim();
    if (!byCat.has(c)) byCat.set(c, []);
    byCat.get(c).push(it);
  }
  const ordered = [];
  for (const c of cats) if (byCat.has(c) && !ordered.includes(c)) ordered.push(c);
  for (const c of byCat.keys()) if (c && !ordered.includes(c)) ordered.push(c);
  if (byCat.has('')) ordered.push('');
  const stockHTML = d.items.length ? ordered.map(c =>
    '<div class="tiny muted" style="margin-top:12px; text-transform:uppercase; letter-spacing:.4px">' + esc(c || 'No category') + '</div>' +
    byCat.get(c).map(itemRow).join('')
  ).join('') : '<div class="muted">No items yet.' + (canEdit ? ' Add the first one above.' : '') + '</div>';
  const addCard = canEdit ? '<div class="card"><h3>Add an item</h3>' +
    '<input class="field" id="invName" placeholder="Item name, like Paneer">' +
    '<div style="display:flex; gap:8px"><input class="field" id="invUnit" placeholder="Unit, like kg" style="margin:0"><input class="field" id="invQty" type="number" step="any" placeholder="Quantity" style="margin:0"></div>' +
    '<input class="field" id="invPrice" type="number" step="any" placeholder="Price per unit (₹)">' +
    '<label class="lbl">Category</label>' +
    '<select class="field" id="invCat">' + cats.map(c => '<option value="' + escA(c) + '">' + esc(c) + '</option>').join('') + '</select>' +
    '<div style="display:flex; gap:8px; align-items:center"><input class="field" id="invNewCat" placeholder="New category name" style="margin:0"><button class="btn sm ghost" id="btnInvCat" style="white-space:nowrap">Add category</button></div>' +
    '<button class="btn" id="btnInvAdd">Add item</button></div>' : '';
  m.innerHTML = '<h2>Inventory</h2>' + addCard +
    '<div class="card"><h3>Stock</h3>' + stockHTML + '</div>' +
    '<div class="card"><h3>Used in kitchen</h3>' +
    '<label class="lbl">Day</label>' +
    '<input class="field" id="invDayPick" type="date" value="' + invDay + '" max="' + todayKey() + '" style="max-width:190px">' +
    '<div id="invUsedBox">' + invUsedRowsHTML(invUsedCache && invUsedCache.date === invDay ? invUsedCache : null) + '</div></div>';
  noteOwnerPaint(d);
  if (canEdit) {
    $('#btnInvAdd').addEventListener('click', async () => {
      try {
        await api('/api/inventory', { method: 'POST', body: JSON.stringify({ name: $('#invName').value, unit: $('#invUnit').value, qty: +$('#invQty').value, pricePerUnit: +$('#invPrice').value, category: $('#invCat').value }) });
        toast('Item added'); refresh(true);
      } catch (e) { toast(e.message); }
    });
    $('#btnInvCat').addEventListener('click', async () => {
      const nameInp = $('#invNewCat');
      try {
        const r = await api('/api/inventory/categories', { method: 'POST', body: JSON.stringify({ name: nameInp.value }) });
        const added = r.categories[r.categories.length - 1];
        const sel = $('#invCat');
        const opt = document.createElement('option');
        opt.value = added; opt.textContent = added;
        sel.appendChild(opt);
        sel.value = added;
        nameInp.value = '';
        toast('Category added');
      } catch (e) { toast(e.message); }
    });
  }
  const dayPick = $('#invDayPick');
  if (dayPick) dayPick.addEventListener('change', () => { invDay = dayPick.value || todayKey(); invUsedCache = null; loadInvUsed(); });
  loadInvUsed();
  m.querySelectorAll('[data-addstock]').forEach(b => b.addEventListener('click', async () => {
    const id = b.dataset.addstock;
    const q = m.querySelector('[data-stockqty="' + id + '"]');
    const pr = m.querySelector('[data-stockprice="' + id + '"]');
    try {
      await api('/api/inventory/' + id + '/stock', { method: 'PATCH', body: JSON.stringify({ qty: +q.value, pricePerUnit: pr.value ? +pr.value : undefined }) });
      toast('Stock added'); refresh(true);
    } catch (e) { toast(e.message); }
  }));
  m.querySelectorAll('[data-issue]').forEach(b => b.addEventListener('click', async () => {
    const id = b.dataset.issue;
    const q = m.querySelector('[data-issueqty="' + id + '"]');
    try {
      const r = await api('/api/inventory/' + id + '/issue', { method: 'POST', body: JSON.stringify({ qty: +q.value }) });
      toast('Taken to kitchen: ' + fmtQ(r.record.qty) + ' ' + r.record.unit + ' · ' + money(r.record.value));
      invUsedCache = null;
      refresh(true);
    } catch (e) { toast(e.message); }
  }));
  m.querySelectorAll('[data-delitem]').forEach(b => b.addEventListener('click', async () => {
    const id = b.dataset.delitem;
    if (invDelArm !== id) { invDelArm = id; render(); return; }
    invDelArm = '';
    try { await api('/api/inventory/' + id, { method: 'DELETE' }); toast('Item deleted. Its kitchen use records stay in the log.'); refresh(true); }
    catch (e) { toast(e.message); }
  }));
}
async function rProfit(m) {
  if (!m.querySelector('.statGrid')) m.innerHTML = '<h2>Profit Report</h2><div class="muted">Loading</div>';
  await loadDash();
  const mo = dash.month;
  const maxV = Math.max(mo.sales, mo.expenses, 1);
  /* Today strip (Sam, 2026-11-28): the day's own figures above
     the month, so the kitchen taking stock shows up in a daily
     profit the same day. Sales today is the dashboard's paid
     orders figure; inventory used today is the value of today's
     kitchen use records; salary today is the day's salary cost
     on the one day rule, counting only the staff marked
     present today; profit today is sales minus the two costs.
     The month's manual expenses stay inside the month figures
     below and are not part of today. */
  const usedToday = dash.inventoryUsedToday || 0;
  const salaryToday = dash.salaryCostToday || 0;
  const profitToday = (dash.salesToday || 0) - usedToday - salaryToday;
  m.innerHTML = '<h2>Monthly Profit Report</h2>' +
    '<div class="card" style="margin-bottom:12px"><h3>Today</h3>' +
    '<div class="row"><span>Sales today</span><b>' + money(dash.salesToday) + '</b></div>' +
    '<div class="row"><span>Inventory used today</span><b>' + money(usedToday) + '</b></div>' +
    '<div class="row"><span>Salary today</span><b>' + money(salaryToday) + '</b></div>' +
    '<div class="row"><span>Profit today</span><b style="color:' + (profitToday >= 0 ? 'var(--green2)' : 'var(--red)') + '">' + money(profitToday) + '</b></div>' +
    (dash.salaryRowsToday || []).map(e => '<div class="row"><span>' + esc(e.name) + '<div class="tiny muted">One day salary ' + money2(e.daySalary) + ' · Monthly salary ' + money(e.monthlySalary) + '</div></span>' +
      (e.present
        ? '<span style="text-align:right"><b>' + money2(e.daySalary) + '</b><div class="tiny" style="color:var(--green2)">Present</div></span>'
        : '<span style="text-align:right"><span class="muted">' + money2(0) + '</span><div class="tiny muted">On leave</div></span>') + '</div>').join('') +
    '<div class="tiny muted" style="margin-top:8px">The month figures below include the manual expenses for the month. The today figures above do not.</div>' +
    '<div class="tiny muted" style="margin-top:4px">Salary today counts one day salary for each person marked present today. Anyone on leave adds nothing for the day.</div></div>' +
    '<div class="statGrid">' +
    '<div class="stat"><div class="cap">Sales this month</div><div class="num">' + money(mo.sales) + '</div></div>' +
    '<div class="stat"><div class="cap">Expenses this month</div><div class="num">' + money(mo.expenses) + '</div></div>' +
    '<div class="stat"><div class="cap">Profit</div><div class="num" style="color:' + (mo.profit >= 0 ? 'var(--green2)' : 'var(--red)') + '">' + money(mo.profit) + '</div></div></div>' +
    '<div class="card" style="margin-top:12px"><h3>Sales against expenses</h3>' +
    '<div class="small muted">Sales</div><div class="pbar"><div style="width:' + Math.round(mo.sales / maxV * 100) + '%"></div></div>' +
    '<div class="small muted" style="margin-top:10px">Expenses</div><div class="pbar"><div style="width:' + Math.round(mo.expenses / maxV * 100) + '%; background:var(--red)"></div></div></div>' +
    '<div class="card"><h3>Expenses</h3>' +
    mo.list.map(e => '<div class="row"><span>' + esc(e.label) + '</span><span><b>' + money(e.amount) + '</b> <button class="btn sm ghost" data-delexp="' + e.id + '">Remove</button></span></div>').join('') +
    (typeof mo.consumption === 'number' ? '<div class="row"><span>Inventory used this month<div class="tiny muted">Counted from the kitchen use log. It is inside the expenses total above and cannot be removed here.</div></span><span><b>' + money(mo.consumption) + '</b></span></div>' : '') +
    '<label class="lbl" style="margin-top:12px; display:block">Add an expense</label>' +
    '<div style="display:flex; gap:8px"><input class="field" id="expLabel" placeholder="Label, for example Milk supply" style="margin:0"><input class="field" id="expAmt" type="number" placeholder="Amount" style="margin:0; max-width:130px"><button class="btn" id="btnExp">Add</button></div></div>';
  $('#btnExp').addEventListener('click', async () => {
    try { await api('/api/admin/expenses', { method: 'POST', body: JSON.stringify({ label: $('#expLabel').value, amount: +$('#expAmt').value }) }); toast('Expense added'); render(); }
    catch (e) { toast(e.message); }
  });
  m.querySelectorAll('[data-delexp]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/admin/expenses/' + b.dataset.delexp, { method: 'DELETE' }); render(); }
    catch (e) { toast(e.message); }
  }));
  noteOwnerPaint();
}
async function rCustomers(m) {
  if (!m.querySelector('.tbl')) m.innerHTML = '<h2>Customers</h2><div class="muted">Loading</div>';
  await loadDash();
  m.innerHTML = '<h2>Customers</h2><div class="card"><table class="tbl"><tr><th>Guest</th><th>Phone</th><th>Visits</th><th>Total spent</th><th>Birthday</th></tr>' +
    dash.customers.map(c => '<tr><td>' + esc(c.name) + '</td><td>' + esc(c.phone) + '</td><td>' + c.visits + '</td><td>' + money(c.totalSpent) + '</td><td>' + (c.birthdate ? '🎂 ' + new Date(c.birthdate + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '<span class="muted">Not added</span>') + '</td></tr>').join('') + '</table>' +
    '<div class="tiny muted" style="margin-top:8px">Visit counts power the New guest and Repeat badges on kitchen order cards.</div></div>';
  noteOwnerPaint();
}
function rSettings(m) {
  const s = ov.settings;
  m.innerHTML = '<h2>Settings</h2><div class="card">' +
    '<label class="lbl">Cafe name</label><input class="field" id="setCafe" value="' + esc(s.cafeName) + '">' +
    '<label class="lbl">WiFi network name</label><input class="field" id="setWifiName" value="' + esc(s.wifiName) + '">' +
    '<label class="lbl">WiFi password</label><input class="field" id="setWifiPass" value="' + esc(s.wifiPass) + '">' +
    '<label class="lbl">Google review link</label><input class="field" id="setReview" value="' + esc(s.googleReviewUrl) + '">' +
    '<label class="lbl">Instagram page link</label><input class="field" id="setInsta" value="' + esc(s.instagramUrl) + '">' +
    '<button class="btn" id="btnSettings">Save settings</button>' +
    '<div class="tiny muted" style="margin-top:8px">The guest welcome hub reads these links and the WiFi details from here.</div></div>';
  $('#btnSettings').addEventListener('click', async () => {
    try {
      const r = await api('/api/admin/settings', { method: 'PATCH', body: JSON.stringify({ cafeName: $('#setCafe').value, wifiName: $('#setWifiName').value, wifiPass: $('#setWifiPass').value, googleReviewUrl: $('#setReview').value, instagramUrl: $('#setInsta').value }) });
      ov.settings = r.settings; $('#sideCafe').textContent = r.settings.cafeName; toast('Settings saved'); refresh(true);
    } catch (e) { toast(e.message); }
  });
  noteOwnerPaint();
}

/* ---------------- polling ---------------- */
async function refresh(keepScroll) {
  if (!pin) return;
  if (floorDragActive) return; // never rebuild the floor while a table is being dragged
  try {
    ov = await api('/api/staff/overview');
    buildNav();
    /* Floor reload fix (Sam, 2026-11-27): the poll used to call
       render() unconditionally, and render rebuilds the whole
       section from scratch, so the floor canvas, tiles, seat
       dots and dish photos were torn down and recreated every
       5 seconds even when nothing had changed: the visible
       reloading Sam reported. Now, when the floor is on screen
       and its signature is unchanged, the poll leaves the DOM
       completely alone: pan, drag selection and Edit floor mode
       are untouched, and only the waiting texts tick in place.
       A genuine change (a new order, a payment, a session move)
       changes the signature and the floor rebuilds on that poll,
       exactly as before. */
    if ((section === 'floor' || section === 'flooredit') && lastFloorSig && floorSig() === lastFloorSig && $('.floorCanvas')) {
      paintWaitTexts();
      paintAttnBannerTime();
      return;
    }
    /* Owner side guard (Sam, 2026-11-28, "owner side still
       refreshing too much continuously"): past the floor, the
       poll used to call render() unconditionally, so the Owner
       dashboard and the other Owner views were torn down and
       rebuilt every 5 seconds even when nothing had changed,
       12 full rebuilds a minute at idle. The Owner views read
       only the overview, the dashboard payload and, for
       Inventory, the inventory payload; none of the three
       carries a time derived value (the dashboard's waiting
       texts live on the floor and the order screens, not here),
       so a plain signature of those payloads is exact. When it
       matches what the view last painted, the poll leaves the
       DOM completely alone: no rebuild, no flicker, scroll and
       inputs untouched. A genuine change, a new order, a
       payment, a request, a stock move, changes a payload and
       the view rebuilds on that same poll, as before. Kitchen
       and Manager sections are not touched by this guard. */
    if (role === 'admin' && ['dashboard', 'attendance', 'profit', 'customers', 'settings', 'menumgr', 'inventory'].includes(section)) {
      if (['dashboard', 'attendance', 'profit', 'customers'].includes(section)) await loadDash();
      let inv = null;
      if (section === 'inventory') { try { inv = await api('/api/inventory'); } catch (e) { inv = null; } }
      const sig = section + '|' + JSON.stringify(ov) + '|' + (dash ? JSON.stringify(dash) : '') + '|' + (inv ? JSON.stringify(inv) : '');
      if (sig === lastOwnerSig && $('#staffMain').children.length) return;
      lastOwnerSig = sig;
    }
    const ae = document.activeElement;
    const typing = ae && $('#staffMain').contains(ae) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(ae.tagName);
    if (typing && ['manual', 'platform', 'settings', 'menumgr', 'inventory', 'blocked', 'menu', 'sold'].includes(section)) return;
    if (typing && (section === 'floor' || section === 'flooredit') && (ae.id === 'floorSeatsInput' || ae.id === 'fpNameInput')) return;
    if (typing && section === 'dashboard' && ['repDate', 'repDay', 'repMonth', 'repYear'].includes(ae.id)) return;
    /* The rebuild can also shift the page scroll while the floor
       panel below the canvas is long; hold the window where the
       user left it across a poll refresh. */
    const winY = window.scrollY;
    const mainEl = $('#staffMain');
    const mainY = mainEl ? mainEl.scrollTop : 0;
    render();
    if (Math.abs(window.scrollY - winY) > 2) window.scrollTo(0, winY);
    if (mainEl && Math.abs(mainEl.scrollTop - mainY) > 2) mainEl.scrollTop = mainY;
    if (section === 'messages' && openThread) loadThread();
  } catch (e) { /* quiet */ }
}
if (pin) tryLogin(pin);
setInterval(refresh, 5000);
