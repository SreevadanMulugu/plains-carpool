let role = 'taker';
let lastText = '';

// ── Identity ─────────────────────────────────────────────────────────────────
function getContact() {
  const raw = localStorage.getItem('pc_contact');
  return raw ? JSON.parse(raw) : null;
}

const onboardingEl = document.getElementById('onboarding');
const appEl = document.getElementById('app');

if (getContact()) {
  onboardingEl.style.display = 'none';
  appEl.hidden = false;
}

document.getElementById('saveContact').addEventListener('click', () => {
  const name = document.getElementById('name').value.trim() || 'You';
  let anonId = localStorage.getItem('pc_anon_id');
  if (!anonId) {
    anonId = (crypto.randomUUID?.() ?? (Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) + Date.now().toString(36)));
    localStorage.setItem('pc_anon_id', anonId);
  }
  localStorage.setItem('pc_contact', JSON.stringify({ name, phone: anonId }));
  onboardingEl.style.display = 'none';
  appEl.hidden = false;
  checkInbox();
  setTimeout(() => ensurePushRegistered(), 500);
});

// ── IST clock ────────────────────────────────────────────────────────────────
function tickClock() {
  const el = document.getElementById('ist-clock');
  if (el) el.textContent = new Date().toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}
tickClock();
setInterval(tickClock, 15000);

// ── Auto-grow textarea ───────────────────────────────────────────────────────
const boxEl = document.getElementById('box');
if (boxEl) {
  boxEl.addEventListener('input', () => {
    boxEl.style.height = 'auto';
    boxEl.style.height = Math.min(boxEl.scrollHeight, 120) + 'px';
  });
}

// ── Toast system ─────────────────────────────────────────────────────────────
function showToast(title, body, type = 'info', duration = 4500) {
  const container = document.getElementById('toasts');
  if (!container) return;
  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  t.innerHTML = body
    ? `<div class="toast-title">${title}</div><div style="color:var(--ink-mid)">${body}</div>`
    : `<div class="toast-title">${title}</div>`;
  container.appendChild(t);
  requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add('toast-in')));
  setTimeout(() => {
    t.classList.add('toast-out');
    t.addEventListener('transitionend', () => t.remove(), { once: true });
  }, duration);
}

// ── Inbox ────────────────────────────────────────────────────────────────────
async function checkInbox() {
  const contact = getContact();
  if (!contact) return;
  const res = await fetch(`/api/inbox?phone=${encodeURIComponent(contact.phone)}`);
  const data = await res.json();

  if (data.identityId) {
    localStorage.setItem('pc_identity_id', data.identityId);
    registerPush(data.identityId);
  }

  const inboxEl = document.getElementById('inbox');
  if (!data.ok || !data.notifications.length) { inboxEl.innerHTML = ''; return; }

  const newCount   = data.notifications.filter(m => m.isNew).length;
  const totalCount = data.notifications.length;
  const label = newCount > 0
    ? `${newCount} new match${newCount > 1 ? 'es' : ''}`
    : `${totalCount} match${totalCount > 1 ? 'es' : ''}`;

  inboxEl.innerHTML = `
    <div class="result-card strong-card pc-card-in" style="cursor:pointer">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <span class="badge badge-strong">${label}</span>
        <span style="font-size:12px;color:var(--ink-soft)">tap to view</span>
      </div>
    </div>`;
  inboxEl.querySelector('.result-card').addEventListener('click', () => {
    showMatchOptions(data.notifications, getContact());
    fetch('/api/inbox/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: data.notifications.filter(m => m.isNew).map(m => m.id) }),
    }).catch(() => {});
    inboxEl.innerHTML = '';
  });
}

if (getContact()) checkInbox();

