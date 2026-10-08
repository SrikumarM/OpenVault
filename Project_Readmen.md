Open-Source Password Manager
Final Master Development Prompt
You are acting as a Principal Software Architect, Senior Frontend Engineer, Senior Backend Engineer, Application Security Engineer, Cryptography Engineer, Database Architect, DevOps Engineer, QA Engineer, and UX Engineer.

Build a production-quality, open-source, self-hosted password manager web application.

This is NOT a simple CRUD password application.

The application must be designed as a serious security product with:

Client-side encryption
Zero-knowledge-oriented architecture
Local user management
Multi-user organizations
Teams
Fine-grained permissions
Secure password sharing
Custom fields
Password generation
TOTP
Passkeys
Audit logging
Import/export
Security dashboard
Device/session management
Recovery mechanisms
Secure synchronization
Attachments
Version history
Enterprise-style authorization
Excellent UI/UX
Accessibility
Strong automated testing
Self-hosted deployment
Do NOT implement:

SaaS billing
Subscription plans
Licensing enforcement
SCIM
SAML SSO
Enterprise identity-provider integrations
OIDC login
External SaaS dependency as a requirement
The application uses its own local user/account management system.

1. Product Goals
Build a modern password manager that allows users to:

Create accounts
Log in securely
Use passkeys
Manage personal vaults
Create organization vaults
Create folders
Create password/login items
Create secure notes
Create cards
Create identities
Create SSH key items
Create API credential items
Store TOTP credentials
Store passkeys where technically appropriate
Create custom fields
Generate passwords
Create password-generator templates
Share vaults
Share folders
Share individual items
Share individual fields
Set granular permissions
Set temporary access
Revoke access
Manage teams
Manage roles
Manage permissions
Track all security-sensitive actions
Import data from popular password managers
Export encrypted vaults
Manage devices
Manage sessions
Recover accounts securely
Monitor password security
Manage notifications
Manage settings
Manage audit logs
2. Recommended Technology Stack
Use:

Frontend
Next.js
React
TypeScript
App Router
Tailwind CSS
shadcn/ui
React Hook Form
Zod
TanStack Query where appropriate
Zustand only where client state genuinely requires it
Web Crypto API
WebAuthn / Passkeys
ESLint
Prettier
Backend
NestJS
TypeScript
REST API
OpenAPI
PostgreSQL
Prisma
Redis
WebAuthn
Argon2id
Established cryptographic libraries where browser-native APIs are insufficient
Testing
Vitest/Jest
Supertest
Playwright
Security integration tests
Property-based testing where appropriate
Infrastructure
Docker
Docker Compose
PostgreSQL
Redis
GitHub Actions
Production logging
Monitoring
Backup/restore procedures
3. Architectural Principle
Start as a modular monolith.

Do NOT start with microservices.

Use clear module boundaries so components can be separated later if required.

Architecture:

                    Browser
                       |
                       v
                Next.js Frontend
                       |
                  API Client
                       |
                 HTTPS / REST
                       |
                       v
                NestJS Backend
                       |
        +--------------+--------------+
        |              |              |
        v              v              v
 Authentication   Authorization    Audit Service
        |              |              |
        +--------------+--------------+
                       |
                Application Services
                       |
        +--------------+--------------+
        |                             |
        v                             v
   PostgreSQL                       Redis
4. Security Model
Security is the highest priority.

Before implementing the application, create:

Threat model
Trust-boundary diagram
Attack-surface analysis
Cryptographic design
Key hierarchy
Authentication architecture
Authorization architecture
Recovery architecture
Synchronization security model
Consider threats including:

Database compromise
Malicious administrator
XSS
CSRF
SQL injection
IDOR
Session theft
Credential stuffing
Brute force
Password spraying
Replay attacks
Session fixation
Supply-chain attacks
Malicious browser extensions
Device theft
Phishing
Malicious imported files
Permission escalation
Insider threats
Sharing abuse
Recovery abuse
Metadata leakage
Clipboard leakage
Browser storage exposure
Follow modern OWASP guidance.

Never invent cryptographic algorithms.

Never implement custom encryption primitives.

5. Zero-Knowledge-Oriented Architecture
The server must not receive plaintext vault secrets during normal vault operations.

Sensitive data should be encrypted on the client before transmission.

Conceptually:

Master Password
       |
       v
Password KDF
       |
       v
Key Encryption Key
       |
       v
Vault Encryption Key
       |
       v
Encrypt Vault Data
       |
       v
Encrypted Data
       |
       v
Server
The server stores encrypted data and necessary metadata.

Never store plaintext:

Passwords
API keys
TOTP secrets
Secure notes
Card CVV
Private keys
Secret custom fields
Recovery secrets
Encryption keys
unless a specific authentication protocol explicitly requires server-side credential material.

6. Cryptographic Requirements
Use established cryptographic primitives.

Evaluate:

Web Crypto API
AES-GCM or an appropriately reviewed authenticated encryption construction
Argon2id
HKDF
SHA-256 where appropriate
Cryptographically secure random generation
Established public-key encryption/key-agreement libraries
Define:

Key sizes
KDF parameters
Salt sizes
Nonce/IV handling
Authentication tags
Key hierarchy
Key wrapping
Key rotation
Encryption versioning
Never reuse encryption nonces incorrectly.

Never use:

Math.random()
for security-sensitive randomness.

Use:

crypto.getRandomValues()
or an appropriate cryptographic library.

7. Encryption Versioning
Every encrypted payload must have a version.

Example conceptual structure:

{
  "version": 1,
  "algorithm": "...",
  "kdf": "...",
  "salt": "...",
  "nonce": "...",
  "ciphertext": "..."
}
This is only conceptual.

