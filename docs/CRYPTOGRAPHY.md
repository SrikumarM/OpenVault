# Cryptography and Key Hierarchy

Status: **Draft for review (Phase 0).** This design needs an independent cryptographic review before Phase 3 code is merged. It uses only standard primitives and does not invent any.

## 1. Primitives

| Purpose | Primitive | Notes |
|---|---|---|
| Password KDF | Argon2id (RFC 9106) | Client-side, via a vetted WASM build; initial params m=64 MiB, t=3, p=1 (tunable per account, stored with the account) |
| Key derivation / separation | HKDF-SHA-256 (RFC 5869) | Distinct `info` label per purpose |
| Symmetric AEAD | AES-256-GCM | Web Crypto; 96-bit random nonce; 128-bit tag |
| Asymmetric key agreement | ECDH P-256 + HKDF + AES-GCM (HPKE-style, RFC 9180 shape) | P-256 is available in Web Crypto and .NET; revisit X25519 when universally supported |
| Signing (key directory, audit chain) | ECDSA P-256 / HMAC-SHA-256 | See §6 |
| Randomness | `crypto.getRandomValues()` / OS CSPRNG | Never `Math.random()` |
| Server-side auth hash | Argon2id | Applied to the client's auth key, never to the master password |

## 2. Key hierarchy

```text
Master password + per-user salt
        |  Argon2id (client)
        v
   Master Key (MK, 256-bit)           never leaves the client, never stored
        |  HKDF-SHA-256
        +--> Auth Key   (info="pm/auth/v1")  -> sent to server; server stores Argon2id(authKey, serverSalt)
        +--> KEK        (info="pm/kek/v1")   -> wraps the Account Key

Account Key (AK, random 256-bit)      wrapped by KEK, stored on server as ciphertext
        +--> wraps User Private Key (ECDH P-256)
        +--> wraps Device-local secrets (per device, optional)

User Key Pair: public key stored in clear (plus fingerprint); private key stored wrapped by AK

Vault Key (VK, random 256-bit, one per vault)
        +--> stored once per member as a Key Envelope (VK encrypted to that member's public key)

Item Data Key (DEK, random 256-bit, one per item)
        +--> wrapped by VK (AES-GCM, AAD = itemId)
        +--> encrypts item payload

Recovery Key (RK, random 256-bit, shown once)
        +--> wraps a second copy of AK (recovery envelope)
```

Separation rules:

- Authentication, vault encryption, sharing, recovery, and session credentials are all derived from or stored with **different** keys and labels.
- The server never receives MK, KEK, AK, VK, any DEK, or the master password.
- The master password is never logged and never put in a URL.

## 3. Encrypted payload format (v1)

Binary container, base64url-encoded for transport, with a JSON header kept short and authenticated:

```json
{
  "v": 1,
  "alg": "A256GCM",
  "kid": "<key id that was used to wrap or encrypt>",
  "nonce": "<12 random bytes, base64url>",
  "ct": "<ciphertext || tag, base64url>"
}
```

- **AAD** (authenticated, not stored in the payload): `v | alg | kid | resourceType | resourceId | fieldId | revision`. Moving a ciphertext to another item, field, or revision makes decryption fail.
- Every payload has a version `v`. Unknown versions are rejected, never guessed.
- Migrations: the client decrypts with the old version and re-encrypts with the current version, then uploads the new revision.

### Nonce policy

- 96-bit random nonce per encryption, from the CSPRNG.
- A key is limited to 2^32 encryptions (NIST SP 800-38D). Because each item has its own DEK and each revision re-encrypts under it, this limit is far from reachable. Vault keys wrap only small DEKs and are rotated on membership change.
- Never derive nonces from counters across devices.

## 4. Flows

### Registration

1. Client generates a salt, derives MK, then Auth Key and KEK.
2. Client generates AK, the user key pair, and the Recovery Key.
3. Client uploads: salt, KDF params, Auth Key, wrapped AK, public key, wrapped private key, recovery envelope.
4. Server stores `Argon2id(AuthKey, serverSalt)` and the opaque blobs.
5. The Recovery Key is shown once for the user to save. It is never sent.

### Login / unlock

Server verifies the Auth Key. Client receives the wrapped AK, derives KEK from the master password, and unwraps AK locally. Session authentication and vault unlock are separate: a valid session alone does not give access to plaintext.

### Master password change

Derive a new MK, then re-wrap AK under the new KEK. Vault data does not change. Active sessions are revoked.

### Recovery

