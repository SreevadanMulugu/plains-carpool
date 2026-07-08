let role = 'taker';
let lastText = ''; // cached so a disambiguation click can resubmit the original message with a clause appended

// One-time identity capture — name+phone are sent with every submit for server-side
// dedup/notifications, but never shown to a matched counterpart (see server.js). Once
// saved, this panel never reappears — matches the "3-tap, minimal friction" model.
const onboardingEl = document.getElementById('onboarding');
const appEl = document.getElementById('app');

function getContact() {
  const raw = localStorage.getItem('pc_contact');
  return raw ? JSON.parse(raw) : null;
}

if (getContact()) {
  onboardingEl.style.display = 'none';
  appEl.style.display = 'block';
}

document.getElementById('saveContact').addEventListener('click', () => {
  const name = document.getElementById('name').value.trim();
  const phone = document.getElementById('phone').value.trim();
  if (!phone) return;
  localStorage.setItem('pc_contact', JSON.stringify({ name, phone }));
  onboardingEl.style.display = 'none';
  appEl.style.display = 'block';
  checkInbox();
});

// "You have match updates" — this IS the notification system (no real push/SMS/email
// exists yet, deliberately; see lib/cron.js). Surfaces whatever the daily re-match job
// found changed since this person last opened the app.
async function checkInbox() {
  const contact = getContact();
  if (!contact) return;
  const res = await fetch(`/api/inbox?phone=${encodeURIComponent(contact.phone)}`);
  const data = await res.json();

  // Store identity ID so push registration can use it without an extra round-trip
  if (data.identityId) {
    localStorage.setItem('pc_identity_id', data.identityId);
    registerPush(data.identityId); // no-op if already registered
  }

  const inboxEl = document.getElementById('inbox');
  if (!data.ok || !data.notifications.length) { inboxEl.innerHTML = ''; return; }

  const newCount = data.notifications.filter(m => m.isNew).length;
  const totalCount = data.notifications.length;
  const label = newCount > 0
    ? `${newCount} new match${newCount > 1 ? 'es' : ''}`
    : `${totalCount} match option${totalCount > 1 ? 's' : ''}`;
  inboxEl.innerHTML = `<div class="result-card pc-card-in"><span class="pill strong">${label}</span> tap to view & confirm</div>`;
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

// Shows all match options for a taker (from inbox) with Confirm / Skip buttons.
// Each notification has profileId (taker's) and matchedProfileId (giver's).
function showMatchOptions(notifications, contact) {
  const out = document.getElementById('out');
  if (!notifications.length) return;

  // Only show taker-side notifications (role-aware: giver notifications have no pickupEtaTime)
  const takerNotifs = notifications.filter(m => m.vehicle !== undefined || m.pickupEtaTime !== undefined || !m.vehicle);

  out.innerHTML = takerNotifs.map((m, i) => {
    const pillClass = m.verdict === 'strong match' ? 'strong' : 'possible';
    const confirmed = m.takerConfirmed;
    return `
      <div class="result-card" data-idx="${i}" style="${confirmed ? 'border-color:var(--accent)' : ''}">
        <span class="pill ${pillClass}">${m.verdict}</span>
        ${confirmed ? '<span class="pill strong" style="margin-left:6px">confirmed ✓</span>' : ''}
        ${m.candidate.firstName ? `<div class="row" style="margin-top:8px"><span class="label">driver</span><span class="value">${m.candidate.firstName}</span></div>` : ''}
        <div class="row"><span class="label">route</span><span class="value">${m.candidate.origin ?? '?'} → ${m.candidate.destination ?? '?'}</span></div>
        ${m.vehicle ? `<div class="row"><span class="label">look for</span><span class="value">${m.vehicle}</span></div>` : ''}
        ${m.pickupEtaTime ? `<div class="row"><span class="label">pickup time</span><span class="value">${m.pickupEtaTime}</span></div>` : ''}
        ${!confirmed ? `
        <div style="display:flex;gap:8px;margin-top:10px">
          <button class="confirm-match-btn" data-profile-id="${m.profileId}" data-matched-id="${m.matchedProfileId}"
            style="flex:1;background:var(--accent);margin:0">Confirm this ride</button>
          <button class="skip-match-btn" data-profile-id="${m.profileId}" data-matched-id="${m.matchedProfileId}"
            style="flex:0 0 auto;background:#6b7280;margin:0;padding:10px 14px">Skip</button>
        </div>` : `
        <div style="margin-top:8px;font-size:12px;color:var(--ink-soft)">
          Giver will be notified when they start. You'll get GPS updates automatically.
        </div>`}
      </div>`;
  }).join('');

  revealCards(out);

  // Confirm
  out.querySelectorAll('.confirm-match-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = 'Confirming…';
      await fetch('/api/match/taker-confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ takerProfileId: btn.dataset.profileId, giverProfileId: btn.dataset.matchedId }),
      });
      // Refresh to show confirmed state
      checkInbox();
      out.innerHTML = '<div class="result-card"><span class="pill strong">Confirmed ✓</span> You\'ll get GPS updates when your driver leaves.</div>';
      revealCards(out);
    });
  });

  // Skip
  out.querySelectorAll('.skip-match-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = '…';
      await fetch('/api/match/taker-skip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ takerProfileId: btn.dataset.profileId, giverProfileId: btn.dataset.matchedId }),
      });
      // Remove this card and reload inbox
      btn.closest('.result-card').style.opacity = '0.3';
      setTimeout(() => checkInbox(), 800);
    });
  });
}