Design the actual format carefully.

Future versions must be able to migrate encrypted data.

8. Key Hierarchy
Separate:

Account authentication
Master password
Key derivation
Vault encryption
Sharing encryption
Device keys
Recovery keys
Session authentication
Do not use one credential for every security purpose.

Design a documented key hierarchy.

9. Account Management
Users have locally managed accounts.

Support:

Registration
Login
Logout
Password change
Passkeys
MFA where appropriate
Session management
Device management
Account deletion
Recovery
Recovery key
Security notifications
Never store the master password.

Never log the master password.

Never put passwords in URLs.

10. Passkeys
Implement WebAuthn/passkeys.

Support:

Registration
Authentication
Multiple passkeys
Passkey naming
Passkey removal
Challenge expiration
Replay protection
Session creation
Store only the server-side WebAuthn credential information required.

11. Device Management
Create a Devices section.

Display:

MacBook Pro
Chrome / macOS
Last active: 5 minutes ago

iPhone
Safari / iOS
Last active: 2 hours ago

Linux Laptop
Firefox / Linux
Last active: 1 day ago
Support:

Device name
Device type
OS
Browser
Last active
First seen
Session association
Trusted/untrusted
Revoke device
Revoke sessions
12. Session Management
Support:

Current session
Other sessions
Session expiration
Revoke session
Revoke all sessions
Session rotation
Secure cookies
HttpOnly
Secure
SameSite
Session fixation protection
Do not rely on long-lived tokens in localStorage.

13. Recovery Architecture
Recovery must NOT bypass the vault encryption architecture.

Support:

Recovery key
Recovery key generation
Recovery key verification
Recovery key rotation
Lost recovery key workflow
Account recovery
Organization recovery policy
Recovery audit events
Clearly explain the security tradeoffs.

Never implement:

Forgot password
    ->
Reset password
    ->
Server decrypts old vault
unless the cryptographic architecture explicitly and securely supports that model.

14. Vault Types
Support:

Personal Vault
Private to the user.

Organization Vault
Owned by an organization.

Shared Vault
Accessible by explicitly authorized users/teams.

Users may belong to multiple organizations.

15. Organization Model
Architecture:

Organization
    |
    +-- Members
    |
    +-- Teams
    |
    +-- Roles
    |
    +-- Permissions
    |
    +-- Vaults
           |
           +-- Folders
                  |
                  +-- Items
                         |
                         +-- Fields
A user may belong to multiple organizations.

16. Teams
Support:

Create team
Rename team
Delete team
Add members
Remove members
Assign roles
Team-specific permissions
Example:

Engineering

Alice
Bob
Charlie
17. Vault
Vaults support:

Name
Description
Icon
Color
Ownership
Members
Teams
Permissions
Folders
Items
Custom fields
Security policies
18. Folder
Folders support:

Name
Description
Parent folder
Permissions
Sharing
Custom fields
Item organization
Support nested folders where appropriate.

Prevent circular relationships.

19. Item Types
At minimum:

Login
Secure Note
Card
Identity
SSH Key
API Credential
Database Credential
Server Credential
Wi-Fi Credential
License Key
Generic Secret
Architecture must allow additional types later.

20. Login Item
Support:

Title
Username
Password
URLs
Notes
TOTP
Passkey metadata where applicable
Favorite
Folder
Tags
Custom fields
Attachments
Created date
Updated date
Password age
Password history
Sensitive fields must be encrypted.

21. TOTP
Implement TOTP support.

Support:

Secret
Issuer
Account
Algorithm
Digits
Period
QR import
otpauth URI parsing
Code generation
Countdown
Copy code
Never log TOTP secrets.

22. Secure Notes
Support:

Rich/plain text as appropriate
Markdown only if safely rendered
Attachments
Custom fields
Sharing
Permissions
Version history
Encryption
Never render untrusted HTML.

23. Attachments
Support encrypted attachments.

Examples:

PDF
Image
Certificate
SSH file
Configuration file
Recovery document
Requirements:

Client-side encryption
Size limits
Permission control
Audit logging
Secure download
Secure deletion
Version handling
Treat uploaded files as untrusted.

24. Custom Field Builder
Users can create custom fields.

Each field supports:

Name
Label
Type
Description
Required/optional
Hidden/visible
Secret/non-secret
Default value
Placeholder
Validation
Sort order
Permissions
25. Custom Field Types
At minimum:

Text
Password
Secret
Notes
URL
Email
Phone
Number
Boolean
Date
DateTime
Select
Multi Select
26. Required Fields
Support:

required = true
or:

required = false
Required fields must be validated by:

Frontend
Backend
Cannot save an invalid item.

27. Hidden Fields
Support:

hidden = true
Display:

••••••••••••
with:

Reveal
Copy
where permissions allow.

Hidden does not mean unencrypted.

Sensitive hidden fields must be encrypted.

28. Custom Field Levels
Custom fields can exist at:

Vault
  |
  Folder
  |
  Item
Example:

Vault:

Environment
Department
Owner
Folder:

Region
Criticality
Item:

Account ID
API Token
Rotation Date
29. Custom Field Inheritance
Support:

Inherited
Overridden
Locked
Required
Display:

Environment
Inherited from Vault

Region
Inherited from Folder

API Token
Defined on Item
30. Custom Field Permissions
Support independent:

custom_field.read
custom_field.update
custom_field.delete
custom_field.reveal
custom_field.copy
A user may have:

item.read = true
custom_field.reveal = false
Therefore the field remains encrypted/inaccessible.

