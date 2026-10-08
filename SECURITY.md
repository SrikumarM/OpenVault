# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's private vulnerability reporting
("Security" tab → "Report a vulnerability") on the repository. Include the affected version or commit,
steps to reproduce, and the impact you expect.

We aim to acknowledge a report within 3 working days and to give a first assessment within 10. Fixes
are released before details are published, and reporters are credited unless they prefer otherwise.

## Scope

In scope: the API, the web client, the crypto package, the deployment files, and anything that weakens
the guarantees in [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) (for example a path by which the server
could learn a master password, a vault key, or item plaintext).

Out of scope: attacks that need a fully compromised client device or browser, denial of service by
sheer volume, and findings in third-party services you run yourself.

## Status of the cryptographic design

The design in [docs/CRYPTOGRAPHY.md](docs/CRYPTOGRAPHY.md) uses standard primitives (Argon2id, HKDF,
AES-256-GCM, ECDH P-256) but **has not had an independent review yet**. Treat this project as
pre-release until it has. Reviews and test vectors are very welcome. [docs/CRYPTO-REVIEW.md](docs/CRYPTO-REVIEW.md) lists what to review, where it lives and what we are unsure about.

## Supported versions

Only the latest commit on `main` receives fixes until a first release is tagged.