// Google Maps JS API, loaded lazily with the card-free Demo Key served from the
// backend (never hardcoded into this static file) — this key is explicitly scoped by
// Google for client-side rendering, unlike a billing-backed key.
let mapsReadyPromise = null;
function loadGoogleMaps() {
  if (mapsReadyPromise) return mapsReadyPromise;
  mapsReadyPromise = fetch('/api/config').then(r => r.json()).then(cfg => {
    if (!cfg.googleMapsKey) throw new Error('no Google Maps key configured');
    return new Promise((resolve, reject) => {
      // With loading=async, the script's own onload can fire before google.maps is
      // actually ready to use — the documented-reliable signal is the `callback`
      // param, which Google's loader invokes only once the library is fully usable.
      window.__pcMapsReady = resolve;
      const script = document.createElement('script');
      script.src = `https://maps.googleapis.com/maps/api/js?key=${cfg.googleMapsKey}&loading=async&callback=__pcMapsReady`;
      script.async = true;
      script.onerror = reject;
      document.head.appendChild(script);
    });
  });
  return mapsReadyPromise;
}

let map = null, mapMarkers = [], mapPolyline = null;

function clearMapOverlays() {
  mapMarkers.forEach(m => m.setMap(null));
  mapMarkers = [];
  if (mapPolyline) { mapPolyline.setMap(null); mapPolyline = null; }
}

// Shows origin/destination markers and, if route coordinates are available, the
// actual road-path polyline — not scoring, purely a visual preview so the user can
// see at a glance whether a match's route makes sense.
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
    // route.js returns [lon, lat] pairs (GeoJSON order) — Maps wants {lat, lng}
    const path = routeCoordinates.map(([lon, lat]) => ({ lat, lng: lon }));
    mapPolyline = new google.maps.Polyline({ path, map, strokeColor: '#3B82F6', strokeWeight: 4 });
    path.forEach(p => bounds.extend(p));
  }
  if (!bounds.isEmpty()) map.fitBounds(bounds, 40);
}

const regionEl = document.getElementById('region');
regionEl.value = localStorage.getItem('pc_region') || 'Hyderabad, Telangana, India';
regionEl.addEventListener('change', () => localStorage.setItem('pc_region', regionEl.value.trim()));

document.querySelectorAll('.toggle-opt').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.toggle-opt').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    role = btn.dataset.role;
  });
});

