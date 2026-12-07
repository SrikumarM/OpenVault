/**
 * The sub-path the app is served under: "" at the root, or e.g. "/keepass" (BASE_PATH at build time, next.config.mjs).
 * Next adds it to <Link>, the router and its own assets. Anything else that names a URL on this site (fetch, <a href>,
 * <img src>, a link to copy) goes through withBase.
 */
export const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export const withBase = (path: string): string => `${BASE_PATH}${path}`;
