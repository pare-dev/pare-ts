# Changelog

All notable changes to `pare-ts` will be documented in this file.

## [Unreleased]

## [0.1.0] - 2026-12-18
- Initial scaffold synced from `pare-spec` (`23b419f`) with `Makefile` and cross-platform CI matrix (`ubuntu`, `macos`, `windows`).
- Implemented zero-dependency `pare.toml` / `package.json` config discovery, `[governance]` locks, canonical `text`/`json`/`sarif` report encoders, baseline lockfile, CLI (`check`, `map`, `affected`, `baseline`, `skill install`), and Windows-safe atomic skill installer.
- Implemented TypeScript Compiler API workspace walker (`tsconfig.json` `paths`/`baseUrl`, `.js` -> `.ts` ESM remapping, index-sliced wildcard substitution for CodeQL), module topology (`dag/import-cycle`, `dag/import-budget`), test hygiene (`hygiene/assertionless-test`, `hygiene/tautological-check`, `test/ignored-error`, `hygiene/max-complexity`), generated-code detection, ad-hoc bypass audits, and inline `pare:` directives.
- Implemented Istanbul/LCOV/`pare-coverage.json` coverage ingestion, `file_min > groups > global` floor precedence, three-valued `process.platform`/`[rules.coverage.env]` static masking, `--show-missing`, all 6 `pare-spec` conformance suites, meta/scale/adversarial suites, AST mutation harness, 100% line/branch `c8` coverage gate, and `0/0/0` dogfood gate.