// Real steps a submission actually goes through server-side (parse → geocode → route →
// match) — cycling through them gives an honest sense of progress instead of a single
// static label sitting there for however long the AI call takes (can genuinely run
// 15-90s on a slow model run; see project memory on gemma4 non-determinism).
const THINKING_STEPS = [
  'reading your message…',
  'checking the map…',
  'looking for a route…',
  'scoring possible matches…',
];

// Staggered fade/slide-in for whatever result cards just got rendered — purely a visual
// polish pass, doesn't touch any of the actual data/logic above it.
function revealCards(container) {
  container.querySelectorAll('.result-card').forEach((card, i) => {
    card.classList.add('pc-card-in');
    card.style.animationDelay = `${i * 60}ms`;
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
    void textEl.offsetWidth; // restart the CSS animation on the next tick
    textEl.textContent = THINKING_STEPS[i];
    textEl.classList.add('pc-fade-in');
  }, 1800);
  return timer;
}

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
      const options = data.options.map((o, i) => `<button class="pill-option" data-idx="${i}">${o.label}</button>`).join('');
      out.innerHTML = `
        <div class="result-card">
          <span class="pill possible">which one?</span> ${data.error}
          <div class="option-list">${options}</div>
        </div>`;
      revealCards(out);
      out.querySelectorAll('.pill-option').forEach(optBtn => {
        optBtn.addEventListener('click', () => {
          const chosen = data.options[Number(optBtn.dataset.idx)];
          // Pass the chosen point directly rather than hoping the model notices a
          // text hint and re-extracts a more specific name — confirmed real bug:
          // for geocoding-level ambiguity (e.g. "Yamjal"), the model just re-extracts
          // the same bare name every time regardless of an appended clause, so the
          // same ambiguity re-triggers instead of resolving.
          submit(lastText, { ...overrides, [data.field]: chosen });
        });
      });
      return;
    }
    const pill = data.needsInfo ? 'possible' : 'error';
    const label = data.needsInfo ? 'need more info' : 'error';
    out.innerHTML = `<div class="result-card"><span class="pill ${pill}">${label}</span> ${data.error}${data.needsInfo ? ' — add it and post again.' : ''}</div>`;
    revealCards(out);
    return;
  }

  const p = data.parsed;
  let html = `
    <div class="result-card">
      <div class="row"><span class="label">got it</span><span class="value">${p.origin ?? '?'} → ${p.destination ?? '?'} at ${p.time ?? '?'}</span></div>
    </div>`;

  if (data.matches.length === 0) {
    html += `<div class="result-card">no ${role === 'taker' ? 'drivers' : 'riders'} posted yet — you'll get notified the moment one matches.</div>`;
  } else {
    for (const m of data.matches) {
      const pillClass = m.verdict === 'strong match' ? 'strong' : m.verdict === 'possible match' ? 'possible' : 'weak';
      // Colleague carpool: taker sees giver's vehicle + expected pickup time.
      // Giver sees the taker's first name and a one-tap "Picked up" button — no PIN code
      // to exchange (that's Uber for strangers; these are known colleagues).
      const identityBlock = m.verdict === 'weak match' ? '' : role === 'taker'
        ? `
          ${m.candidate.vehicle ? `<div class="row"><span class="label">look for</span><span class="value">${m.candidate.vehicle}</span></div>` : ''}
          ${m.etaAtPickup ? `<div class="row"><span class="label">expected pickup</span><span class="value">${m.etaAtPickup}</span></div>` : ''}
        `
        : `
          <div class="row" style="margin-top:8px">
            <button class="confirm-btn" data-taker-id="${m.candidate.id}">Picked up ✓</button>
          </div>
        `;
      html += `
        <div class="result-card">
          <span class="pill ${pillClass}">${m.verdict}</span>
          <div class="row" style="margin-top:8px"><span class="label">route</span><span class="value">${m.candidate.origin ?? '?'} → ${m.candidate.destination ?? '?'}</span></div>
          ${m.routeAware ? `
          <div class="row"><span class="label">pickup off route</span><span class="value">${m.pickupOffRouteKm} km</span></div>
          <div class="row"><span class="label">dropoff off route</span><span class="value">${m.dropoffOffRouteKm} km</span></div>
          <div class="row"><span class="label">driver reaches you at</span><span class="value">${m.etaAtPickup ?? 'unknown'}</span></div>
          ` : ''}
          <div class="row"><span class="label">time gap</span><span class="value">${m.timeGapMin != null ? m.timeGapMin + ' min' : 'unknown'}</span></div>
          ${identityBlock}
          ${m.flags?.length ? `<div class="flags">${m.flags.join(' · ')}</div>` : ''}
        </div>`;
    }
  }

  // For givers with at least a possible match: show the "I'm Leaving" journey button
  // so they can start sharing live location with one tap.
  if (role === 'giver' && data.parsed?.id && data.matches.some(m => m.verdict !== 'weak match')) {
    html += `
      <div class="result-card" id="journeyCard">
        <div style="font-size:13px;color:var(--ink-soft);margin-bottom:8px">When you leave, tap to share live location with your rider:</div>
        <button id="leaveBtn" style="background:var(--accent);width:100%">I'm Leaving Now</button>
        <div id="locationStatus" style="font-size:12px;color:var(--ink-soft);margin-top:6px"></div>
      </div>`;
  }

  out.innerHTML = html;
  revealCards(out);
  document.getElementById('box').value = '';

  // Wire up journey button after innerHTML is set
  const leaveBtn = document.getElementById('leaveBtn');
  if (leaveBtn) {
    leaveBtn.addEventListener('click', () => {
      leaveBtn.disabled = true;
      leaveBtn.textContent = 'Sharing location…';
      startLocationSharing(data.parsed.id, document.getElementById('locationStatus'));
      const stopBtn = document.createElement('button');
      stopBtn.textContent = 'Stop Sharing';
      stopBtn.style.cssText = 'background:#991B1B;width:100%;margin-top:8px';
      stopBtn.addEventListener('click', () => {
        stopLocationSharing(data.parsed.id);
        document.getElementById('journeyCard').innerHTML = '<span class="pill strong">Location sharing stopped</span>';
      });
      document.getElementById('journeyCard').appendChild(stopBtn);
    });
  }

  if (role === 'giver') {
    out.querySelectorAll('.confirm-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const takerId = btn.dataset.takerId;
        // No PIN needed for colleague carpool — just a tap to confirm boarding
        const r = await fetch('/api/confirm-pickup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ giverProfileId: p.id, takerProfileId: takerId }),
        });
        const result = await r.json();
        btn.parentElement.innerHTML = result.ok
          ? '<span class="pill strong">on board ✓</span>'
          : '<span class="pill error">try again</span>';
      });
    });
  }

  // Rolling countdown — shows "You leave in 2h 15m" after posting, updating every minute.
  // Based on the AI-extracted departure time so the user can verify what the system parsed.
  if (p.time) {
    const [hh, mm] = (p.time.match(/(\d{1,2}):(\d{2})/) || [0,0,0]).slice(1).map(Number);
    if (!isNaN(hh)) {
      const updateCountdown = () => {
        const el = document.getElementById('deptCountdown');
        if (!el) return;
        const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
        const nowMin = now.getHours() * 60 + now.getMinutes();
        const deptMin = hh * 60 + mm;
        let diff = deptMin - nowMin;
        if (diff < 0) diff += 1440; // next day
        if (diff > 720) { el.textContent = ''; return; } // more than 12h away — hide
        const h = Math.floor(diff / 60), m = diff % 60;
        el.textContent = diff === 0 ? 'Leaving now!' : `Leaving in ${h > 0 ? h + 'h ' : ''}${m}m`;
      };
      out.insertAdjacentHTML('beforeend',
        `<div class="result-card" style="text-align:center">
           <div style="font-size:11px;color:var(--ink-soft);margin-bottom:4px">Scheduled departure: ${p.time}</div>
           <div id="deptCountdown" style="font-size:18px;font-weight:600;color:var(--accent)"></div>
         </div>`);
      updateCountdown();
      const cdTimer = setInterval(() => {
        if (!document.getElementById('deptCountdown')) clearInterval(cdTimer);
        else updateCountdown();
      }, 60_000);
    }
  }

  // Prefer previewing the top match's route (the giver's real path, whichever side
  // that is) — more informative than the submitter's own leg alone, since it's what
  // was actually scored. Falls back to the submitter's own origin→destination when
  // there's no match yet.
  const top = data.matches[0];
  if (top) {
    showRoutePreview({
      originPoint: role === 'taker' ? top.candidate.originPoint : p.originPoint,
      destPoint: role === 'taker' ? top.candidate.destPoint : p.destPoint,
      routeCoordinates: top.routeCoordinates,
    });
  } else {
    showRoutePreview({ originPoint: p.originPoint, destPoint: p.destPoint, routeCoordinates: data.routeCoordinates });
  }
}