Recovery Key unwraps the recovery envelope to get AK, then the user sets a new master password and AK is re-wrapped. **There is no server-side reset that decrypts a vault.** If both the master password and the Recovery Key are lost, the data is unrecoverable. Optional organization escrow is a separate, opt-in design (see [Organization recovery escrow](#organization-recovery-escrow) below).

### Sharing

Sharer unwraps VK (or DEK), encrypts it to the recipient's public key (ephemeral ECDH, HKDF, AES-GCM), and uploads a Key Envelope. Revocation removes the envelope server-side; because the recipient may have cached keys, revoking membership of a sensitive vault triggers a **VK rotation** (re-wrap all DEKs under a new VK, re-issue envelopes to remaining members). Already-copied secrets can never be erased remotely.

## 5. Key rotation

| Key | Trigger | Action |
|---|---|---|
| Master password | User change | Re-wrap AK |
| AK | Suspected compromise | New AK; re-wrap private key and recovery envelope |
| VK | Member removed / manual | New VK; re-wrap all item DEKs; new envelopes |
| DEK | Item re-encrypted | New DEK per revision where practical |
| Recovery Key | User request | Generate new RK; replace recovery envelope |
| KDF params | Policy upgrade | Re-derive at next login, re-wrap AK |

## 6. Known risks and mitigations

- **Server substituting a user's public key** (malicious admin or DB access): the browser works out every fingerprint itself (SHA-256 of the key it is about to seal to) and shows that, never the server's label. After someone confirms a fingerprint out of band it is pinned: the pins (`userId → fingerprint`) are AES-256-GCM under the Account Key, AAD context `key-pins/v1`, stored opaque (`/account/key-pins`). Before a vault or share key is rotated after a removal, every remaining member's key is checked against the pins, and anyone unpinned or changed is shown for checking before anything is deleted; rule syncs never ask and skip such items. Your own public key is derived from your private key at unlock, never taken from the server. The server can drop or roll back pins (that only means asking again) but cannot forge one. Later: a signed key directory with a transparency log.
- **Phishing and malicious JS delivery**: strict CSP, SRI, no third-party scripts, reproducible builds. A compromised web server can serve malicious code; this is an inherent limit of web-delivered E2EE and is documented in `THREAT-MODEL.md`.
- **Memory exposure**: keys are `CryptoKey` objects with `extractable: false` wherever the API allows; clear buffers on lock.
- **Audit chain**: each record includes `HMAC-SHA-256(serverAuditKey, previousHash || record)`. The key is a server secret, rotated and escrowed per `DEPLOYMENT.md`.
- **Metadata**: item titles, URLs, and folder names are treated as sensitive and encrypted by default. Only identifiers, types, timestamps, and sizes stay in clear (needed for sync and authorization). This cost is documented in `DATABASE.md`.

## 7. Test requirements (gate for Phase 3)

- Known-answer tests for Argon2id, HKDF, AES-GCM using published vectors.
- Round-trip tests for every payload type and version.
- Tamper tests: modified ciphertext, tag, nonce, AAD, header, or version must fail.
- Nonce uniqueness test over a large sample.
- Cross-implementation vectors shared with the future .NET client.
- Property-based tests for wrap/unwrap and envelope round-trips.

### Organization recovery escrow

Opt-in per organization and per member. See [BACKUP-RECOVERY.md](BACKUP-RECOVERY.md#organization-recovery-escrow-optional-off-by-default) for the operating model.

- **Escrow Key**: an ECDH P-256 key pair generated in an administrator's browser. Public key and SHA-256 fingerprint are stored on the organization; the private key (PKCS#8) is shown once and kept offline.
- **Member copy**: `sealToPublicKey(escrowPublic, AK, ctx)` with the same ephemeral-ECDH + HKDF + AES-GCM construction as vault key envelopes, and AAD context `account-key-escrow/<orgId>`, so a copy cannot be replayed into another organization.
- **Recovery**: the administrator opens the copy, then `issueRecoveryKey(AK)` creates a new random 32-byte Recovery Key, wraps AK under it (`account-key-recovery/v1`, kid `recovery`), and sends only the envelope and the one-way derived recovery auth key. The existing `/auth/recover/complete` flow then lets the member set their own password.
- **Known weaknesses**: the server supplies the Escrow public key that members seal to (fingerprint comparison is the only defence against substitution); a malicious administrator holding the Escrow Key can take over enrolled accounts; there is no threshold or two-person control.

### Passkey sign-in (WebAuthn PRF)

A passkey signature carries no key material, so a passkey alone cannot decrypt a vault. For authenticators that support the WebAuthn `prf` extension, the vault key stays client-side:

- On registration the browser picks a random 32-byte `salt` and asks the authenticator for `PRF(salt)` (a 32-byte secret only that authenticator can produce, after user verification).
- `wrapKey = HKDF-SHA-256(PRF output, info "pm/passkey-prf/v1")`. The Account Key is wrapped with it (AES-256-GCM, kid `prf`, AAD context `account-key-passkey/<credentialId>`). The server stores the salt and the envelope; it never receives the PRF output (the client strips client extension results before sending a response).
- Sign-in passkeys are discoverable and use one fixed salt, `PASSKEY_SIGNIN_SALT` = base64url(SHA-256("pm/passkey-signin/v2")). The PRF is keyed per credential, so a shared input loses nothing, and it lets the options answer carry no email and an empty `allowCredentials` (`evalByCredential` would need the list), so it cannot reveal who has an account. Passkeys registered earlier keep their random salt: after the assertion the reply names it and the browser evaluates the PRF again for that credential. Non-discoverable ones registered earlier cannot be picked without a list and work only as a second factor until registered again.
- Sign-in: `POST /auth/passkeys/login/options` returns a challenge plus the salt; the assertion must carry user verification; the reply includes the envelope; the browser derives the key from the PRF output, opens AK and then unwraps the private key with AK.
- Passkeys without PRF support remain second-factor-only.
- **Trade-offs**: sign-in is as strong as the authenticator and its PIN/biometric. It replaces password plus second factor with a single, phishing-resistant, user-verified factor. Whoever can unlock that authenticator can open the vault. Changing the master password does not affect the passkey envelope (AK does not change); removing the passkey does. Step-up for sensitive actions still uses the master password.

## Item history and the recycle bin

An update does not re-encrypt anything the server holds: the row as it was (wrapped item key, payload, key version, revision) is copied to an `ItemVersion` row, so the server only stores more ciphertext. Each revision has its own item key and the AAD binds the item id and the revision, so a stored version opens with the vault key version it was wrapped under and cannot be passed off as another revision. Restoring an old version means the client decrypts it and writes it as a new revision.

Deleting moves the live row's ciphertext to an `ItemVersion` row of kind `DELETE` and wipes the item row. The item keeps its revision on purpose: restoring copies the stored ciphertext back, and that ciphertext is only valid at the revision it was written for. A folder in the bin keeps its encrypted name and revision for the same reason.

**Key rotation** (removing a member) re-wraps every history and bin row with the new vault key, and the names of folders in the bin, in the same request as the live items. Without that, a removed member's old key would still open deleted or earlier data that is "in the bin". Purging is the only way old ciphertext leaves the database.

## Templates and item payload

A template (`packages/crypto/src/template.ts`) is a name and a list of fields (`id`, `label`, `kind`, `required`, `sensitive`, `default`, `options`). It is encrypted as one blob with the vault key, AAD `template|<id>|<revision>`; the key version is read from the `kid` header, as for folder names. Because the revision is bound, an update re-encrypts, and key rotation re-encrypts every live template.

Item payloads gain optional fields, all inside the encrypted JSON: `tags`, `favorite`, `expiresAt`, and `values` (field id to value) for items that follow a template. Old items without them decrypt with defaults. The server learns only the clear `templateId` on the item, which says which template an item uses but not what the fields are called.

## Passphrases

`generatePassphrase` draws words uniformly (rejection sampling, no modulo bias) from the 1296-word EFF short list (10.3 bits per word; CC BY 3.0 US, EFF). Entropy is reported as words x 10.34 bits, plus the draw of the digit position and value when a number is added; capitalising and the separator add nothing. `estimateEntropyBits` for a typed password is pool size x length with repeated characters discounted. It is a guide and cannot see dictionary words.

## Account password and vault passphrase

New accounts are made with the account password only (`vaultKdfSalt` null): the same password derives the auth key and, through a different HKDF label, the KEK. A separate vault passphrase can be added later; then the two secrets have separate jobs:

- **Account password.** Argon2id(password, `kdfSalt`) then HKDF "pm/auth/v1" gives the auth key. The server stores only a slow hash of that key. It signs in, together with 2-step verification, and confirms sensitive actions (step-up). It does not decrypt anything.
- **Vault passphrase.** Argon2id(passphrase, `vaultKdfSalt`) then HKDF "pm/kek/v1" gives the KEK, which wraps the Account Key. The passphrase never leaves the browser and the server cannot check it; a wrong one simply fails to decrypt.

`vaultKdfSalt` is null for accounts that have not set a passphrase: the account password then derives the KEK as before, so older accounts work unchanged. Changing the account password of such an account keeps the old password as the passphrase (the server copies the old salt to `vaultKdfSalt`), so no key is re-wrapped. Changing the passphrase re-wraps only the Account Key. The Recovery Key opens the Account Key, so recovery sets both secrets again. A passkey with PRF unwraps the Account Key directly and so unlocks without either secret.

Sign-in leaves the vault locked until the passphrase (or a passkey) unlocks it; the auto-lock, a reload and the server's idle timeout return to that unlock step, never to 2-step verification.

## Sharing a folder or a single item (scope keys)

A vault key opens the whole vault, so it cannot be used to share one folder. A shared folder or item gets its own random 256-bit **scope key**:

```
vault key ──wraps──► scope key (folder F) ──wraps──► scope key (item or folder inside F)
   │                     │
   └─► item keys         └─► item keys, earlier versions, file keys and folder names under F
```

- Everything under a shared folder or item (item DEKs, history DEKs, attachment keys, folder names) is wrapped by the nearest scope key instead of the vault key. Payloads are never re-encrypted; sharing, rotating and unsharing only re-wrap these small keys.
- The scope key is wrapped by its parent key (`parentWrap`): the nearest shared folder above it, or the vault key. Vault members reach it through that chain.
- It is sealed to each recipient's public key, bound to the scope id and its version, after the sharer checked the recipient's fingerprint. A recipient can open that subtree (and shared parts nested in it) and nothing else.
- Every ciphertext header names its key (`kid`): `vk:N` for vault key version N, `sk:<scope id>:N` for a scope key. Readers keep a keyring (key id to key); the server uses the header to check that writes inside a shared part use the right key (`WRONG_KEY`).
- Templates are copied for recipients, encrypted under the scope key (AAD `scope-template`).
- Removing a recipient deletes their envelope and grants, then the browser replaces the scope key: every governed key is re-wrapped under the new version and sealed to the people who remain. Stopping a share re-wraps everything back under the parent key.
- A vault key rotation re-wraps only the top-level scope keys; what is under them keeps its scope key.
- Items and folders cannot move across the edge of a shared folder (`SCOPE_BOUNDARY`), and a binned item restores only where the key it was deleted under still applies (`SCOPE_MISMATCH`).

## Several vaults, template libraries, moving items

- **Vaults.** Each vault has a random 256-bit key, sealed to the public key of each person who may open it (the owner included), bound to the vault id and key version. Name, colour and description are one encrypted `vault-meta` payload under the vault key. There is no limit in the design; the server caps owned vaults at `MAX_VAULTS_PER_USER`.
- **Template libraries** are vaults of kind `LIBRARY`: your personal one, and one per organization. Their templates are encrypted exactly like a vault's (`template` context, bound to id and revision). The organization's key is sealed by an administrator's browser to each member's public key; when people leave, their envelope is removed and the key is replaced with the normal vault rotation.
- **Built-in templates** (Server, Database, SSH key, API key, Secure note, Payment card, Identity, Wi-Fi network, Software licence) live in the app's code with fixed field keys, under the library id `builtin`. Using one makes a copy in the vault exactly like a library template, so the server sees nothing new.
- **Copies in a vault.** Using a library template in a vault stores a copy under that vault's key whose encrypted definition carries `source: { libraryId, templateId, revision }`. The browser reuses the copy for the same revision and makes a new one after the library template changes. Share recipients get their own copies under the scope key, as before.
- **Moving an item to another vault** decrypts nothing but small keys: the item key, the keys of its earlier versions and the file keys are unwrapped with the source keys and wrapped again under the destination vault key (`rewrapItemForVault`). Payloads are bound to the item id and revision, not to a vault, so they stay as they are.

## Sharing rules, icons, and the generator without repeats

- **Sharing rules** ([ADR-010](adr/010-everyday-administration.md)). A rule's definition (name, where, conditions, people with pinned key fingerprints) is AES-256-GCM under `HKDF(AccountKey, "pm/share-rule/v1")`, AAD `share-rule | <rule id> | <revision>`, key id `ak-rule`. The Account Key does not change with password, passphrase or recovery changes, and vault-key rotation never touches it. Each share a rule makes is an ordinary item scope key (section "Sharing a folder or a single item").
- **Icons.** `VaultMeta.icon` and the item payload's `icon` hold `lucide:<Name>` or `org:<id>`, encrypted like the rest of the metadata. The pictures of the organization's library are not encrypted (they are not secret).
- **Generator, no repeated characters.** Characters are drawn without replacement (one from each chosen class first, then the rest of the pool, then a shuffle); the length is limited to the pool size. Entropy is Σ log₂(P − i) for i from 0 to L − 1.
