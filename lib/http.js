// Global fetch timeout guard. Serverless functions have a hard wall-clock limit, so
// one hung upstream (Nominatim, OSRM, Gemini, Expo…) must not eat the whole budget.
// Wrapping globalThis.fetch once at boot is safer than trusting every call site to
// remember a signal, and callers that pass their own signal are left untouched.
const originalFetch = globalThis.fetch;

export function installFetchTimeout(defaultMs = 9000) {
  if (globalThis.__pcFetchTimeoutInstalled) return;
  globalThis.__pcFetchTimeoutInstalled = true;
  globalThis.fetch = (input, init = {}) => {
    if (init.signal) return originalFetch(input, init);
    return originalFetch(input, { ...init, signal: AbortSignal.timeout(defaultMs) });
  };
}