document.getElementById('post').addEventListener('click', () => submit(document.getElementById('box').value));

// ── Push notifications ──────────────────────────────────────────────────────

let _configCache = null;
async function getConfig() {
  if (!_configCache) _configCache = fetch('/api/config').then(r => r.json());
  return _configCache;
}

function urlBase64ToUint8Array(base64String) {
  const pad = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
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
  } catch (e) {
    console.warn('[push] registration failed', e);
  }
}

// Called after login and on page load when already logged in
async function ensurePushRegistered() {
  const contact = getContact();
  if (!contact) return;
  // We need the identityId — fetch inbox which returns it indirectly by creating/fetching the identity
  // A simpler approach: store identityId in localStorage after first submit/inbox hit
  const cachedId = localStorage.getItem('pc_identity_id');
  if (cachedId) await registerPush(cachedId);
}

// Patch saveContact to register push
const _origSaveContact = document.getElementById('saveContact').onclick;
document.getElementById('saveContact').addEventListener('click', () => {
  // Give the contact save a moment to run, then try to register push
  setTimeout(() => ensurePushRegistered(), 500);
});

// ── Location sharing (giver) ────────────────────────────────────────────────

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
    if (statusEl) statusEl.textContent = 'Location not supported on this device';
    return;
  }
  if (locationTimer) return; // already sharing

  function sendUpdate(pos) {
    const { latitude: lat, longitude: lon } = pos.coords;
    fetch('/api/location/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId, lat, lon }),
    }).catch(() => {});
    if (statusEl) statusEl.textContent = `Sharing location · ${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}`;
    updateJourneyMap(lat, lon);
  }

  // Immediate first update
  navigator.geolocation.getCurrentPosition(
    pos => {
      sendUpdate(pos);
      fetch('/api/location/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId, lat: pos.coords.latitude, lon: pos.coords.longitude }),
      }).catch(() => {});
    },
    err => { if (statusEl) statusEl.textContent = 'Allow location to share with your rider'; },
    { enableHighAccuracy: true, timeout: 10000 }
  );

  // Then every 30s
  locationTimer = setInterval(() => {
    navigator.geolocation.getCurrentPosition(sendUpdate, () => {}, { enableHighAccuracy: true, timeout: 10000 });
  }, 30_000);
}

