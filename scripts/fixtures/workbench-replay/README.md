# Workbench replay fixtures

These fixtures preserve the fields consumed by the offline regression tests from isolated DSH trials on 2026-12-14 and 2026-12-15. The ledger and medical tasks use synthetic examples. The blind evaluation retains only the answer keys, generated answers and scoring fields. It omits the original dataset prompts.

The two ledger traces check task delivery, recovery and scoring. The cohort file pairs with the original summary hashes and elapsed times to verify selection decisions. The Critic rows preserve prompt hashes, verdicts and rate limits. Each identifier has a consistent local alias where a join or uniqueness check requires it. Model fingerprints and content digests remain unchanged.

Keep these fixtures outside release archives. A passing replay establishes repeatability of the recorded calculations and decisions. It does not measure real-world clinical performance.
