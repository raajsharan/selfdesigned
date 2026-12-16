import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import api, { TOKEN_KEY, errMsg, keepsSession } from '../api/client';

const Ctx = createContext(null);
export const useAuth = () => useContext(Ctx);

const LOCK_KEY = 'inv_locked';
const IDLE_MS = 15 * 60 * 1000;   // lock the screen after 15 minutes without activity
const readLocked = () => { try { return sessionStorage.getItem(LOCK_KEY) === '1'; } catch { return false; } };
const writeLocked = (v) => { try { v ? sessionStorage.setItem(LOCK_KEY, '1') : sessionStorage.removeItem(LOCK_KEY); } catch { /* storage unavailable */ } };

export function AuthProvider({ children }) {
  const [state, setState] = useState({ loading: !!localStorage.getItem(TOKEN_KEY), user: null, pages: new Set(), canWrite: false, unavailable: null });
  const [locked, setLocked] = useState(readLocked);
  const lastActive = useRef(Date.now());

  const apply = (d) => setState({ loading: false, user: d.user, pages: new Set(d.pages), canWrite: d.can_write, unavailable: null });

  /** Checks the saved token. Only a 401 / 403 ends the session; a busy server or a database blip keeps the token and offers "Try again" (`unavailable` holds the message). */
  const checkSession = useCallback(() => {
    setState((s) => ({ ...s, loading: true, unavailable: null }));
    api.get('/auth/me').then((r) => apply(r.data)).catch((e) => {
      if (keepsSession(e)) setState((s) => ({ ...s, loading: false, unavailable: errMsg(e) }));
      else { localStorage.removeItem(TOKEN_KEY); setState((s) => ({ ...s, loading: false })); }
    });
  }, []);
  useEffect(() => { if (localStorage.getItem(TOKEN_KEY)) checkSession(); }, [checkSession]);

  const lock = useCallback(() => { writeLocked(true); setLocked(true); }, []);
  const login = useCallback(async (email, password) => {
    const r = await api.post('/auth/login', { email, password });
    localStorage.setItem(TOKEN_KEY, r.data.token);
    writeLocked(false); setLocked(false); lastActive.current = Date.now();
    apply(r.data);
  }, []);
  /** Re-checks the signed-in user's password; a wrong password leaves the screen locked. */
  const unlock = useCallback((password) => login(state.user.email, password), [login, state.user]);
  const logout = useCallback(() => { localStorage.removeItem(TOKEN_KEY); writeLocked(false); setLocked(false); setState({ loading: false, user: null, pages: new Set(), canWrite: false, unavailable: null }); }, []);

  // Idle auto-lock while signed in.
  useEffect(() => {
    if (!state.user || locked) return undefined;
    const touch = () => { lastActive.current = Date.now(); };
    const events = ['mousemove', 'mousedown', 'keydown', 'scroll', 'touchstart'];
    events.forEach((e) => window.addEventListener(e, touch, { passive: true }));
    const timer = setInterval(() => { if (Date.now() - lastActive.current > IDLE_MS) lock(); }, 5000);
    return () => { events.forEach((e) => window.removeEventListener(e, touch)); clearInterval(timer); };
  }, [state.user, locked, lock]);

  /** Replace the signed-in user's details after a profile edit (the API returns the fresh profile). */
  const setUser = useCallback((user) => setState((s) => ({ ...s, user })), []);

  const value = useMemo(() => ({ ...state, locked: !!state.user && locked, login, logout, lock, unlock, setUser, retrySession: checkSession, has: (p) => state.pages.has(p) }), [state, locked, login, logout, lock, unlock, setUser, checkSession]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
