# Brain checks

## Authentication — release blocker

The account/session fence is not a complete authentication implementation. Core
requires verified second-factor login for SUPERADMIN. Brain's standalone
password-only credential path still does not perform that verification. Do not
deploy this draft or use real accounts until a genuine Core-compatible MFA
challenge or trusted central authentication is implemented and independently
verified. Do not broaden cookie domains or share new credentials as a workaround.

`node --test tests/auth-fence.test.mjs` (Node 22.13+ / 24+) executes the actual
Brain credential/JWT/session callbacks and protected handlers with synthetic
Prisma, password checker, session and model dependencies. It covers the status,
lock, current SUPERADMIN, explicit organisation and Core sessionVersion checks,
including revocation after password success, versionless tokens, unavailable
database, valid platform scope, and parameterized reads. It neither requests
nor verifies a second factor. A database outage prevents the currently attempted protected request from
using potentially revoked access. Cookie disposal and recovery after an outage
must be verified in the real HTTP flow.

Core owns the `User.sessionVersion` column. The account fence uses parameterized
reads against the existing Core table without changing Brain's generated
client or adding a migration. The target database schema must be checked
before deployment; a missing version column fails closed. Native Prisma and
NextAuth v4 cookie/HTTP integration on a disposable migrated PostgreSQL instance,
including logout, revocation, expired tokens and verified MFA, remain mandatory
release tests.

Run `npm test` from the Brain project after installing its locked dependencies. The Node tests exercise route handlers with simulated sessions, database access and model calls. The page tests render React to static HTML. No credentials or operational data are required.

For a separate production build, use `npx prisma generate`, `npx tsc --noEmit` and `DOCKER_BUILD=1 npm run build` on an isolated checkout. The build uses installed fonts and system fallbacks. The generated Prisma client mirrors fields from Core. Core owns the database migrations.

## Checks for the release candidate

- Once real second-factor login is implemented, start the standalone build with a fresh local PostgreSQL database prepared using Core migrations. Confirm verified sign-in, session role and organisation, then sign-out and a rejected unauthenticated statistics request. Verify lock, role/organisation change and version revocation also deny a previously valid cookie.
- Compare dashboard counts with the database above the previous limits of 100 tasks and 200 occurrences. Check both closed task statuses, one missing data source, the trend without a previous value and month boundaries.
- Create separate test notes for two organisations and the platform. Confirm that each list contains only its own active notes, even if a different organisation is specified in the submitted data.
- Use a simulated model for queries and manual proposals. Compare selected fields and organisation filters across the eight topics. Verify that a different organisation’s manual is rejected before inference. Proposals based on headings need review against the full manual.

The tests cover selected behaviours. Deployment, real model use and the review of operator procedures remain separate work.
