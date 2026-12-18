---
name: pare-ts
description: Use pare-ts to navigate module topology, detect duplicate helpers, and enforce structural, coverage, and hygiene invariants in TypeScript repositories.
---

<!-- BEGIN MANAGED: SKILL.base.md -->
# `pare` Structural Hygiene Skill

Use `pare` to navigate module topology, avoid duplicating existing helpers, and verify structural invariants before running slow full-suite builds.

## Fast Agent Loop
1. **Before writing a new helper:** Query existing symbols (`map`) so you reuse existing utilities instead of creating near-duplicates.
2. **After editing source files:** Query impacted tests (`affected <files>`) and run only those tests first.
3. **Before concluding your turn:** Run `check --format json` on touched paths to catch import cycles, AST clones, hollow tests, and ad-hoc bypasses in milliseconds.

## Strict Suppression Rules (Never Cheat)
- **Never** silence a failing check without fixing the root cause unless the symmetry/exception is genuinely intentional.
- **Always attach a reason** using `-- <reason>`:
  - `<comment> pare: ignore <namespace>/<rule> -- <concrete domain reason>`
- Omitting `-- <reason>` triggers a **Strong Warning** (or `error` when `[governance] require_suppression_reason = true`).
- Even with a reason, suppressions remain visible as **Weak Warnings** (`note`) with your rationale attached.
- **Never** add bare linter/typechecker bypasses (`# type: ignore`, `# noqa`, `@ts-ignore`, `#[allow(clippy::all)]`); always include the specific code and rationale.
- `[governance]` locks in `pare.toml` cannot be relaxed via inline `/// pare` metadata blocks.

## Output & Exit Codes
- `0`: Pass (zero errors; strong/weak warnings may still be printed)
- `1`: Policy error (`error` diagnostic)
- `2`: Configuration or runtime error
- **Target Environment Masking:** Configure `[rules.coverage.env]` in `pare.toml` to mask inactive OS, SDK/API-level, or custom target branches during coverage checks (unconfigured symbols stay active).
<!-- END MANAGED: SKILL.base.md -->

<!-- BEGIN MANAGED: overlays/typescript.md -->
## TypeScript (`pare-ts`) Workflow
- **Zero-config run:** `pare-ts check --format json`
- **Impacted tests:** Use `pare-ts affected <files>` to run targeted `vitest`/`jest` suites first.
- **Coverage gate:** Consumes V8/Istanbul coverage artifacts and masks inactive `process.platform` guards.
- **Bypass hygiene:** Avoid bare `@ts-ignore` / `eslint-disable`; prefer `@ts-expect-error` with a specific rationale.
- **Inline syntax:** `// pare: ignore <rule-id> -- <reason>` and `// /// pare` ... `// ///`.
<!-- END MANAGED: overlays/typescript.md -->
