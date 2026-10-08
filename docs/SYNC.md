# Synchronization

Status: **Draft (Phase 0).**

## Model

- Every `Item` and `Folder` has a server-assigned integer `revision`. Each vault has a monotonically increasing change cursor.
- A client uploads a change with the `baseRevision` it started from. If `baseRevision` is not the current revision, the server rejects it with `409 CONFLICT` and returns the current ciphertext and revision. The server never overwrites silently.
- The server cannot merge, because it cannot read the data. Merging happens on the client, after decryption.
- Deletes are tombstones (`deletedAt`) so offline clients learn about them. A retention job purges old tombstones.

## Cursor

Every write to a vault increments `Vault.revision` inside the same transaction (this row lock serializes writers) and stamps the changed row with that value as `seq`. The cursor is simply the last `seq` a client has seen, so pages never skip or repeat a change.

## Pull

`GET /vaults/:id/changes?cursor=<n>` returns items, folders and tombstones changed after the cursor, plus the new cursor. Results are paginated. The server checks vault access on every call.

## Push

`PUT /items/:id` with `{ baseRevision, wrappedDek, payloadCt, keyVersion }`. The AAD of the payload includes the new revision (`CRYPTOGRAPHY.md` §3), so the client computes `baseRevision + 1` when encrypting. The server accepts only that exact value.

## Conflict handling (client)

| Case | Behaviour |
|---|---|
| Different fields changed on each side | Automatic field-level merge after decrypting both versions |
| Same field changed on both sides | The user chooses, and the other version is kept in history |
| Edit versus delete | The user chooses restore or delete |
| Key version changed (vault key rotated) | Re-fetch the envelope, re-wrap the DEK, retry |

## Offline

An encrypted offline cache is optional and arrives after the online flow works. It must not store plaintext or keys in `localStorage`.

## Tests required

Concurrent edits from two clients, stale revision rejection, tombstone propagation, pagination under concurrent writes, and a replayed old push being rejected.
