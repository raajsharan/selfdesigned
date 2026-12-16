import { useContext, useEffect } from 'react';
import { UNSAFE_NavigationContext as NavigationContext } from 'react-router-dom';
import { armLeaveGuard } from '../../leaveGuard';

/**
 * Asks before the person leaves the page while `when` is true. The browser's own warning (beforeunload) only covers reloading and closing the tab; going to another page of the app is
 * a router navigation and needs this. `ask(go, stay)` shows the question and calls `go()` to carry on or `stay()` to cancel.
 *
 * It covers every way of moving inside the app: a menu link or a button (they call navigator.push / replace, wrapped here for as long as `when` is true: the app uses the plain
 * BrowserRouter, which has no blocker, useBlocker needs a data router) and the browser's Back and Forward buttons (see leaveGuard.js).
 */
export default function useLeaveGuard(when, ask) {
  const { navigator } = useContext(NavigationContext);
  useEffect(() => {
    if (!when || !navigator || typeof navigator.push !== 'function') return undefined;
    const { push, replace } = navigator;
    const { guard, disarm } = armLeaveGuard(ask);
    navigator.push = (...a) => guard(() => push.apply(navigator, a));
    navigator.replace = (...a) => guard(() => replace.apply(navigator, a));
    return () => { disarm(); navigator.push = push; navigator.replace = replace; };
  }, [when, navigator, ask]);
}
