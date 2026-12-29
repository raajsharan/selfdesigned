import axios from 'axios';

export const TOKEN_KEY = 'inv_token';
const api = axios.create({ baseURL: '/api', timeout: 120000 });

api.interceptors.request.use((cfg) => {
  const t = localStorage.getItem(TOKEN_KEY);
  if (t) cfg.headers.Authorization = `Bearer ${t}`;
  return cfg;
});

// A GET (a list, a dialog's defaults, a download) that failed because the server or the connection was briefly unavailable is tried again, twice at most: after 400 ms,
// then after 1200 ms. Only when there was no answer at all (network error) or a gateway said 502, 503 or 504. Never a POST / PUT / PATCH / DELETE (the change may already
// have been made), never a cancelled request, a timeout, a 4xx or a plain 500 (the server understood the request and failed: asking again gives the same answer).
// A Retry-After header of up to 3 seconds is honoured; a longer one is not worth making the user wait for, so the error is shown at once.
const RETRY_PAUSES_MS = [400, 1200];
const RETRY_STATUS = [502, 503, 504];
const MAX_RETRY_AFTER_S = 3;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Milliseconds to wait before retry number `done + 1` of a failed request, or null when it must not be retried. */
export function retryDelay(err, done) {
  const cfg = err?.config;
  if (!cfg || String(cfg.method || 'get').toLowerCase() !== 'get') return null;
  if (axios.isCancel(err) || err.code === 'ERR_CANCELED' || cfg.signal?.aborted) return null;
  if (done >= RETRY_PAUSES_MS.length) return null;
  const res = err.response;
  if (res) { if (!RETRY_STATUS.includes(res.status)) return null; } else if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') return null;
  let wait = RETRY_PAUSES_MS[done];
  const after = Number(res?.headers?.['retry-after']);
  if (Number.isFinite(after) && after > 0) { if (after > MAX_RETRY_AFTER_S) return null; wait = Math.max(wait, after * 1000); }
  return wait;
}

api.interceptors.response.use((r) => r, async (err) => {
  const done = err?.config?.__retries || 0;
  const wait = retryDelay(err, done);
  if (wait !== null) {
    await sleep(wait);
    err.config.__retries = done + 1;
    return api.request(err.config);   // a failure of this attempt comes back through here with the count raised
  }
  // An expired / revoked token anywhere sends the user back to the sign-in page.
  if (err.response?.status === 401 && !String(err.config?.url).includes('/auth/login')) {
    localStorage.removeItem(TOKEN_KEY);
    if (location.pathname !== '/login') location.assign('/login');
  }
  return Promise.reject(err);
});

/** True when a failed start-up check of the saved token (GET /auth/me) says nothing against the token: a busy server, a database blip, a gateway page, a network error. Only a 401 or 403 ends the session. */
export const keepsSession = (err) => { const s = err?.response?.status; return s !== 401 && s !== 403; };

const BUSY = 'The server is busy or restarting. Please try again in a moment.';
/** Human-readable message from an API error. A 500 carries a reference (`ref`): it is shown so the error can be found in the server log. */
export const errMsg = (e) => {
  const d = e?.response?.data;
  const status = e?.response?.status;
  const ref = d?.ref ? ` (ref ${d.ref})` : '';
  if (d?.details && Array.isArray(d.details) && d.details[0]?.message) return `${d.error}: ${d.details.map((x) => `${x.field} ${x.message}`).join('; ')}${ref}`;
  if (status === 503 && d?.retryable) return d.error || 'The database connection failed for a moment. Please try again.';
  if (RETRY_STATUS.includes(status) && !d?.error) return BUSY;   // a gateway page (nginx) instead of the API's JSON
  return `${d?.error || e?.message || 'Something went wrong'}${ref}`;
};

/** Download a file endpoint with the auth header (plain <a href> links cannot send it). */
export async function download(path, filename, params) {
  const r = await api.get(path, { params, responseType: 'blob' });
  const url = URL.createObjectURL(r.data);
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The message of a failed download(): the server's JSON error arrives as a Blob there, so it is read first (otherwise only "Request failed with status code 403" is left). */
export async function downloadErrMsg(e) {
  const d = e?.response?.data;
  if (typeof Blob !== 'undefined' && d instanceof Blob) {
    try { return errMsg({ message: e.message, response: { status: e.response.status, data: JSON.parse(await d.text()) } }); } catch { /* not JSON: the generic message below */ }
  }
  return errMsg(e);
}

export default api;
