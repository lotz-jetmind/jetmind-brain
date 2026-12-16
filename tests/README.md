# Brain checks

Run `npm test` from the Brain project after installing its locked dependencies. The Node tests exercise route handlers with simulated sessions, database access and model calls. The page tests render React to static HTML. No credentials or operational data are required.

For a separate production build, use `npx prisma generate`, `npx tsc --noEmit` and `DOCKER_BUILD=1 npm run build` on an isolated checkout. The build uses installed fonts and system fallbacks. The generated Prisma client mirrors fields from Core. Core owns the database migrations.

## Checks for the release candidate

- Start the standalone build with a fresh local PostgreSQL database prepared using Core migrations. Confirm sign-in, session role and organisation, then sign-out and a rejected unauthenticated statistics request.
- Compare dashboard counts with the database above the previous limits of 100 tasks and 200 occurrences. Check both closed task statuses, one missing data source, the trend without a previous value and month boundaries.
- Create separate test notes for two organisations and the platform. Confirm that each list contains only its own active notes, even if a different organisation is specified in the submitted data.
- Use a simulated model for queries and manual proposals. Compare selected fields and organisation filters across the eight topics. Verify that a different organisation’s manual is rejected before inference. Proposals based on headings need review against the full manual.

The tests cover selected behaviours. Deployment, real model use and the review of operator procedures remain separate work.