// ── Match options (taker picks from all scored matches) ───────────────────────
function showMatchOptions(notifications, contact) {
  const out = document.getElementById('out');
  if (!notifications.length) return;

  out.innerHTML = notifications.map((m, i) => {
    const isStrong   = m.verdict === 'strong match';
    const borderCls  = isStrong ? 'strong-card' : 'possible-card';
    const badgeCls   = isStrong ? 'badge-strong' : 'badge-possible';
    const confirmed  = m.takerConfirmed;
    return `
      <div class="result-card ${borderCls} ${confirmed ? 'confirmed-card' : ''}" data-idx="${i}">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:2px">
          <span class="badge ${badgeCls}">${m.verdict}</span>
          ${confirmed ? '<span class="badge badge-strong">confirmed ✓</span>' : ''}
        </div>
        <div class="route-ribbon">
          <span class="r-dot r-dot-origin"></span>
          <span class="r-place-name">${m.candidate?.origin ?? '?'}</span>
          <span class="r-line"><span class="r-line-fill"></span></span>
          <span class="r-place-name">${m.candidate?.destination ?? '?'}</span>
          <span class="r-dot r-dot-dest"></span>
        </div>
        <div class="card-meta">
          ${m.candidate?.firstName ? `<div class="meta-row"><span class="meta-label">Driver</span><span class="meta-value">${m.candidate.firstName}</span></div>` : ''}
          ${m.vehicle ? `<div class="meta-row"><span class="meta-label">Look for</span><span class="meta-value">${m.vehicle}</span></div>` : ''}
          ${m.pickupEtaTime ? `<div class="meta-row"><span class="meta-label">Pickup at</span><span class="meta-value" style="font-variant-numeric:tabular-nums;font-weight:700">${m.pickupEtaTime}</span></div>` : ''}
        </div>
        ${!confirmed ? `
        <div class="btn-row">
          <button class="btn btn-confirm confirm-match-btn" data-profile-id="${m.profileId}" data-matched-id="${m.matchedProfileId}">Confirm ride</button>
          <button class="btn btn-skip skip-match-btn" data-profile-id="${m.profileId}" data-matched-id="${m.matchedProfileId}">Skip</button>
        </div>` : `
        <div style="margin-top:8px;font-size:12px;color:var(--ink-soft)">You'll get GPS updates when your driver leaves.</div>`}
      </div>`;
  }).join('');

  revealCards(out);

  out.querySelectorAll('.confirm-match-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = 'Confirming…';
      await fetch('/api/match/taker-confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ takerProfileId: btn.dataset.profileId, giverProfileId: btn.dataset.matchedId }),
      });
      checkInbox();
      out.innerHTML = `<div class="result-card strong-card pc-card-in">
        <span class="badge badge-strong">Confirmed ✓</span>
        <div style="margin-top:8px;font-size:13px;color:var(--ink-soft)">You'll get GPS updates when your driver leaves.</div>
      </div>`;
    });
  });

  out.querySelectorAll('.skip-match-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = '…';
      await fetch('/api/match/taker-skip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ takerProfileId: btn.dataset.profileId, giverProfileId: btn.dataset.matchedId }),
      });
      btn.closest('.result-card').style.opacity = '0.3';
      setTimeout(() => checkInbox(), 800);
    });
  });
}

// ── Google Maps ───────────────────────────────────────────────────────────────
let mapsReadyPromise = null;
function loadGoogleMaps() {
  if (mapsReadyPromise) return mapsReadyPromise;
  mapsReadyPromise = fetch('/api/config').then(r => r.json()).then(cfg => {
    if (!cfg.googleMapsKey) throw new Error('no Google Maps key configured');
    return new Promise((resolve, reject) => {
      window.__pcMapsReady = resolve;
      const s = document.createElement('script');
      s.src = `https://maps.googleapis.com/maps/api/js?key=${cfg.googleMapsKey}&loading=async&callback=__pcMapsReady`;
      s.async = true; s.onerror = reject;
      document.head.appendChild(s);
    });
  });
  return mapsReadyPromise;
}

let map = null, mapMarkers = [], mapPolyline = null;

function clearMapOverlays() {
  mapMarkers.forEach(m => m.setMap(null)); mapMarkers = [];
  if (mapPolyline) { mapPolyline.setMap(null); mapPolyline = null; }
}

async function showRoutePreview({ originPoint, destPoint, routeCoordinates }) {
  const mapEl = document.getElementById('map');
  if (!originPoint && !destPoint) { mapEl.style.display = 'none'; return; }
  try { await loadGoogleMaps(); } catch { mapEl.style.display = 'none'; return; }
  mapEl.style.display = 'block';
  if (!map) map = new google.maps.Map(mapEl, { zoom: 11, center: { lat: 17.4, lng: 78.4 } });
  clearMapOverlays();
  const bounds = new google.maps.LatLngBounds();
  if (originPoint) {
    mapMarkers.push(new google.maps.Marker({ position: { lat: originPoint.lat, lng: originPoint.lon }, map, label: 'A', title: originPoint.displayName }));
    bounds.extend({ lat: originPoint.lat, lng: originPoint.lon });
  }
  if (destPoint) {
    mapMarkers.push(new google.maps.Marker({ position: { lat: destPoint.lat, lng: destPoint.lon }, map, label: 'B', title: destPoint.displayName }));
    bounds.extend({ lat: destPoint.lat, lng: destPoint.lon });
  }
  if (routeCoordinates?.length) {
    const path = routeCoordinates.map(([lon, lat]) => ({ lat, lng: lon }));
    mapPolyline = new google.maps.Polyline({ path, map, strokeColor: '#C84E17', strokeWeight: 3 });
    path.forEach(p => bounds.extend(p));
  }
  if (!bounds.isEmpty()) map.fitBounds(bounds, 40);
}

// ── Region ───────────────────────────────────────────────────────────────────
const regionEl = document.getElementById('region');
regionEl.value = localStorage.getItem('pc_region') || '';
regionEl.addEventListener('change', () => localStorage.setItem('pc_region', regionEl.value.trim()));