// Service-worker message: notification tapped → refresh inbox or start journey
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', e => {
    const { type, action, payload } = e.data || {};
    if (type === 'NOTIF_ACTION') {
      if (payload?.type === 'pre_departure' && (action === 'start' || !action)) {
        handleDepartureStart(payload.giverProfileId);
      } else if (payload?.type === 'here') {
        // Taker: giver is here — highlight the inbox
        const out = document.getElementById('out');
        if (out) {
          out.insertAdjacentHTML('afterbegin',
            `<div class="result-card pc-card-in" style="border-color:var(--accent)">
               <span class="pill strong">Your ride is here!</span> Head to pickup now.
             </div>`);
        }
      } else if (payload?.type === 'journey_done') {
        // Giver: auto-stopped — clear the journey card
        const jc = document.getElementById('journeyCard');
        if (jc) jc.innerHTML = '<span class="pill strong">Arrived — location sharing stopped ✓</span>';
      } else {
        checkInbox();
      }
    }
  });
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// Handle ?action=start_journey in URL (giver opened app via notification tap while app was closed)
(function handleUrlAction() {
  const params = new URLSearchParams(location.search);
  if (params.get('action') === 'start_journey') {
    const profileId = params.get('profileId');
    if (profileId && getContact()) {
      // Small delay so the app UI is fully rendered before starting
      setTimeout(() => handleDepartureStart(profileId), 800);
    }
    history.replaceState(null, '', '/'); // clean up the URL
  }
})();

