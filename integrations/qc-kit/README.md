<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Optional DSH-Med QC Kit

This integration prepares an optional QC Kit for component authors. The public entry point is `sagemed-cli evaluate`; the existing scoring backend is reused. It does not add another CLI backend, install dependencies, or start evaluations automatically.

- [English guide](../../docs/evaluate.md)
- [Chinese guide](../../docs/evaluate.zh.md)
- [Published kit](https://github.com/uni-medical/Sage-Med-Harness/releases/tag/qc-kit-20261202): `dsh-med-qc-20261202-ecosystem.2.tar.gz`, 25,332,126 bytes
- SHA256: `7676e33cf5e5962cd69730d19004db0fa563641b91902867aa38d21062d5216c`
- `prepare.py` rebuilds it byte for byte from the original `qc-kit-20261125` archive (kept in a private repository); it also replaces maintainer-machine paths in the example inventory with same-length placeholders
- Original base: `qc-kit-20261125`, source `b327789ef8c5ff6e0185dd224305cae2ebd88365`
- Converter and downstream source revision: `cf9572b2b63e7a6efd76bcedb3dd633af8253eb6`
- [Exact optional release descriptor](release.json), [kit instructions](README-kit.md), [upstream source records](upstream-source.json), [parser notices](notices/manifest.json)

Use Linux x86_64, Python 3.12, and git. Bundled Node dependency engines require `>=20.19.0`; Node 24.9+ is recommended. Install the kit's Python requirements before use. Credentials stay local, and live model evaluations require the user's service configuration and request budget.

The original download remains byte-for-byte unchanged. The integrated candidate adds six pinned first-party modules: the paper-inventory converter, its declaration helper, and four consumers. Recorded local fixes reject ambiguous identities, unsafe links/paths, and colliding output roots, and support replacing an existing output on Windows. Two offline test files accompany the source; the upstream fixture writes explicit LF bytes on Windows. No scoring backend was rewritten.

`prepare.py` is a maintainer-only, standard-library packaging recipe. It verifies the exact original archive, applies the recorded overlay, retains existing notices, adds eight upstream license texts for the five retained parser libraries, and removes the unused whole-language bundle. It refuses an existing output directory and never runs component code or QC. The default ecosystem archive includes only the optional release descriptor and guides, not this kit or its dependencies.

Source/QC presence, integrity, QC operation, Formal admission, and scientific validity are separate claims. Offline tests passed with five Windows symlink cases skipped because privileges were unavailable. Native Linux parsing and complete QC/model execution have not been performed. Broader notice coverage in the unchanged original whole-language bundle remains unresolved; the integrated candidate's review applies only to its retained footprint.
