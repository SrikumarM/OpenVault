# ADR-015: Start page, passkeys that unlock, an organization background lock, and a layout for laptops

**Status:** Accepted (partly supersedes ADR-014's "the passphrase opens the vault")
**Date:** 2026-10-14
**Deciders:** Organization owner (product), maintainers (security, design)

## Context

- **Passkeys and the passphrase.** ADR-014 made a separate vault passphrase win over a passkey: a passkey sign-in stopped at "Vault locked". The owner wants it the other way round. The checkbox "Also sign in and unlock my vault with it", ticked when the passkey was registered, is the person's choice. Such a passkey should open the vault. Changing the vault passphrase should then ask for the current one, so that someone at an unlocked screen cannot replace it.
- **Background lock for everyone.** "Also lock when this tab has been in the background" was only a personal preference. Organizations want to switch it on for everyone.
- **Start page.** Everyone landed in the vault. People want to pick their own start page, with Overview as the default.
- **Laptops.** The app was tuned on large monitors.
  - **Window size:** a 1920×1080 laptop at 150 % scaling gives a window of about 1280×650 CSS pixels.
  - **Text and buttons:** the Roles "built in" badge wrapped onto two lines, the Roles table scrolled sideways, and "New share" broke onto two lines and was cut off.
  - **The menu:** it jumped back to the top whenever a page was picked, and its icon-only form was cramped. The footer, the scrollbar arrows and the collapse button took most of the height.
- **Item details.** The copy button beside the item's title crowded the header and repeated the copy buttons on each field.

## Decision

### Passkeys that unlock (`lib/session.tsx`)

- **Sign-in.**
  - A passkey sign-in that returns the passkey's PRF output, and has an envelope, opens the vault, whether or not the account has a separate passphrase. The envelope is the Account Key wrapped under that PRF output.
  - If that passkey cannot open the vault (no PRF output on this device, or a bad envelope), an account with a passphrase waits at "Vault locked". An account without one is signed out with an error, as before.
- **Lock screen.** "Unlock with a passkey" is offered again for accounts with a separate passphrase.
- **What the passkey holds.** Only passkeys registered with the box ticked hold an envelope. A passkey registered without it is only a second factor and never opens the vault.
- **Changing the passphrase.**
  - "Change your vault passphrase" now asks for the **current vault passphrase**. The browser checks it by unwrapping the account's keys with it (`GET /auth/keys` + `unlockAccount`).
  - The account password is still asked in the popup (step-up) and must differ from the new passphrase.
  - The dialog says that passkeys registered to unlock keep doing so.
  - The check runs in the browser, because the server never sees the passphrase (zero knowledge). It stops someone at an unlocked screen using the app. It does not stop someone who can run code in that tab, who already has the open Account Key.

### Organization background lock

- **The setting.** `security.background_lock_minutes`, shown as the **Background lock** card in Settings → Security. Like the personal control, it is a checkbox, "Lock every tab that has been in the background for", plus a time (1, 5, 15, 30 or 60 minutes). It needs `security.manage`; unchecked (0) means each person decides. `GET /policy` returns it as `backgroundLockMinutes`.
- **What people see.** When it is set, everyone's "Also lock when this tab has been in the background" is on and greyed out. The time list stops at the organization's minutes, so a person can choose a shorter time but not a longer one, and cannot turn it off.

### Start page

- **Preference.** Settings → Preferences → **Start page**. It is per browser, like theme, font and density (`localStorage pm.landing`).
- **Choices.** Any page in the person's menu, plus "the vault you opened last". The default is Overview (`/dashboard`).
- **Where it applies.** Sign-in, unlock, two-step enrolment at sign-in, and `/`.
- **Exceptions.** Account setup and first sign-in still go to the vault, which starts with "Create your first vault".
- **Safety.** Only an in-app path such as `/x/y` is accepted (`isLandingPath`). A page the person cannot open falls back to the first page in their menu, as every page already does.

### Laptop layout

- **Rem sizes.** Below 1440 px wide or 760 px tall, the root font size is 15 px instead of 16 px, or 13.5 px instead of 14 px in compact. Every size in rem steps down together, so a laptop shows about what a monitor does at 100 %.
- **Menu width.** The expanded menu is 248 px below 1536 px (268 px above).
- **Buttons and badges.** They never break their words (`whitespace-nowrap`). Page-header actions keep their size and wrap below the title when space runs out.
- **Roles table.** "Built in" or "Custom" sits beside the role's name instead of in its own column, the description wraps to at most two lines, and the table fits without sideways scrolling.

### The menu

- **Remembered while you move around.** Every page draws its own frame, so the menu used to be rebuilt from scratch each time. A module-level memory now keeps, for the life of the tab:
  - whether it is icon-only;
  - how far it was scrolled;
  - which groups are folded.

  Picking a page keeps the menu where it was. If the page is out of sight (opened from the finder, say), it is scrolled just into view.
- **Collapse handle.** Expand and collapse is now a small round handle on the menu's edge (still "Expand menu" / "Collapse menu"), not a row in the footer.
- **Icon-only footer.** In icon-only mode the footer is just the avatar, Lock and Sign out as quiet icons, under a rule. With names, it is who you are, then Lock and Sign out on one row.
- **Scrolling.** Icon-only mode has no scrollbar (it still scrolls by wheel, touch and keys). The list fades at its top and bottom edges, so a cut-off row reads as "more this way". Icon-only items are 40 × 40 squares.

### Item details

The copy button beside the title is gone. Each field keeps its own copy button, and the list row keeps "Copy password".

## Options considered

| Topic | Chosen | Not chosen, and why |
|---|---|---|
| Passkey and passphrase | The registration checkbox decides | ADR-014's "passphrase always": it overrode a choice the person had made explicitly |
| Proof for a passphrase change | The current passphrase, checked in the browser | A server check: impossible, because the server never learns the passphrase |
| Start page storage | Per browser | Per account on the server: needs a schema change, and the other appearance preferences are per browser too |
| Laptop scaling | Root font size by media query | CSS `zoom`: blurs text and breaks pointer maths; a second set of breakpoints for every component: far more code |
| Menu memory | Module memory, per tab | Moving the frame into a shared layout: a larger restructuring of every page; sessionStorage: survives reloads, but a reload locks the vault and lands on the start page anyway |

## Consequences

- People with a separate passphrase and an unlocking passkey sign in in one step on that device. The passphrase still guards every other device and the lock screen without a passkey.
- An organization can require tabs to lock after some time in the background, for everyone.
- The Playwright suites set `pm.landing=/vault` in their `storageState`, because they were written to start in the vault.
- To revisit: move the frame into a route-group layout, so the menu is not rebuilt per page at all.
