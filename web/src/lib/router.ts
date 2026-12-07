/** A tiny history router. Fragments are read once on load and kept in memory. */
import { signal } from '@preact/signals';

export interface Location {
  path: string;
  query: URLSearchParams;
  hash: string;
}

const read = (): Location => ({ path: location.pathname, query: new URLSearchParams(location.search), hash: location.hash.slice(1) });

export const route = signal<Location>(read());

export function navigate(to: string, o: { replace?: boolean } = {}): void {
  // The same address again (Your links clicked twice) replaces, so Back isn't needed once per click.
  if (o.replace || to === location.pathname + location.search + location.hash) history.replaceState(null, '', to);
  else history.pushState(null, '', to);
  route.value = read();
  window.scrollTo(0, 0);
}

/** Remove the key from the address bar after reveal, so it doesn't linger in history or screenshots. */
export function dropFragment(): void {
  history.replaceState(null, '', location.pathname + location.search);
}

window.addEventListener('popstate', () => {
  route.value = read();
});

/** A link pasted into the same tab only changes the fragment: start that page over with the new key. Only a whole
 *  link key does that; any other fragment (an in-page anchor) leaves a revealed secret where it is. An invite or
 *  reset link does too: those pages read their token once, as they load (screens/auth). */
window.addEventListener('hashchange', () => {
  const path = location.pathname;
  if (((path.startsWith('/s/') && /^#[A-Za-z0-9_-]{22}$/.test(location.hash)) || (path.startsWith('/a2/') && /^#[A-Za-z0-9_-]{43}$/.test(location.hash))) || ((path === '/invite' || path === '/reset') && location.hash.length > 1)) {
    location.reload();
  }
});

/** An invite's or reset's token, read once from the address bar and moved to this tab's sessionStorage, so it isn't
 *  left in history but a reload (a phone returning from the authenticator app) still finds it. `forgetTabToken`
 *  once it's used or no longer works. */
export function tabToken(path: string): string {
  if (location.pathname !== path) return '';
  const key = `cx-token:${path}`;
  const fromUrl = location.hash.slice(1);
  try {
    if (fromUrl) sessionStorage.setItem(key, fromUrl);
  } catch {
    /* storage off: a reload can't find it, as before */
  }
  if (fromUrl) history.replaceState(null, '', path);
  try {
    return fromUrl || sessionStorage.getItem(key) || '';
  } catch {
    return fromUrl;
  }
}

export function forgetTabToken(path: string): void {
  try {
    sessionStorage.removeItem(`cx-token:${path}`);
  } catch {
    /* nothing kept */
  }
}

/** Secret, request and receipt IDs: 10 base62 characters. Anything else never reaches the API. */
export const isId = (v: string): boolean => /^[0-9A-Za-z]{10}$/.test(v);

/** Asked before an in-app link leaves the page (a passphrase shown only now and not yet copied): resolves whether to
 *  go. Returns a function that removes it. */
let leaveGuard: (() => Promise<boolean>) | null = null;
export function guardLeave(ask: () => Promise<boolean>): () => void {
  leaveGuard = ask;
  return () => {
    if (leaveGuard === ask) leaveGuard = null;
  };
}

/** Same-origin <a href> clicks navigate without a page load. */
document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element | null)?.closest?.('a');
  if (!a || a.target || a.hasAttribute('download') || a.getAttribute('rel')?.includes('external')) return;
  const href = a.getAttribute('href');
  if (!href || !href.startsWith('/') || href.startsWith('//') || href.startsWith('/api/')) return;
  e.preventDefault();
  const ask = leaveGuard;
  if (!ask) return navigate(href);
  void ask().then((go) => {
    if (!go) return;
    if (leaveGuard === ask) leaveGuard = null;
    navigate(href);
  });
});

export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split('/');
  const s = path.split('/');
  if (p.length !== s.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) {
      try {
        out[p[i].slice(1)] = decodeURIComponent(s[i]);
      } catch {
        return null; // a malformed %-escape: no route
      }
    }
    else if (p[i] !== s[i]) return null;
  }
  return out;
}
