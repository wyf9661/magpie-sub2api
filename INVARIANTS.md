# Sub2API plugin invariants

Verification method: deterministic property tests (`test/property.test.mjs`)
with seeded generators plus the existing host/plugin suites. Bounded checks
and algebraic arguments are used; no mechanized proof of the whole plugin.

## Invariants

1. **Catalog shape is total and deterministic.** Every exposed model has
   exactly one route and vice versa; blocked/prototype ids never appear; route
   key ids are unique; the same sources/options produce the same ids in the
   same order. Same-protocol groups merge into one canonical upstream id;
   different-protocol groups keep a unique `@sub2api:` namespace; namespace
   ids round-trip through `parseNamespacedApiId` (which never throws).
2. **Legacy aliases are safe compatibility only.** A legacy namespaced pick is
   exposed only when an exact group/key entry still exists; vanished groups or
   keys never create an alias route. Merged context is the smallest known
   positive window (never a fabricated 200K fallback — historical fix); output
   limit is the largest known positive value; unknown limits stay absent so
   Magpie can consult models.dev.
3. **Same-origin path validation is strict and idempotent.** `normalizeSite`
   and `normalizeEndpointPath` reject cross-origin URLs, protocol-relative
   paths, userinfo, query/hash, `%`/backslash/control characters, double
   slashes and dot segments; canonical paths round-trip and same-origin
   absolute URLs resolve to the same root-relative path.
4. **Request replay is byte-stable and bounded.** Retries reuse identical UTF-8
   bytes for every candidate in preference order; each key is attempted at
   most once; an unchanged string body is forwarded byte-for-byte without
   JSON re-encoding; when a body is rewritten stale entity headers
   (`content-length`, `content-encoding`, `digest`, ...) are removed; error
   bodies are capped at 64 KiB / 2 s and cancellation stops further fetches.
5. **Direct-key local usage is conservative.** Same-label direct-key accounts
   are never merged (ambiguous label reports ambiguity); malformed/overlong
   rows are skipped; files over the byte cap or unreadable fail closed; the
   aggregate cache key is path+mtime+size+provider+day and is validated by a
   stat before reuse. `beijingDate` equals Intl Asia/Shanghai across
   2000–2100 (fixed UTC+8 arithmetic + memoized day string; historical
   formatter dominated large scans).
6. **Registry grouping is collision-free.** Provider ids derived from sites
   are unique, a single add slot is always present, foreign provider ids are
   never claimed, and migrated source records hidden by the journal do not
   resurrect.

## Residual / unverified

* Regression/failover guarantees rely on the host's `Request` and fetch
  semantics; tests use Node/Bun offline fixtures, not a real gateway.
* `siteRegistry` concurrency assumes the host's lock discipline; journal
  consistency across a crash is covered by existing regression tests, not a
  formal crash model.
* Model limits and group behavior depend on upstream site responses; only
  observed shapes are tested.