31. Field-Level Encryption
Sensitive fields should have appropriate independent encryption semantics.

Conceptually:

Item
 |
 +-- Metadata
 +-- Username ciphertext
 +-- Password ciphertext
 +-- TOTP ciphertext
 +-- Custom field A ciphertext
 +-- Custom field B ciphertext
Do not simply send a giant decrypted object to the browser if doing so bypasses field-level security.

Design carefully for performance and metadata leakage.

32. Password Generator
Create a dedicated top-level:

Password Generator
menu.

Support:

Random password
Passphrase
PIN
Custom generation
33. Password Generator Settings
Support:

Length
Uppercase
Lowercase
Numbers
Symbols
Avoid ambiguous characters
Character sets
Word count
Separator
PIN length
Use cryptographically secure randomness.

34. Password Generator Templates
Users can create reusable templates.

Example:

Production Password

Length: 32
Uppercase: Yes
Lowercase: Yes
Numbers: Yes
Symbols: Yes
Ambiguous: No
Other examples:

WiFi Password
Developer Password
High Security
Passphrase
PIN
Templates support:

Create
Read
Update
Delete
Use
35. Generator Templates During Item Creation
When creating a login:

Password

[Generate]
Click Generate:

Recommended Templates

Production Password
High Security
Passphrase
WiFi Password
Clicking a template generates the password immediately.

Do not automatically persist generated passwords until the item is explicitly saved.

36. Password Generator Permissions
Support:

generator.menu.view
generator.use
generator.template.create
generator.template.read
generator.template.update
generator.template.delete
generator.template.use
Templates may be:

Private
Organization-wide
Team-specific
Vault-specific
37. Password History
Support version history.

Example:

Password History

Oct 08
Oct 01
Sep 20
Aug 11
Old values remain encrypted.

Restore operations must require appropriate permissions.

38. Trash
Deleted items should enter Trash.

Support:

Restore
Permanent delete
Automatic purge
Retention policy
Example:

Trash retention:
30 days
Permanent deletion should be audited.

39. Sharing Architecture
Support:

Vault sharing
Folder sharing
Item sharing
Field-level sharing
Do NOT send plaintext passwords to the server for sharing.

Conceptually:

User A
  |
  v
Decrypt locally
  |
  v
Encrypt/wrap for recipient
  |
  v
Server stores encrypted data
  |
  v
User B
  |
  v
Decrypt locally
40. Public-Key Sharing
Each user should have an appropriate cryptographic identity.

Conceptually:

User A
Private Key A
Public Key A

User B
Private Key B
Public Key B
Private keys must remain protected.

Use established cryptographic protocols.

41. Key Envelopes
Use a data-encryption-key model.

Conceptually:

Encrypted Item
      |
      +-- Key Envelope -> User A
      |
      +-- Key Envelope -> User B
      |
      +-- Key Envelope -> Team
Avoid encrypting large payloads directly with long-term public keys.

42. Sharing Permissions
Each share can specify:

Read item
Edit item
Reveal field
Copy field
Share
Delete
Export
Example:

Alice

read = true
edit = false
password.reveal = false
password.copy = false
share = false
43. Sharing Invitations
Flow:

Select resource
       |
Select recipient
       |
Select permissions
       |
Optional expiration
       |
Create invitation
       |
Recipient accepts
       |
Cryptographic access becomes available
Never put plaintext secrets in invitation emails.

44. Share Expiration
Support:

Never
1 hour
1 day
7 days
Custom date/time
Server must enforce expiration.

45. Share Revocation
Support:

Revoke
Change permissions
Extend expiration
After revocation:

Server blocks future access
Future encrypted versions are inaccessible
Key rotation may be required
Clearly document that previously copied secrets cannot be remotely erased.

46. External Sharing
Default:

DISABLED
If enabled:

Explicit organization policy
Step-up authentication
Expiration
Recipient verification
Audit
Limited permissions
Do not create unauthenticated public password URLs by default.

47. Emergency Access
Optionally support trusted emergency contacts.

Use:

Waiting period
Notification
Approval
Revocation window
Cryptographic sharing
Never automatically expose plaintext to administrators.

48. Fine-Grained Permission System
Do NOT use only:

ADMIN
USER
Use a centralized permission engine.

Permissions operate at:

Menu
Page
Section
Resource
Action
Field
49. Permission Registry
Examples:

dashboard.view

vault.menu.view
vault.create
vault.read
vault.update
vault.delete
vault.share

folder.create
folder.read
folder.update
folder.delete
folder.share

item.create
item.read
item.update
item.delete
item.reveal
item.copy
item.share
item.export

custom_field.read
custom_field.create
custom_field.update
custom_field.delete
custom_field.reveal
custom_field.copy

generator.menu.view
generator.use
generator.template.create
generator.template.read
generator.template.update
generator.template.delete
generator.template.use

sharing.menu.view
sharing.create
sharing.read
sharing.update
sharing.revoke

organization.menu.view
organization.read
organization.update

member.read
member.invite
member.update
member.suspend
member.remove

team.read
team.create
team.update
team.delete
team.manage_members

role.read
role.create
role.update
role.delete
role.assign

permission.read
permission.assign
permission.revoke

security.menu.view
security.read
security.manage

session.read
session.revoke
session.revoke_all

device.read
device.remove

import.menu.view
import.execute

export.menu.view
export.execute
export.encrypted
export.plaintext

settings.menu.view

preferences.read
preferences.update

audit.read
audit.export

logs.menu.view
logs.read
logs.export
logs.manage_retention
logs.manage_storage
Design the registry so additional permissions can be added later.

50. Permission Inheritance
Support:

Organization
    ↓
Vault
    ↓
Folder
    ↓
Item
    ↓
Field
Define deterministic inheritance.

Explicit deny should override inherited allow if that is the selected authorization model.

Document this formally.

51. Explicit Deny
Example:

Role:
item.reveal = ALLOW

Folder:
item.reveal = DENY
Result:

DENIED
unless a higher-priority rule explicitly changes the documented behavior.

Do not create ambiguous precedence rules.

52. Temporary Permissions
Support:

permission = item.reveal
validFrom = ...
expiresAt = ...
Useful for:

Contractors
Temporary staff
Incident response
Vendors
Server must enforce expiration.

53. Permission Risk Levels
Classify permissions:

LOW
MEDIUM
HIGH
CRITICAL
Example:

dashboard.view = LOW

item.update = MEDIUM

item.reveal = HIGH

export.plaintext = CRITICAL
High-risk actions may require step-up authentication.

54. Permission Simulator
Administrators should be able to ask:

User:
Alice

Resource:
Production Vault

Action:
password.reveal
Result:

DENIED

Reason:
Developer role permits item.read.
Developer role does not permit password.reveal.
Vault policy does not override.
No explicit grant exists.
Never expose secrets through this interface.

55. Permission-Aware Frontend
Create a reusable permission system:

can("item.edit")
can("item.reveal")
can("item.share")
can("export.execute")
Use it for UI visibility.

But:

Frontend permissions are never a security boundary.

Backend authorization must always re-check.

56. Organization Management
Support:

Organization creation
Organization settings
Members
Teams
Roles
Permissions
Vaults
Security policies
Audit logs
57. Member Management
Support:

Invite
Resend invitation
Activate
Suspend
Remove
Assign role
Remove role
Assign team
Remove team
Revoke sessions
Administrators must not automatically see private user vault contents.

58. Role Management
Provide a role editor.

Example:

Production Developer

Dashboard
[x] View

Vault
[x] Read
[x] Create
[x] Edit
[ ] Delete

Items
[x] Read
[x] Edit
[ ] Reveal Password
[ ] Copy Password
[ ] Share

Export
[ ] Export
Roles must be dynamic.

Do not hardcode roles in application logic.

59. Security Policies
Separate permissions from policies.

Examples:

Require MFA
Require recent authentication for password reveal
Disable plaintext export
Disable external sharing
Maximum share duration
Maximum session lifetime
Clipboard timeout
Password minimum length
Policy and permission must BOTH be satisfied.

60. Step-Up Authentication
Require recent authentication for:

Password reveal
Vault export
Plaintext export
Recovery
Security changes
Adding/removing passkeys
Role changes
Permission changes
External sharing
Use:

Passkey
Password re-entry
MFA
as appropriate.

61. Dashboard
Create a first-class Dashboard.

Display:

Total Items
Passwords
Secure Notes
Cards
Identities
Shared Items
Folders
Organizations
62. Security Dashboard
Display:

Security Score

Weak Passwords
Reused Passwords
Compromised Credentials
Old Passwords
Expiring Credentials
Missing MFA
Missing Passkeys
Expiring Shares
Untrusted Devices
Perform plaintext-dependent analysis locally.

Do not upload plaintext passwords for security analysis.

63. Dashboard Quick Actions
Support:

New Login
New Secure Note
New Card
New Identity
Generate Password
Create Folder
Share Item
Import
Only display actions the user is authorized to perform.

64. Dashboard Recent Activity
Show:

Recent logins
Recent changes
Recent sharing
Recent security events
Never display secret values.

65. Security Center
Create:

Security Center
Show:

Security score
Weak credentials
Reused credentials
Compromised credentials
Password age
Suspicious sessions
Untrusted devices
Expiring shares
Security recommendations
66. Breach Monitoring
Consider privacy-preserving breach detection.

Never send plaintext passwords to a third-party breach service.

Use a privacy-preserving mechanism if external breach data is integrated.

67. Notifications
Create notification center.

Examples:

New login
New device
Passkey added
Password changed
Item shared
Share revoked
Share expiring
Permission changed
Role changed
Export performed
Recovery attempt
Suspicious activity
Notifications must not contain secrets.

68. Complete Audit Logging
Track security-sensitive actions.

Examples:

Authentication:

login
logout
login_failed
session_created
session_revoked
passkey_added
passkey_removed
Vault:

vault_created
vault_updated
vault_deleted
Items:

item_created
item_viewed
item_updated
item_deleted
item_restored
item_revealed
item_copied
Sharing:

share_created
share_accepted
share_updated
share_expired
share_revoked
Permissions:

role_created
role_updated
role_deleted
permission_assigned
permission_revoked
Import/export:

import_started
import_completed
import_failed
export_started
export_completed
export_failed
Security:

password_changed
recovery_started
recovery_completed
security_policy_changed
Settings:

preference_changed
security_setting_changed
69. Audit Log Security
Audit logs must:

Be append-oriented
Prevent ordinary users from deleting them
Restrict modification
Record actor
Record timestamp
Record resource
Record action
Record result
Record request ID
Avoid secret values
Consider tamper-evident/hash-chained logging.

70. Log Management
Create:

Settings
    |
    +-- Log Management
Support:

Retention
Categories
Severity
Search
Export
Archive
Storage configuration
Permissions:

logs.menu.view
logs.read
logs.export
logs.manage_retention
logs.manage_storage
71. Audit Log Search
Filter by:

User
Date
Action
Resource
Organization
Result
Device
IP where privacy policy permits
Severity
72. Import System
Support popular password-manager formats where practical:

Bitwarden
1Password
LastPass
KeePass
KeePassXC
Dashlane
NordPass
Chrome Password Manager
Firefox Password Manager
CSV
JSON
Generic password-manager formats
Verify current format specifications before implementing each importer.

73. Import Architecture
Use adapters:

Importer
 |
 +-- Bitwarden
 +-- 1Password
 +-- LastPass
 +-- KeePass
 +-- KeePassXC
 +-- Dashlane
 +-- NordPass
 +-- Chrome
 +-- Firefox
 +-- CSV
 +-- JSON
Convert everything into a canonical internal model.

74. Import Pipeline
Input File
    ↓
Format Detection
    ↓
Parser
    ↓
Canonical Model
    ↓
Validation
    ↓
Duplicate Detection
    ↓
Preview
    ↓
User Confirmation
    ↓
Client-Side Encryption
    ↓
Vault Storage
75. Import Preview
Display:

1,245 items found

843 Logins
152 Secure Notes
41 Cards
76 Identities
38 Folders

27 Potential Duplicates
8 Unsupported Fields
Allow:

Skip
Merge
Replace
Duplicate
Manual review
Never silently overwrite existing data.

76. Export
Support:

Encrypted JSON
Application backup
Standard JSON
CSV where appropriate
Compatible formats where feasible
Plaintext export must be explicitly warned about.

77. Encrypted Export
Encrypt locally.

Support:

Export scope
Attachments
Metadata
Encryption password
The server should not receive the plaintext export.

78. Export Permissions
Separate:

export.execute
export.encrypted
export.plaintext
Organizations can disable plaintext export.

79. Import/Export Security
Treat all files as untrusted.

Prevent:

XSS
HTML injection
Script execution
Malicious URLs
Prototype pollution
JSON bombs
Oversized files
Excessive nesting
Malicious attachments
80. URL / Domain Matching
Design URL matching before browser-extension development.

Support:

Exact host
Subdomain
Scheme
Port
Path
Prevent:

example.com
from incorrectly matching:

evil-example.com
81. Browser Extension Readiness
Even if the browser extension is V2, design the backend/protocol to support:

Autofill
Save login
Update login
Generate password
TOTP autofill
Passkey integration
Threat-model extension-specific risks early.

82. Secure Clipboard
When copying secrets:

Use Clipboard API
Show feedback
Never log value
Never send to analytics
Optional automatic clipboard clear
Configurable timeout
Clearly document browser limitations.

83. Auto-Lock
Support:

1 minute
5 minutes
15 minutes
30 minutes
Never
Lock on:

Timer expiration
Manual lock
Appropriate security events
After lock:

Remove/deactivate decrypted state as reasonably possible
Require unlock
Do not expose decrypted secrets
84. Search
Search decrypted local vault data.

Search:

Title
Username
URL
Tags
Folder
Notes
Custom fields
Search must respect permissions.

Never return inaccessible items.

85. Favorites and Pinning
Support:

Favorites
Pinned items
Recently used
Recently created
Sorting:

Name
Last used
Last modified
Created date
86. Command Palette
Implement:

Ctrl/Cmd + K
Commands:

Search vault
Create login
Generate password
Lock vault
Import
Export
Open settings
Open security center
All commands must respect permissions.

87. UI/UX
Design should be:

Modern
Professional
Minimal
Security-focused
Fast
Responsive
Accessible
Support:

Light
Dark
System
Use a consistent design system.

88. Navigation
Recommended navigation:

Dashboard

Vault
  All Items
  Logins
  Secure Notes
  Cards
  Identities
  Folders
  Favorites

Password Generator
  Generate
  Templates

Sharing
  Shared With Me
  Shared By Me
  Pending Invitations
  Expiring Shares

Security
  Security Center
  Audit Logs
  Sessions
  Devices

Organization
  Overview
  Members
  Teams
  Roles & Permissions
  Security Policies

Settings
  Preferences
  Account
  Security
  Vault
  Import & Export
  Privacy
  Log Management
Navigation must be permission-aware.

89. Settings
Use tile/card-based settings.

Settings

Account
  Profile
  Account Security

Security
  Password
  Passkeys
  MFA
  Sessions
  Devices
  Recovery

Vault
  Auto Lock
  Clipboard
  Vault Preferences
  Password Generator

Organization
  Members
  Teams
  Roles
  Security Policies

Import & Export
  Import
  Export
  Backups

Privacy
  Analytics
  Data Preferences

Logs
  Audit Logs
  Log Management
90. Preferences
Support:

Appearance
Theme
Compact mode
Accessibility
Vault
Default view
Sorting
Default folder
Security UX
Auto-lock
Clipboard timeout
Reveal timeout
Sensitive-action confirmation
Password Generator
Default length
Default template
Notifications
Security notifications
Sharing notifications
Expiration warnings
91. Privacy
Do not collect unnecessary telemetry.

Never collect:

Passwords
Vault plaintext
Secret custom fields
TOTP secrets
Encryption keys
Secure notes
Analytics, if implemented, must be privacy-preserving and optional.

92. Data Deletion
Support:

Delete item
Empty trash
Delete account
Delete organization
Remove member
Clearly define cryptographic deletion semantics.

Deletion must be audited.

93. Organization Ownership Transfer
Support ownership transfer.

Require:

Authorization
Step-up authentication
Confirmation
Audit event
Do not accidentally delete organization data when removing an owner.

94. Multi-Organization Context
Users can belong to multiple organizations.

Provide a clear organization switcher.

Example:

Personal

Acme Engineering

Open Source Project

Consulting
Never accidentally perform an operation in the wrong organization.

95. Security Headers
Implement:

CSP
HSTS
X-Content-Type-Options
Referrer-Policy
Permissions-Policy
Appropriate frame protections
Secure cookie configuration
Avoid unsafe inline scripts.

Use Trusted Types where practical.

96. CSRF
Use appropriate CSRF protection depending on the authentication architecture.

Do not assume SameSite alone is sufficient for every deployment scenario.

Test CSRF explicitly.

97. XSS
Treat XSS as critical.

Avoid:

dangerouslySetInnerHTML
unless absolutely necessary and safely sanitized.

Never render imported HTML directly.

98. API Security
Every API request must:

Authenticate
Validate input
Authorize resource
Authorize action
Apply policy
Apply rate limits
Return safe errors
Generate audit event when appropriate
Never trust client-provided:

userId
organizationId
vaultId
itemId
role
permission
field visibility
99. IDOR Protection
Explicitly test every resource.

Example:

User A

GET /items/UserBItem
must fail.

Test:

Users
Organizations
Teams
Roles
Vaults
Folders
Items
Fields
Shares
Sessions
Devices
Audit logs
100. Error Handling
Never expose:

Stack traces
SQL errors
Encryption internals
Secrets
Internal service details
Use consistent errors:

ValidationError
AuthenticationError
AuthorizationError
NotFoundError
ConflictError
RateLimitError
InternalError
101. Rate Limiting
Rate-limit:

Registration
Login
Password reset
Recovery
Passkey operations
Sharing
Export
Import
API requests
Use Redis where appropriate.

102. Database Design
Create normalized PostgreSQL schema.

Potential entities:

users
user_credentials
user_public_keys
passkeys
sessions
devices

organizations
organization_members
teams
team_members

roles
permissions
role_permissions
user_roles
team_roles

vaults
vault_members

folders
folder_members

items
item_versions

custom_field_definitions
custom_field_values

sharing_grants
sharing_invitations
key_envelopes

attachments

password_generator_templates

security_policies

notifications

audit_events

import_jobs
export_jobs
Do not blindly use this list.

Design appropriate relationships and indexes.

103. Database Security
Use:

Foreign keys
Unique constraints
Appropriate indexes
Transactions
Row ownership validation
Cascading rules carefully
Soft deletion where appropriate
Never store plaintext secrets.

104. Synchronization
Design multi-device synchronization.

Support:

Revisions
Version numbers
Incremental sync
Conflict detection
Conflict resolution
Tombstones
Deleted items
Shared-item synchronization
Do not blindly use last-write-wins.

Document conflict resolution.

105. Offline Readiness
Design the client so future offline support is possible.

If offline functionality is implemented:

Encrypt local storage
Minimize persistence of decrypted data
Lock after inactivity
Protect cached vault data
Handle synchronization conflicts
Do not store plaintext vault data casually in IndexedDB/localStorage.

106. Performance
Target:

Fast initial load
Efficient hydration
Efficient encryption
Virtualized large lists
Lazy loading
Minimal network calls
Efficient search
Test with:

100 items
1,000 items
10,000 items
50,000 items
107. Accessibility
Target WCAG 2.2 AA.

Support:

Keyboard navigation
Screen readers
Focus management
Visible focus
High contrast
Reduced motion
Accessible dialogs
Accessible dropdowns
Accessible forms
108. Testing
Unit
Test:

Encryption
Decryption
KDF
Password generator
Permission evaluation
Policy evaluation
Custom field validation
Import parsers
Conflict resolution
Integration
Test:

Registration
Login
Passkeys
Sessions
Vault
Sharing
Permissions
Import
Export
Audit
Recovery
E2E
Test:

Register
Login
Create vault
Create item
Generate password
Save item
Lock vault
Unlock vault
Share item
Accept share
Change permission
Revoke share
Import
Export
Logout
Login again
109. Authorization Testing
Create dedicated tests proving:

User A cannot access User B
Viewer cannot edit
Editor cannot reveal
User cannot export
Revoked user cannot access
Expired share cannot access
Explicit deny works
Permission inheritance works
Field permissions work
Organization isolation works
Team permissions work
Temporary permissions expire
Permission changes invalidate caches
110. Security Testing
Test:

XSS
CSRF
SQL injection
IDOR
SSRF
Session fixation
Session hijacking
Replay
Brute force
Rate-limit bypass
Permission escalation
Malformed ciphertext
Tampered ciphertext
Invalid authentication tags
Malicious import files
Malicious attachments
111. Dependency Security
Implement:

npm audit
Dependency scanning
Dependabot or equivalent
Secret scanning
Container scanning
Lockfiles
Never commit secrets.

112. Docker
Provide:

Dockerfile.frontend
Dockerfile.backend
docker-compose.yml
Local services:

Frontend
Backend
PostgreSQL
Redis
Use multi-stage production builds.

Avoid running containers as root.

113. Environment
Provide:

.env.example
Separate:

development
test
staging
production
Validate configuration at startup.

Never commit real secrets.

114. CI/CD
Pull request:

Install
Typecheck
Lint
Unit Tests
Integration Tests
Build
Security Scan
Main:

Build
Test
Container Build
Security Scan
Deploy Staging
Smoke Tests
Production deployment should require explicit approval.

115. Monitoring
Monitor:

API latency
Error rate
Authentication failures
Database performance
Redis health
CPU
Memory
Unusual traffic
Rate-limit violations
Do not expose monitoring credentials.

116. Backups
Support:

Database backups
Encrypted backups
Retention
Restore testing
Disaster recovery
Backups must not accidentally expose plaintext secrets.

117. Disaster Recovery
Document:

Recovery point objective
Recovery time objective
Backup restoration
Encryption key handling
Database recovery
Redis recovery
Application recovery
Test restore procedures.

118. Documentation
Create:

README.md
ARCHITECTURE.md
SECURITY.md
THREAT-MODEL.md
CRYPTOGRAPHY.md
AUTHORIZATION.md
SHARING.md
SYNC.md
DATABASE.md
API.md
IMPORT-EXPORT.md
DEPLOYMENT.md
BACKUP-RECOVERY.md
CONTRIBUTING.md
Document all security assumptions.

119. API Documentation
Use OpenAPI.

Document:

Endpoint
Authentication
Authorization
Request
Response
Validation
Errors
Rate limits
Security considerations
120. Project Structure
Use a maintainable structure similar to:

password-manager/
│
├── apps/
│   ├── web/
│   │   ├── app/
│   │   ├── components/
│   │   ├── features/
│   │   ├── hooks/
│   │   ├── lib/
│   │   ├── stores/
│   │   └── styles/
│   │
│   └── api/
│       ├── src/
│       │   ├── auth/
│       │   ├── users/
│       │   ├── organizations/
│       │   ├── teams/
│       │   ├── roles/
│       │   ├── permissions/
│       │   ├── vaults/
│       │   ├── folders/
│       │   ├── items/
│       │   ├── custom-fields/
│       │   ├── sharing/
│       │   ├── generator/
│       │   ├── sessions/
│       │   ├── devices/
│       │   ├── security/
│       │   ├── audit/
│       │   ├── import/
│       │   ├── export/
│       │   ├── attachments/
│       │   ├── notifications/
│       │   ├── policies/
│       │   └── common/
│       └── test/
│
├── packages/
│   ├── crypto/
│   ├── authorization/
│   ├── validation/
│   ├── shared-types/
│   ├── api-client/
│   └── importers/
│
├── prisma/
│   ├── schema.prisma
│   └── migrations/
│
├── tests/
│   ├── unit/
│   ├── integration/
│   ├── security/
│   └── e2e/
│
├── docs/
│
├── docker/
│
├── .github/
│   └── workflows/
│
├── docker-compose.yml
├── .env.example
├── README.md
└── LICENSE
Adjust this structure if architectural analysis indicates a better organization.

121. Open Source Requirements
The project is open source.

Provide:

LICENSE
CONTRIBUTING.md
CODEOFCONDUCT.md
SECURITY.md
Issue templates
Pull request template
Development setup
Architecture documentation
Security reporting process
Do not include proprietary SaaS functionality.

122. Self-Hosted Deployment
The application must be deployable by users on their own infrastructure.

Support:

Docker Compose
Environment variables
PostgreSQL
Redis
Reverse proxy
TLS termination
Backup
Restore
The application must not require an external vendor account.

123. No Vendor Lock-In
Avoid making core functionality dependent on:

Proprietary authentication providers
Proprietary databases
Proprietary cloud services
SaaS-only APIs
Optional integrations may exist, but core password management must remain self-contained.

124. Security UX Principles
Security should be strong without being annoying.

Examples:

Instead of:

ERROR
Use:

Your session expired.
Sign in again to unlock your vault.
For sensitive actions:

Reveal Production Password

This is a highly sensitive credential.

[Cancel]
[Authenticate & Reveal]
125. Definition of Done
The application is NOT complete merely because CRUD works.

It is complete only when:

Security
Threat model exists
Cryptographic architecture documented
No plaintext vault secrets stored server-side
Recovery architecture documented
Secure authentication implemented
Passkeys implemented
Sessions protected
Device management implemented
Rate limiting implemented
XSS protections implemented
CSRF protections implemented where applicable
IDOR protection tested
Authorization centralized
Security headers configured
Vault
Login items
Secure notes
Cards
Identities
SSH keys
API credentials
TOTP
Attachments
Custom fields
Folders
Tags
Favorites
Version history
Trash
Sharing
Vault sharing
Folder sharing
Item sharing
Field-level sharing
Key envelopes
Invitations
Expiration
Revocation
Audit logging
Permissions
Menu-level permissions
Page-level permissions
Resource-level permissions
Action-level permissions
Field-level permissions
Explicit deny
Permission inheritance
Temporary permissions
Roles
Teams
User-specific grants
Permission simulator
Risk levels
Step-up authentication
Password Generator
Dedicated menu
Secure generation
Random passwords
Passphrases
PINs
Templates
Template permissions
Item-creation integration
Dashboard
Overall statistics
Security statistics
Sharing statistics
Activity
Quick actions
Security Center
Audit
Security actions logged
Application actions logged
No secret values in logs
Append-oriented logs
Search/filter
Retention
Export
Log management
Audit access itself audited
Import/Export
Multiple password-manager formats
Canonical import model
Preview
Duplicate detection
Conflict resolution
Encrypted export
Plaintext export policy
Secure file handling
Settings
Preferences
Account
Security
Vault
Organization
Privacy
Import/Export
Log Management
Quality
Unit tests
Integration tests
E2E tests
Security tests
Accessibility testing
Performance testing
Docker deployment
CI/CD
Backup/restore
Documentation
126. Critical Engineering Rules
Rule 1 — Never Invent Cryptography
Use established algorithms and reviewed libraries.

If uncertain:

STOP.

Explain the alternatives.

Do not proceed with an unreviewed cryptographic design.

Rule 2 — Never Trust the Frontend
The frontend can hide buttons.

The backend MUST enforce:

Authentication
Authorization
Permissions
Policies
Resource ownership
Field access
Rule 3 — Separate Permission From Encryption
Permission answers:

