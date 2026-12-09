"use client";

import { useMemo, useSyncExternalStore } from "react";

/**
 * Page state kept after the # in the URL. Browsers never send that part to
 * the server, so a wallet address kept there stays out of our host's request
 * logs while the link can still be bookmarked and shared.
 */

function subscribe(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  window.addEventListener("popstate", onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
    window.removeEventListener("popstate", onChange);
  };
}

/** The current #key=value&… parameters; empty during server rendering. */
export function useHashParams(): URLSearchParams {
  const hash = useSyncExternalStore(
    subscribe,
    () => window.location.hash,
    () => "",
  );
  return useMemo(() => new URLSearchParams(hash.replace(/^#/, "")), [hash]);
}

/** `path#key=value&…` */
export function hashHref(path: string, params: Record<string, string>): string {
  return `${path}#${new URLSearchParams(params)}`;
}

/**
 * Move to new hash parameters on the current path, dropping any query string.
 * `replace` swaps the current history entry instead of adding one.
 */
export function setHashParams(params: Record<string, string>, { replace = false } = {}) {
  const url = hashHref(window.location.pathname, params);
  if (replace) window.history.replaceState(null, "", url);
  else window.history.pushState(null, "", url);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}
