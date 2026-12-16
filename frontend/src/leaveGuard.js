// Lets a page that holds unsaved work ask before the person moves away inside the app by the browser's Back / Forward buttons (the menu links and buttons are guarded by the page
// itself, see pages/WeeklyStatus/useLeaveGuard.js). The app uses the plain BrowserRouter, which has no blocker: when popstate fires the browser has already moved and the router's own
// listener turns that into a page change, which would drop the page's state. So this module is imported by main.jsx BEFORE the router is mounted: its popstate listener is then the
// first one to run, and while a page is armed it stops the router from seeing the move, undoes the move, asks, and repeats the move only when the person agreed.
// Nothing happens when no page is armed.
let armed = null;   // { here, ask, asking } of the page that wants to be asked

const idx = () => { const s = window.history.state; return s && Number.isInteger(s.idx) ? s.idx : 0; };   // the router's position in the session history

/** Runs `run` only after the person agreed (`ask(go, stay)` shows the question); one question at a time. */
function guard(run) {
  if (!armed || armed.asking) return;
  const g = armed; g.asking = true;
  g.ask(() => { g.asking = false; run(); }, () => { g.asking = false; });
}

let undoing = false; let leaving = false;
function onPop(e) {
  if (leaving) { leaving = false; return; }                                        // the move the person agreed to: the router handles it
  if (undoing) { undoing = false; e.stopImmediatePropagation(); if (armed) armed.here = idx(); return; }   // our own undo: the router never needs to know
  if (!armed) return;
  const delta = idx() - armed.here;
  if (delta === 0) return;
  e.stopImmediatePropagation();
  undoing = true; window.history.go(-delta);
  guard(() => { leaving = true; window.history.go(delta); });
}
if (typeof window !== 'undefined') window.addEventListener('popstate', onPop, true);

/** Starts asking. `ask(go, stay)` shows the question. Returns { guard, disarm }: `guard(run)` for the page's own moves, `disarm()` when the page has nothing unsaved or goes away. */
export function armLeaveGuard(ask) {
  const mine = { here: idx(), ask, asking: false };
  armed = mine;
  return { guard, disarm: () => { if (armed === mine) armed = null; } };
}