// Called when giver confirms departure — shows a status card, live map, and starts GPS sharing.
// The map tracks the giver's position in real-time and shows all taker pickup waypoints.
async function handleDepartureStart(profileId) {
  if (!profileId || !getContact()) return;
  const out = document.getElementById('out');

  if (!document.getElementById('journeyCard')) {
    out.insertAdjacentHTML('afterbegin', `
      <div class="result-card" id="journeyCard">
        <span class="pill strong">Journey started</span>
        <div id="locationStatus" style="font-size:12px;color:var(--ink-soft);margin-top:6px">Starting GPS…</div>
        <div id="journeyMap" style="width:100%;height:220px;border-radius:8px;margin-top:10px;background:var(--bg-surface);display:none"></div>
        <button id="stopJourneyBtn" style="background:#991B1B;width:100%;margin-top:8px">Stop Sharing</button>
      </div>`);
    document.getElementById('stopJourneyBtn')?.addEventListener('click', () => {
      stopLocationSharing(profileId);
      if (journeyMapInstance) { journeyMapInstance = null; }
      document.getElementById('journeyCard').innerHTML = '<span class="pill strong">Location sharing stopped ✓</span>';
    });
  }

  startLocationSharing(profileId, document.getElementById('locationStatus'));

  // Render live map for giver — shows their position + taker pickup pins
  try { await loadGoogleMaps(); } catch { return; }
  const mapEl = document.getElementById('journeyMap');
  if (!mapEl || !google?.maps) return;
  mapEl.style.display = 'block';
  journeyMapInstance = new google.maps.Map(mapEl, {
    zoom: 13,
    mapTypeControl: false, streetViewControl: false, fullscreenControl: false,
    center: { lat: 17.4, lng: 78.4 },
  });

  // Fetch and pin each taker's pickup point on the map
  fetch(`/api/giver/pickups?profileId=${encodeURIComponent(profileId)}`)
    .then(r => r.json())
    .then(data => {
      if (!data.ok || !data.pickups?.length) return;
      const bounds = new google.maps.LatLngBounds();
      data.pickups.forEach((p, i) => {
        const pos = { lat: p.lat, lng: p.lon };
        new google.maps.Marker({
          position: pos,
          map: journeyMapInstance,
          label: { text: p.label, fontSize: '11px', fontWeight: 'bold' },
          icon: {
            path: google.maps.SymbolPath.CIRCLE,
            scale: 10,
            fillColor: '#10b981',
            fillOpacity: 1,
            strokeColor: '#fff',
            strokeWeight: 2,
          },
          title: `Pickup: ${p.label}`,
        });
        bounds.extend(pos);
      });
      if (!bounds.isEmpty()) journeyMapInstance.fitBounds(bounds, 60);
    }).catch(() => {});
}

let journeyMapInstance = null;

// Update the live map position as GPS updates come in
const _origSendUpdate = null;
function updateJourneyMap(lat, lng) {
  if (!journeyMapInstance) return;
  const pos = { lat, lng };
  journeyMapInstance.panTo(pos);
  if (!window._giverMarker) {
    window._giverMarker = new google.maps.Marker({
      position: pos, map: journeyMapInstance,
      icon: { path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW, scale: 5, fillColor: '#3B82F6', fillOpacity: 1, strokeWeight: 1 },
      title: 'You are here',
    });
  } else {
    window._giverMarker.setPosition(pos);
  }
}

ensurePushRegistered();