// Auto-detect city via geolocation + reverse geocode if no saved region
if (!localStorage.getItem('pc_region') && navigator.geolocation) {
  navigator.geolocation.getCurrentPosition(async pos => {
    try {
      const cfg = await fetch('/api/config').then(r => r.json());
      if (!cfg.googleMapsKey) return;
      const { latitude: lat, longitude: lon } = pos.coords;
      const res = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lon}&result_type=locality|administrative_area_level_2&key=${cfg.googleMapsKey}`);
      const data = await res.json();
      if (data.status !== 'OK' || !data.results?.[0]) return;
      const comps = data.results[0].address_components;
      const city = (comps.find(c => c.types.includes('locality')) || comps.find(c => c.types.includes('administrative_area_level_2')))?.long_name;
      const state = comps.find(c => c.types.includes('administrative_area_level_1'))?.long_name;
      if (city && state) {
        const region = `${city}, ${state}, India`;
        regionEl.value = region;
        localStorage.setItem('pc_region', region);
      }
    } catch {}
  }, () => {}, { timeout: 6000, maximumAge: 3600000 });
}

// ── Role toggle ───────────────────────────────────────────────────────────────
document.querySelectorAll('.toggle-opt').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.toggle-opt').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    role = btn.dataset.role;
  });
});

// ── Thinking steps ───────────────────────────────────────────────────────────
const THINKING_STEPS = [
  'Reading your message…',
  'Checking the map…',
  'Finding a route…',
  'Scoring matches…',
];

function revealCards(container) {
  container.querySelectorAll('.result-card').forEach((card, i) => {
    card.classList.add('pc-card-in');
    card.style.animationDelay = `${i * 55}ms`;
  });
}

function startThinking(out) {
  out.innerHTML = `<div class="result-card loading pc-fade-in"><span class="spinner"></span> <span class="thinking-text">${THINKING_STEPS[0]}</span></div>`;
  let i = 0;
  const textEl = out.querySelector('.thinking-text');
  const timer = setInterval(() => {
    i = (i + 1) % THINKING_STEPS.length;
    if (!textEl.isConnected) return clearInterval(timer);
    textEl.classList.remove('pc-fade-in');
    void textEl.offsetWidth;
    textEl.textContent = THINKING_STEPS[i];
    textEl.classList.add('pc-fade-in');
  }, 1800);
  return timer;
}

// ── Submit ────────────────────────────────────────────────────────────────────
async function submit(text, overrides) {
  const out = document.getElementById('out');
  const btn = document.getElementById('post');
  if (!text.trim()) return;

  lastText = text;
  btn.disabled = true;
  const thinkingTimer = startThinking(out);

  const res = await fetch('/api/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, role, region: regionEl.value.trim(), overrides, contact: getContact() }),
  });
  clearInterval(thinkingTimer);
  const data = await res.json();
  btn.disabled = false;

  if (!data.ok) {
    if (data.needsClarification) {
      const options = data.options.map((o, i) =>
        `<button class="pill-option" data-idx="${i}">${o.label}</button>`).join('');
      out.innerHTML = `
        <div class="result-card">
          <span class="badge badge-info">Which one?</span>
          <div style="margin-top:8px;font-size:13px;color:var(--ink-mid)">${data.error}</div>
          <div class="option-list">${options}</div>
        </div>`;
      revealCards(out);
      out.querySelectorAll('.pill-option').forEach(optBtn => {
        optBtn.addEventListener('click', () => {
          const chosen = data.options[Number(optBtn.dataset.idx)];
          submit(lastText, { ...overrides, [data.field]: chosen });
        });
      });
      return;
    }
    out.innerHTML = `
      <div class="result-card">
        <span class="badge ${data.needsInfo ? 'badge-possible' : 'badge-error'}">${data.needsInfo ? 'Need more info' : 'Error'}</span>
        <div style="margin-top:8px;font-size:13px;color:var(--ink-mid)">${data.error}${data.needsInfo ? ' — add it and post again.' : ''}</div>
      </div>`;
    revealCards(out);
    return;
  }

  const p = data.parsed;

  // ── Parsed card ─────────────────────────────────────────────────────────────
  let html = `
    <div class="result-card active-card">
      <div class="card-meta">
        <div class="meta-row">
          <span class="meta-label">Departure</span>
          <span class="meta-value" style="font-variant-numeric:tabular-nums;font-weight:700">${p.time ?? '?'}</span>
        </div>
      </div>
      <div class="route-ribbon">
        <span class="r-dot r-dot-origin"></span>
        <span class="r-place-name">${p.origin ?? '?'}</span>
        <span class="r-line"><span class="r-line-fill"></span></span>
        <span class="r-place-name">${p.destination ?? '?'}</span>
        <span class="r-dot r-dot-dest"></span>
      </div>
    </div>`;

  // ── No matches ───────────────────────────────────────────────────────────────
  if (data.matches.length === 0) {
    html += `<div class="result-card" style="color:var(--ink-soft)">
      No ${role === 'taker' ? 'drivers' : 'riders'} matched yet — you'll get notified when one does.
    </div>`;
  } else {
    for (const m of data.matches) {
      const isStrong    = m.verdict === 'strong match';
      const isPossible  = m.verdict === 'possible match';
      const borderCls   = isStrong ? 'strong-card' : isPossible ? 'possible-card' : '';
      const badgeCls    = isStrong ? 'badge-strong' : isPossible ? 'badge-possible' : 'badge-weak';

      const identityBlock = m.verdict === 'weak match' ? '' : role === 'taker'
        ? `${m.candidate.vehicle ? `<div class="meta-row"><span class="meta-label">Look for</span><span class="meta-value">${m.candidate.vehicle}</span></div>` : ''}
           ${m.etaAtPickup ? `<div class="meta-row"><span class="meta-label">Pickup at</span><span class="meta-value" style="font-variant-numeric:tabular-nums;font-weight:700">${m.etaAtPickup}</span></div>` : ''}`
        : `<div class="btn-row" style="margin-top:10px">
             <button class="btn btn-confirm confirm-btn" data-taker-id="${m.candidate.id}">Picked up ✓</button>
           </div>`;

      html += `
        <div class="result-card ${borderCls}">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:2px">
            <span class="badge ${badgeCls}">${m.verdict}</span>
            ${m.etaAtPickup && role === 'giver' ? `<span class="meta-value" style="font-variant-numeric:tabular-nums;font-weight:700">${m.etaAtPickup}</span>` : ''}
          </div>
          <div class="route-ribbon">
            <span class="r-dot r-dot-origin"></span>
            <span class="r-place-name">${m.candidate.origin ?? '?'}</span>
            <span class="r-line"><span class="r-line-fill"></span></span>
            <span class="r-place-name">${m.candidate.destination ?? '?'}</span>
            <span class="r-dot r-dot-dest"></span>
          </div>
          <div class="card-meta">
            ${identityBlock}
            ${m.timeGapMin != null ? `<div class="meta-row"><span class="meta-label">Time gap</span><span class="meta-value">${m.timeGapMin} min</span></div>` : ''}
            ${m.routeAware && m.pickupOffRouteKm != null ? `<div class="meta-row"><span class="meta-label">Pickup detour</span><span class="meta-value">${m.pickupOffRouteKm} km</span></div>` : ''}
          </div>
          ${m.flags?.length ? `<div class="flags">${m.flags.join(' · ')}</div>` : ''}
        </div>`;
    }
  }

  // ── Giver journey button ─────────────────────────────────────────────────────
  if (role === 'giver' && p?.id && data.matches.some(m => m.verdict !== 'weak match')) {
    html += `
      <div class="result-card active-card" id="journeyCard">
        <div style="font-size:13px;color:var(--ink-soft);margin-bottom:2px">Share your live location when you leave:</div>
        <button id="leaveBtn" class="btn btn-depart">I'm Leaving Now</button>
        <div id="locationStatus" style="font-size:12px;color:var(--ink-soft);margin-top:6px"></div>
      </div>`;
  }

  out.innerHTML = html;
  revealCards(out);
  document.getElementById('box').value = '';
  document.getElementById('box').style.height = 'auto';

  // Wire leave button
  const leaveBtn = document.getElementById('leaveBtn');
  if (leaveBtn) {
    leaveBtn.addEventListener('click', () => {
      leaveBtn.disabled = true; leaveBtn.textContent = 'Sharing…';
      handleDepartureStart(p.id);
    });
  }

  // Wire pickup confirm buttons
  if (role === 'giver') {
    out.querySelectorAll('.confirm-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const r = await fetch('/api/confirm-pickup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ giverProfileId: p.id, takerProfileId: btn.dataset.takerId }),
        });
        const result = await r.json();
        btn.parentElement.innerHTML = result.ok
          ? '<span class="badge badge-strong">On board ✓</span>'
          : '<span class="badge badge-error">Try again</span>';
      });
    });
  }

  // ── Countdown card ───────────────────────────────────────────────────────────
  if (p.time) {
    const [hh, mm] = (p.time.match(/(\d{1,2}):(\d{2})/) || [0, 0, 0]).slice(1).map(Number);
    if (!isNaN(hh)) {
      out.insertAdjacentHTML('beforeend', `
        <div class="result-card active-card">
          <div class="countdown-display">
            <div class="countdown-label">Leaving at ${p.time}</div>
            <div class="countdown-time" id="deptCountdown">–:––</div>
          </div>
        </div>`);
      const updateCountdown = () => {
        const el = document.getElementById('deptCountdown');
        if (!el) return;
        const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
        let diff = (hh * 60 + mm) - (now.getHours() * 60 + now.getMinutes());
        if (diff < 0) diff += 1440;
        if (diff > 720) { el.textContent = '–:––'; return; }
        if (diff === 0) { el.textContent = 'NOW'; return; }
        const h = Math.floor(diff / 60), m = diff % 60;
        el.textContent = h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
      };
      updateCountdown();
      const cdTimer = setInterval(() => {
        if (!document.getElementById('deptCountdown')) clearInterval(cdTimer);
        else updateCountdown();
      }, 60_000);
    }
  }

  // Route preview
  const top = data.matches[0];
  if (top) {
    showRoutePreview({
      originPoint: role === 'taker' ? top.candidate.originPoint : p.originPoint,
      destPoint:   role === 'taker' ? top.candidate.destPoint   : p.destPoint,
      routeCoordinates: top.routeCoordinates,
    });
  } else {
    showRoutePreview({ originPoint: p.originPoint, destPoint: p.destPoint, routeCoordinates: data.routeCoordinates });
  }
}

document.getElementById('post').addEventListener('click', () => submit(boxEl.value));

// ── Push notifications ────────────────────────────────────────────────────────
let _configCache = null;
async function getConfig() {
  if (!_configCache) _configCache = fetch('/api/config').then(r => r.json());
  return _configCache;
}

function urlBase64ToUint8Array(b64) {
  const pad  = '='.repeat((4 - b64.length % 4) % 4);
  const raw  = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}

async function registerPush(identityId) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  const cfg = await getConfig().catch(() => null);
  if (!cfg?.vapidPublicKey) return;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return;
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(cfg.vapidPublicKey),
      });
    }
    await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityId, subscription: sub.toJSON() }),
    });
  } catch (e) { console.warn('[push]', e); }
}

async function ensurePushRegistered() {
  const id = localStorage.getItem('pc_identity_id');
  if (id) await registerPush(id);
}

// ── Location sharing ──────────────────────────────────────────────────────────
let locationTimer = null;

function stopLocationSharing(profileId) {
  if (locationTimer) { clearInterval(locationTimer); locationTimer = null; }
  fetch('/api/location/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profileId }),
  }).catch(() => {});
}

function startLocationSharing(profileId, statusEl) {
  if (!navigator.geolocation) {
    if (statusEl) statusEl.textContent = 'Location not supported';
    return;
  }
  if (locationTimer) return;

  function sendUpdate(pos) {
    const { latitude: lat, longitude: lon } = pos.coords;
    fetch('/api/location/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId, lat, lon }),
    }).catch(() => {});
    if (statusEl) statusEl.textContent = `Live · ${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}`;
    updateJourneyMap(lat, lon);
  }

  navigator.geolocation.getCurrentPosition(
    pos => {
      sendUpdate(pos);
      fetch('/api/location/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId, lat: pos.coords.latitude, lon: pos.coords.longitude }),
      }).catch(() => {});
    },
    () => { if (statusEl) statusEl.textContent = 'Allow location access to share with your rider'; },
    { enableHighAccuracy: true, timeout: 10000 }
  );

  locationTimer = setInterval(() => {
    navigator.geolocation.getCurrentPosition(sendUpdate, () => {}, { enableHighAccuracy: true, timeout: 10000 });
  }, 30_000);
}

// ── Service worker messages ───────────────────────────────────────────────────
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', e => {
    const { type, action, payload } = e.data || {};
    if (type !== 'NOTIF_ACTION') return;
    if (payload?.type === 'pre_departure' && (action === 'start' || !action)) {
      handleDepartureStart(payload.giverProfileId);
    } else if (payload?.type === 'here') {
      const out = document.getElementById('out');
      if (out) out.insertAdjacentHTML('afterbegin', `
        <div class="result-card active-card pc-card-in">
          <span class="badge badge-active">Ride is here!</span>
          <div style="margin-top:6px;font-size:13px">Head to your pickup point now.</div>
        </div>`);
    } else if (payload?.type === 'journey_done') {
      const jc = document.getElementById('journeyCard');
      if (jc) jc.innerHTML = '<span class="badge badge-strong">Arrived — location sharing stopped ✓</span>';
    } else {
      checkInbox();
    }
  });
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// URL action: giver opened app via pre-departure push tap
(function handleUrlAction() {
  const params = new URLSearchParams(location.search);
  if (params.get('action') === 'start_journey') {
    const profileId = params.get('profileId');
    if (profileId && getContact()) setTimeout(() => handleDepartureStart(profileId), 800);
    history.replaceState(null, '', '/');
  }
})();

// ── Journey card + giver live map ─────────────────────────────────────────────
let journeyMapInstance = null;

async function handleDepartureStart(profileId) {
  if (!profileId || !getContact()) return;
  const out = document.getElementById('out');

  if (!document.getElementById('journeyCard')) {
    out.insertAdjacentHTML('afterbegin', `
      <div class="result-card active-card pc-card-in" id="journeyCard">
        <span class="badge badge-active">Sharing live location</span>
        <div id="locationStatus" style="font-size:12px;color:var(--ink-soft);margin-top:6px">Starting GPS…</div>
        <div id="journeyMap" style="width:100%;height:220px;border-radius:8px;margin-top:10px;background:var(--surface);display:none"></div>
        <button id="stopJourneyBtn" class="btn btn-stop">Stop sharing</button>
      </div>`);
    document.getElementById('stopJourneyBtn')?.addEventListener('click', () => {
      stopLocationSharing(profileId);
      journeyMapInstance = null;
      document.getElementById('journeyCard').innerHTML = '<span class="badge badge-strong">Location sharing stopped ✓</span>';
    });
  }

  startLocationSharing(profileId, document.getElementById('locationStatus'));

  try { await loadGoogleMaps(); } catch { return; }
  const mapEl = document.getElementById('journeyMap');
  if (!mapEl || !window.google?.maps) return;
  mapEl.style.display = 'block';
  journeyMapInstance = new google.maps.Map(mapEl, {
    zoom: 13,
    center: { lat: 17.4, lng: 78.4 },
    mapTypeControl: false, streetViewControl: false, fullscreenControl: false,
  });

  fetch(`/api/giver/pickups?profileId=${encodeURIComponent(profileId)}`)
    .then(r => r.json())
    .then(data => {
      if (!data.ok || !data.pickups?.length) return;
      const bounds = new google.maps.LatLngBounds();
      data.pickups.forEach(p => {
        const pos = { lat: p.lat, lng: p.lon };
        new google.maps.Marker({
          position: pos, map: journeyMapInstance,
          label: { text: p.label, fontSize: '11px', fontWeight: 'bold' },
          icon: { path: google.maps.SymbolPath.CIRCLE, scale: 10, fillColor: '#36965A', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2 },
          title: `Pickup: ${p.label}`,
        });
        bounds.extend(pos);
      });
      if (!bounds.isEmpty()) journeyMapInstance.fitBounds(bounds, 60);
    }).catch(() => {});
}

function updateJourneyMap(lat, lng) {
  if (!journeyMapInstance) return;
  const pos = { lat, lng };
  journeyMapInstance.panTo(pos);
  if (!window._giverMarker) {
    window._giverMarker = new google.maps.Marker({
      position: pos, map: journeyMapInstance,
      icon: { path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW, scale: 5, fillColor: '#E05A1E', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 1 },
      title: 'You',
    });
  } else {
    window._giverMarker.setPosition(pos);
  }
}

// ── Demo Mode ─────────────────────────────────────────────────────────────────
const DEMO_WAYPOINTS = [
  { lat: 17.4390, lng: 78.3634 }, // Gachibowli start
  { lat: 17.4408, lng: 78.3658 },
  { lat: 17.4428, lng: 78.3685 },
  { lat: 17.4447, lng: 78.3710 }, // Priya pickup (HERE fires here)
  { lat: 17.4457, lng: 78.3732 },
  { lat: 17.4466, lng: 78.3749 },
  { lat: 17.4474, lng: 78.3762 }, // HITEC City destination
];

let demoActive  = false;
let demoTimers  = [];
let demoMapInst = null;
let demoMoveTimer = null;

function setDemoProgress(pct) {
  const el = document.getElementById('demo-bar-fill');
  if (el) el.style.width = pct + '%';
}

function clearDemoTimers() {
  demoTimers.forEach(clearTimeout);
  demoTimers = [];
  if (demoMoveTimer) { clearInterval(demoMoveTimer); demoMoveTimer = null; }
}

function demoAfter(ms, fn) {
  demoTimers.push(setTimeout(fn, ms));
}

function startDemoMode() {
  demoActive = true;
  document.getElementById('demo-toggle').classList.add('active');
  document.getElementById('demo-toggle').setAttribute('aria-pressed', 'true');
  document.getElementById('demo-banner').hidden = false;
  document.getElementById('content').classList.add('demo-open');
  setDemoProgress(0);

  // Bypass onboarding
  document.getElementById('onboarding').style.display = 'none';
  appEl.hidden = false;

  // Pre-fill as giver
  document.querySelector('.toggle-opt[data-role="giver"]').click();
  boxEl.value = 'leaving Koramangala at 9:00 AM for Whitefield';
  boxEl.dispatchEvent(new Event('input'));

  runDemoScript();
}

function stopDemoMode() {
  demoActive = false;
  clearDemoTimers();
  demoMapInst = null;
  window._giverMarker = null;

  document.getElementById('demo-toggle').classList.remove('active');
  document.getElementById('demo-toggle').setAttribute('aria-pressed', 'false');
  document.getElementById('demo-banner').hidden = true;
  document.getElementById('content').classList.remove('demo-open');
  document.getElementById('out').innerHTML = '';
  document.getElementById('inbox').innerHTML = '';
  document.getElementById('map').style.display = 'none';
  boxEl.value = '';
  boxEl.style.height = 'auto';
  setDemoProgress(0);
}

function runDemoScript() {
  const out = document.getElementById('out');

  // Step 1 — show parsed + match card immediately
  setDemoProgress(10);
  out.innerHTML = `
    <div class="result-card active-card pc-card-in">
      <div class="card-meta">
        <div class="meta-row">
          <span class="meta-label">Departure</span>
          <span class="meta-value" style="font-variant-numeric:tabular-nums;font-weight:700">9:00 AM</span>
        </div>
      </div>
      <div class="route-ribbon">
        <span class="r-dot r-dot-origin"></span>
        <span class="r-place-name">Gachibowli</span>
        <span class="r-line"><span class="r-line-fill"></span></span>
        <span class="r-place-name">HITEC City</span>
        <span class="r-dot r-dot-dest"></span>
      </div>
    </div>
    <div class="result-card strong-card pc-card-in" style="animation-delay:80ms">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:2px">
        <span class="badge badge-strong">Strong match</span>
        <span class="meta-value" style="font-variant-numeric:tabular-nums;font-weight:700">9:08 AM</span>
      </div>
      <div class="route-ribbon">
        <span class="r-dot r-dot-origin"></span>
        <span class="r-place-name">Narsingi Rd</span>
        <span class="r-line"><span class="r-line-fill"></span></span>
        <span class="r-place-name">HITEC City</span>
        <span class="r-dot r-dot-dest"></span>
      </div>
      <div class="card-meta">
        <div class="meta-row"><span class="meta-label">Rider</span><span class="meta-value">Priya S.</span></div>
        <div class="meta-row"><span class="meta-label">Pickup detour</span><span class="meta-value">0.4 km off route</span></div>
      </div>
    </div>
    <div class="result-card active-card pc-card-in" style="animation-delay:160ms">
      <div class="countdown-display">
        <div class="countdown-label">Leaving at 9:00 AM</div>
        <div class="countdown-time" id="deptCountdown">47m</div>
      </div>
      <button class="btn btn-depart" id="demoDepartBtn" style="margin-top:12px">I'm Leaving Now</button>
    </div>`;

  // Tick the demo countdown fast for visual effect
  let demoMins = 47;
  const cdEl = document.getElementById('deptCountdown');
  const cdTick = setInterval(() => {
    demoMins = Math.max(0, demoMins - 1);
    const el = document.getElementById('deptCountdown');
    if (!el || !demoActive) { clearInterval(cdTick); return; }
    el.textContent = demoMins > 0 ? `${demoMins}m` : 'NOW';
  }, 350);
  demoTimers.push(cdTick);

  document.getElementById('demoDepartBtn')?.addEventListener('click', () => {
    clearInterval(cdTick);
    runDemoJourney();
  });

  // Step 2 — Priya confirms (2.5s after step 1)
  demoAfter(2500, () => {
    if (!demoActive) return;
    setDemoProgress(28);
    showToast('Priya confirmed your ride ✓', 'She\'ll be at Narsingi Rd. Pickup at 9:08 AM.', 'match', 5500);
  });

  // Step 3 — pre-departure push (5s)
  demoAfter(5000, () => {
    if (!demoActive) return;
    setDemoProgress(42);
    showToast('Time to leave in 5 min', 'Tap "I\'m Leaving Now" when you start. Priya is ready.', 'alert', 6000);
  });
}

async function runDemoJourney() {
  if (!demoActive) return;
  clearDemoTimers();
  setDemoProgress(55);
  const out = document.getElementById('out');

  out.insertAdjacentHTML('afterbegin', `
    <div class="result-card active-card pc-card-in" id="journeyCard">
      <span class="badge badge-active">Live — sharing location</span>
      <div id="locationStatus" style="font-size:12px;color:var(--ink-soft);margin-top:6px">GPS active · 9:02 AM</div>
      <div id="journeyMap" style="width:100%;height:220px;border-radius:8px;margin-top:10px;background:var(--surface)"></div>
      <button class="btn btn-stop" style="margin-top:8px" onclick="stopDemoMode()">Stop sharing</button>
    </div>`);

  try { await loadGoogleMaps(); } catch { return; }
  const mapEl = document.getElementById('journeyMap');
  if (!mapEl || !window.google?.maps) return;

  demoMapInst = new google.maps.Map(mapEl, {
    zoom: 14,
    center: DEMO_WAYPOINTS[0],
    mapTypeControl: false, streetViewControl: false, fullscreenControl: false,
  });

  // Route polyline
  new google.maps.Polyline({
    path: DEMO_WAYPOINTS.map(w => ({ lat: w.lat, lng: w.lng })),
    map: demoMapInst, strokeColor: '#C84E17', strokeWeight: 3, strokeOpacity: 0.65,
  });

  // Priya's pickup pin
  new google.maps.Marker({
    position: DEMO_WAYPOINTS[3], map: demoMapInst,
    label: { text: 'Priya', fontSize: '11px', fontWeight: 'bold', color: '#fff' },
    icon: { path: google.maps.SymbolPath.CIRCLE, scale: 12, fillColor: '#36965A', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2 },
  });

  // Destination pin
  new google.maps.Marker({ position: DEMO_WAYPOINTS[6], map: demoMapInst, title: 'HITEC City' });

  // Giver (you) marker
  const giverMarker = new google.maps.Marker({
    position: DEMO_WAYPOINTS[0], map: demoMapInst,
    icon: { path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW, scale: 6, fillColor: '#C84E17', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2, rotation: 45 },
    title: 'You (Ravi)',
  });

  // Simulate GPS movement — one waypoint every 1.4s
  let wpIdx = 0;
  demoMoveTimer = setInterval(() => {
    if (!demoActive || wpIdx >= DEMO_WAYPOINTS.length - 1) {
      clearInterval(demoMoveTimer);
      return;
    }
    wpIdx++;
    const pos = { lat: DEMO_WAYPOINTS[wpIdx].lat, lng: DEMO_WAYPOINTS[wpIdx].lng };
    giverMarker.setPosition(pos);
    demoMapInst.panTo(pos);

    const statusEl = document.getElementById('locationStatus');
    if (statusEl) statusEl.textContent = `GPS active · 9:0${2 + wpIdx} AM`;

    // "Arriving soon" toast
    if (wpIdx === 2) {
      setDemoProgress(70);
      showToast('Approaching pickup', 'Priya, your ride arrives in ~2 min. Come to Narsingi Rd.', 'alert', 5000);
    }
    // "I'm here" toast
    if (wpIdx === 3) {
      setDemoProgress(85);
      showToast('You\'re here — Priya notified', 'She\'s on her way out. Look for her at Narsingi Rd.', 'match', 5500);
    }
    // Arrived
    if (wpIdx >= DEMO_WAYPOINTS.length - 1) {
      setDemoProgress(100);
      demoAfter(900, () => {
        showToast('Journey complete', 'Arrived at HITEC City · 9:09 AM. Location sharing stopped.', 'info', 7000);
        const jc = document.getElementById('journeyCard');
        if (jc) jc.innerHTML = `
          <span class="badge badge-strong">Journey complete ✓</span>
          <div style="margin-top:8px;font-size:13px;color:var(--ink-soft)">Arrived at HITEC City · 9:09 AM</div>
          <button class="btn btn-primary" style="margin-top:12px;width:100%" onclick="stopDemoMode()">Reset demo</button>`;
      });
    }
  }, 1400);
}

document.getElementById('demo-toggle').addEventListener('click', () => {
  if (demoActive) stopDemoMode(); else startDemoMode();
});

// Check URL for demo param
if (new URLSearchParams(location.search).get('demo') === 'true') {
  setTimeout(startDemoMode, 600);
}

// ── Theme toggle ─────────────────────────────────────────────────────────────
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const sun  = document.querySelector('.icon-sun');
  const moon = document.querySelector('.icon-moon');
  if (sun)  sun.style.display  = theme === 'dark'  ? 'none'  : '';
  if (moon) moon.style.display = theme === 'light' ? 'none'  : '';
}

(function initTheme() {
  const saved = localStorage.getItem('pc_theme');
  if (saved) {
    applyTheme(saved);
  } else {
    // Reflect the OS preference in the icon without overriding CSS
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const sun  = document.querySelector('.icon-sun');
    const moon = document.querySelector('.icon-moon');
    if (sun)  sun.style.display  = dark ? 'none' : '';
    if (moon) moon.style.display = dark ? ''     : 'none';
  }
})();

document.getElementById('theme-toggle').addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme')
    || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const next = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  localStorage.setItem('pc_theme', next);
});

// ── Share ─────────────────────────────────────────────────────────────────────
document.getElementById('app-share-btn').addEventListener('click', async () => {
  const url = 'https://plains-carpool.vercel.app/download';
  const title = 'Depart — Colleague Carpool';
  const text = 'Type your commute. Find a colleague going the same way. Free Android app.';
  if (navigator.share) {
    try { await navigator.share({ title, text, url }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  navigator.clipboard.writeText(url).then(() => {
    showToast('Link copied — share with colleagues');
  }).catch(() => showToast('plains-carpool.vercel.app/download'));
});

// ── Init ──────────────────────────────────────────────────────────────────────
ensurePushRegistered();
