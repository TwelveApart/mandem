# Architecture standard

This module analyzes Mandem repositories against the versioned architecture contract. Its issue
graph domain code parses native metadata, validates plan cross-references, and produces stable
provider operations. Application use cases keep offline checking, native metadata updates,
read-only provider comparison, and approved provider reconciliation separate.

Infrastructure adapters read raw `refs/issues/*` Git commits and call `gh api` with argument
arrays. The API composition layer exposes these capabilities to thin scripts. Native issue refs
own graph and provider-policy data; GitHub state is a one-way projection.

## Shared checker

Mandem owns `domain/rules.ts` and `domain/repository-policy.ts` policy values, including stable ARCH/DOC identities, module requirements, IO exceptions, exclusions and numerical limits. The module delegates deterministic parsing/evaluation to the exact `@twelveapart/arch-check` package and acquires snapshots through its `/node` entry. `architecture:check`, `docs:audit`, `docs:check`, staged hooks and revision consumers all use that composition. The shared package owns no issue-graph or approval enforcement.

The repository `.npmrc` directs only the `@twelveapart` scope to private GitHub Packages, preserving existing local home authentication. A user must create the Actions repository secret `TWELVEAPART_PACKAGES_READ_TOKEN` with read:packages access to the private package. The workflow exposes it as `NODE_AUTH_TOKEN` on the install step only and appends a single-quoted literal authentication placeholder to the disposable CI checkout before installation. Agents never read, copy, mint or set credentials. Local users supply their own authorized package-manager access before a genuine frozen install.
