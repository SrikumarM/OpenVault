# ADR-011: Organization settings, branding, address allowlist, and a calmer layout

**Status:** Accepted
**Date:** 2026-10-13
**Deciders:** Organization owner (product), maintainers (security)

## Context

The owner asked for the password manager to work like their other tool (Website-Monitor):

- **Settings:** a list of sections with a search, not tabs.
- **New organization settings:**
  - time zone, date format, locale and clipboard clearing;
  - an application name, logo, default theme, font and density;
  - minimum password length, sign-in attempts per minute, allowed CORS origins and an IP address allowlist;
  - one place for how long things are kept.
- **Every new setting is governed by roles and per-person rules.**
- **Layout:** an icon-only menu that each person can open out; a list instead of tabs on Users (with who is online); role cards only on Roles; one list on "Shared by me".
- **Vault fixes:**
  - "Vault settings" removed (the name is edited in the vault's details);
  - a recycle bin that is always red;
  - "Restore to All items";
  - a copy-password button that is always shown;
  - a template menu that does not close while scrolled;
  - audit pages instead of "Load more".

Before this, each organization setting had its own endpoint and its own column. Item history, the recycle bin and session idle time came from environment variables only. The organization's name is encrypted, so nothing could name or style the sign-in page.

## Decision

### 1. One registry of settings, one store

- **Declared once.** `packages/validation/src/settings.ts` lists each setting once. For each it gives:
  - the section, label and help;
  - a zod schema and a default;
  - the permission that may change it;
  - whether it is public;
  - how it is edited.
- **One registry for both sides.** The server checks every write against it, and the Settings page is built from it.
- **Stored on one row.** The values are a JSON object on the single `InstanceSettings` row (`settings`); an uploaded logo goes in `logo`.
- **Defaults keep old behaviour.** Item history, recycle-bin days and session idle minutes keep their environment value as the default, so an existing deployment behaves the same until someone changes it.
- **Unchanged settings.** These keep their own endpoints and simply appear in the new sections:
  - registration methods;
  - escrow;
  - the auto-lock limit;
  - audit retention.
- **API:**
  - `GET /settings` lists the values, the defaults, and whether you may change each one.
  - `PUT /settings/:key` and `DELETE /settings/:key` change or reset a value.
  - `POST /settings/logo` uploads the logo picture.
  - `GET /settings/public` and `GET /branding/logo` need no sign-in.
- **Recorded.** Every change is audited as `settings.update` / `settings.reset` with the old and new value.
- **Cached.** The server keeps the values for five seconds, because the allowlist and CORS read them on every request.

| Section | Settings | Permission |
|---|---|---|
| Organization | time zone, date format, locale, clipboard clearing (plus registration and escrow) | `organization.update` (H, step-up) |
| Branding and display | application name, logo, default theme, font, density | `settings.branding.manage` (M, new) |
| Security | minimum password length, sign-in attempts per minute, allowed origins, allowed addresses (plus the auto-lock limit) | `security.manage` (H, step-up) |
| Data retention | item history, recycle bin, unused sessions (plus audit retention, purge, forwarding) | `logs.manage_retention` (C, step-up) |

- **Menu actions.** Each section has an action, `settings.action.organization|registration|escrow|branding|security|retention`, and shows when the person holds its permission.
- **Who holds them.** Roles carry them as usual: Admin gets the non-critical ones, owners get all of them. A per-person Allow or Deny rule adds or removes one for one person.

### 2. What the settings do

- **Public settings and the first paint.** The sign-in page and every page read the public settings:
  - name, logo, theme, font, density;
  - formats;
  - clipboard time;
  - minimum password length.

  The web server fetches them for the first paint, so `<html>` already carries `data-theme`, `data-font` and `data-density` and the tab title is the application name. Nothing secret is public: the origins and addresses are not.
- **Theme.** "Automatic" follows the device through CSS alone. Each person may override the organization's default in Preferences; the choice is kept in the browser and applied before the first paint by a nonce-carrying script.
- **Font.** The four fonts are self-hosted by `next/font` and not preloaded, so a browser downloads only the one in use.
- **Density.** Compact sets a smaller root font size, so every rem-based control, gap and text shrinks together.
- **Minimum password length: checked in the browser only.** The server never sees a password (only a derived key of fixed length), so it cannot check length. The setting is published and every password form applies it. A modified client could skip it, as with every other password rule.
- **Sign-in attempts per minute.** This replaces the hardcoded 30 per minute per address on sign-in.
- **Allowed CORS origins.** The app is same-origin and needed no CORS. Listed origins now get CORS answers with credentials, and the Origin check accepts them. The CSRF token and the session cookie are still required.
- **Allowed addresses (whole app, sign-in included).**
  - **Refused requests.** When the list is not empty, a request from another address gets `403 IP_NOT_ALLOWED`.
  - **What stays open.** Health checks, and the sign-in page's name and look (the web server asks for them from its own address; they hold nothing secret).
  - **Lock-out guard.** Saving a list that leaves out your own address is refused (`409 WOULD_LOCK_OUT`).
  - **Emergency switch.** `IP_ALLOWLIST_DISABLED=true` turns the list off.
  - **Audit.** Refusals are audited once a minute per address.
  - **Depends on the proxy count.** The client address is `req.ip`, so `TRUST_PROXY_HOPS` must match the proxies in front:
    - the web container appends the address connecting to it, so it is one hop: 1 when clients reach it directly, 2 behind one proxy (Caddy, nginx);
    - a client's own `X-Forwarded-For` therefore never decides the address (corrected after ADR-019's review: Next passed the header on unchanged).
- **Clipboard.** Copied passwords are cleared after the organization's number of seconds, only if the clipboard still holds them; 0 never clears.
- **Formats.** Dates and times use the organization's locale, time zone and date style everywhere.

### 3. Layout

- **Settings and Users:** a list of sections down the left, with a search above it; on a phone it is a scrolling row.
- **Users** gains an **Online** list:
  - people seen in the last five minutes (or the idle time, if shorter);
  - when they were last active and from which address;
  - it refreshes every 30 seconds;
  - the usual row menu: Details, Sign out everywhere, Reset two-step, Suspend.
- **The menu** starts icon-only on wide screens. "Expand menu" opens it out, and the choice is kept in the browser. "New item" left the menu: it is on the vault page and in the finder.
- **Roles** shows role cards. Roles are given in each person's panel in Users; the second place to do it is gone.
- **Shared by me** is one list per vault: its sharing rules first, then what it shares, each marked "direct" or "via rule". One "New share" menu offers both.
- **The audit log** pages: numbers, first/previous/next/last, "Showing 51–100 of 1,234", 25/50/100 per page, kept in the address with the filters. Its retention controls moved to Settings → Data retention.

## Options considered

- **A logo from any URL.** Rejected. The page's image policy only allows its own site; loosening it would let any site be loaded and learn who opens the app. Uploads (redrawn as PNG) and library icons cover it.
- **Allowed addresses for sign-in only.** Rejected by the owner: a stolen session from elsewhere would keep working.
- **A key-value table per setting.** Not needed: one row, one JSON object, checked by one registry is simpler and keeps the history in the audit log.
- **Checking password length on the server.** Impossible without the server seeing passwords.

## Consequences

- An organization changes these settings in seconds, without a restart or redeploy. The audit log records who changed what.
- The allowlist can lock people out of the whole app. The lock-out guard protects the person saving it, and the environment switch is the way back.
- **To revisit:**
  - a per-person time zone;
  - editing the colour palette;
  - ending one of someone's sessions (today only all of them).
