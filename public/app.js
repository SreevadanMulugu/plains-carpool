let role = 'taker';
let lastText = ''; // cached so a disambiguation click can resubmit the original message with a clause appended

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

async function submit(text, overrides) {
  const out = document.getElementById('out');
  const btn = document.getElementById('post');
  if (!text.trim()) return;

  lastText = text;
  btn.disabled = true;
  out.innerHTML = `<div class="result-card">reading it…</div>`;

  const res = await fetch('/api/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, role, region: regionEl.value.trim(), overrides }),
  });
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
          ${m.flags?.length ? `<div class="flags">${m.flags.join(' · ')}</div>` : ''}
        </div>`;
    }
  }

  out.innerHTML = html;
  document.getElementById('box').value = '';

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
