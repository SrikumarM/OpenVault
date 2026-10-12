# Sharing

Status: **Draft (Phase 0).** Builds on `CRYPTOGRAPHY.md` §4 and `AUTHORIZATION.md`.

## Two checks, both required

A share succeeds only if the **server** grants access (permission and policy) and the recipient holds a **key envelope** that decrypts the vault key. Removing either one ends access to new data.

## Share to an active user

1. The sharer's client fetches the recipient's public key and shows its fingerprint.
2. The client encrypts the vault key to that public key (ephemeral ECDH, HKDF, AES-GCM) and uploads a `KeyEnvelope`.
3. The server creates the `Grant` rows (with optional expiry) and writes an audit event.

## Share to a user who has not activated yet

The recipient has no public key, so no envelope can exist. The share is stored as `Invitation(kind=SHARE)` holding only the target and permissions. After the user activates and has a key pair, the sharer (or any member with `vault.share`) is prompted to finish it by uploading the envelope. Until then, the recipient sees the share as pending and gets no data.

## Revocation

1. The server deletes the member's grants and envelopes immediately.
2. For a vault, the client then **rotates the vault key**: a new VK, all DEKs re-wrapped, and new envelopes for the remaining members.
3. Copies the member already decrypted cannot be erased. This is stated in the UI and in `THREAT-MODEL.md`.

## Field-level permissions (MVP)

The item has one DEK, so field restrictions (hide, no reveal, no copy) are enforced by server policy and the UI, not by cryptography. A member with a decryptable item key can technically read every field. Per-field keys for fields marked "separately shareable" are planned for V2.

## Key verification

Fingerprints are shown at share time. A changed fingerprint for a known user is flagged as a warning and audited. A signed key directory is a later hardening step.

## Tests required

Share, accept, revoke and rotate; an expired share denies; a pending share gives no data; a swapped public key is detected through the fingerprint; a removed member cannot decrypt new revisions after rotation.

## Shared by me: directly and by rules

"Shared by me" has two tabs:

- **Shared directly:** whole vaults, folders and items, with who has them and until when. **New share** starts one from here.
- **Shared by rules:** share the items of a vault (or a folder) that match conditions (title, username, tag, website) with chosen people. The browser finds the matches and shares each item as an ordinary item share. **Sync** shares what matches since, after a preview. Items that no longer match keep being shared unless you tick "Stop sharing them" (each then gets a new key). Each person's key fingerprint is checked against the one pinned in the rule before anything is shared with them. See [ADR-010](adr/010-everyday-administration.md).