Who is allowed to access this?
Cryptography answers:

Who can actually decrypt this?
Both must be correct.

Rule 4 — Never Log Secrets
Never log:

Passwords
API keys
TOTP secrets
Encryption keys
Master passwords
Secure notes
Card CVV
Recovery secrets
Secret custom fields
Rule 5 — Security-Sensitive Actions Must Be Audited
Examples:

Password reveal
Password copy
Export
Sharing
Permission changes
Role changes
Recovery
Passkey changes
Security setting changes
Rule 6 — Do Not Build Everything at Once
Implement incrementally.

127. Implementation Phases
Phase 0 — Architecture
Before coding:

Produce:

Architecture diagram
Threat model
Trust boundaries
Cryptographic model
Key hierarchy
Recovery model
Authorization model
Permission registry
Sharing protocol
Synchronization protocol
Database schema
API design
Folder structure
Do NOT generate thousands of lines of code.

Phase 1 — Project Foundation
Implement:

Monorepo
Next.js
NestJS
PostgreSQL
Prisma
Redis
TypeScript
ESLint
Prettier
Docker
Testing
CI
Phase 2 — Authentication
Implement:

Registration
Login
Logout
Sessions
Password change
Passkeys
Devices
Rate limiting
Phase 3 — Cryptographic Foundation
Implement:

KDF
Key hierarchy
Encryption
Decryption
Key wrapping
Encryption versioning
Crypto tests
Do not proceed until crypto tests are comprehensive.

Phase 4 — Vault
Implement:

Vault
Folders
Items
Custom fields
Tags
Favorites
Search
Trash
Version history
Phase 5 — Password Generator
Implement:

Generator
Templates
Template permissions
Item creation integration
Phase 6 — Sharing
Implement:

Public/private key architecture
Key envelopes
Invitations
Vault sharing
Folder sharing
Item sharing
Field sharing
Expiration
Revocation
Phase 7 — Authorization
Implement:

Organizations
Teams
Roles
Permission registry
ACL
Inheritance
Explicit deny
Temporary permissions
Permission simulator
Policy engine
Phase 8 — Dashboard/Security
Implement:

Dashboard
Security Center
Security scoring
Notifications
Activity
Phase 9 — Audit
Implement:

Central audit service
Audit events
Search
Filtering
Retention
Log management
Tamper-evident architecture
Phase 10 — Import/Export
Implement:

Canonical model
Import adapters
Preview
Duplicate detection
Conflict resolution
Encrypted export
Export permissions
Phase 11 — Attachments/TOTP
Implement:

Encrypted attachments
TOTP
QR import
Secure file handling
Phase 12 — Hardening
Perform:

OWASP review
Threat-model review
Authorization review
Cryptographic review
Dependency audit
Penetration-style testing
XSS testing
CSRF testing
IDOR testing
Permission escalation testing
Phase 13 — Deployment
Implement:

Production Docker
Reverse proxy configuration
TLS
Monitoring
Backups
Restore
Disaster recovery
128. Required Development Behavior
Act as a senior engineering team.

Do NOT behave like a code autocomplete system.

Before implementation:

Analyze requirements.
Identify contradictions.
Identify security risks.
Identify missing dependencies.
Propose architecture.
Explain tradeoffs.
Design data model.
Design API.
Design tests.
Then implement.
If a requirement conflicts with security:

STOP and explain.

If an implementation is only suitable for an MVP:

Clearly label it:

MVP LIMITATION
and explain the production solution.

129. Final Architecture Principle
The complete system should conceptually be:

                           USER
                             |
                      Authentication
                             |
                    Session / Passkey
                             |
                    Authorization Engine
                             |
        +--------------------+--------------------+
        |                    |                    |
        v                    v                    v
    Dashboard              Vault                Sharing
        |                    |                    |
        |              +-----+-----+              |
        |              |           |              |
        |           Folders      Items            |
        |                           |              |
        |                      Custom Fields       |
        |                           |              |
        |                    Field Permissions     |
        |                           |              |
        +-------------+-------------+--------------+
                      |
               Security / Audit
                      |
               Policy Engine
                      |
              Encrypted Data Layer
                      |
               PostgreSQL / Redis
The final product must be:

Open source
Self-hosted
Local-user managed
Secure
Zero-knowledge-oriented
Multi-user
Permission-driven
Cryptographically sound
Auditable
Extensible
Accessible
Fast
Maintainable
Do NOT implement:

SaaS billing
Subscription enforcement
SCIM
SAML
OIDC/SSO
External identity-provider dependency
The application must work independently with its own local user-management system.

130. First Task
Before writing application code, produce the following artifacts:

Complete system architecture
Threat model
Cryptographic/key hierarchy design
Account recovery design
Authorization architecture
Complete permission registry
Sharing/key-envelope protocol
Vault synchronization protocol
Complete PostgreSQL/Prisma schema
REST API/OpenAPI specification
Frontend route structure
Frontend component architecture
Backend module architecture
Import/export canonical model
Audit event catalog
Security policy model
Testing strategy
Docker/deployment architecture
Backup/disaster recovery architecture
Implementation roadmap
Do not begin by generating the full application.

First validate the architecture.

Then implement one phase at a time.

The final implementation must prioritize security, correctness, maintainability, and user experience over speed of code generation. :::

This version removes the SSO/SCIM/licensing/subscription scope and treats the project as an open-source, self-hosted application with its own local users and organizations. It also incorporates the features you've added throughout the conversation, including the granular permission model, field-level encryption/sharing, generator templates, dashboard, complete audit trail, import/export, settings/log management, recovery, devices, TOTP, attachments, version history, and security center.
