## Summary

Closes #<!-- issue number -->

<!-- Briefly describe what changed and why. -->

## Before / After

<!-- Reproduction steps, sample output, or short comparison showing the fix or new behavior. -->

## Verification

<!-- Exact commands you ran and key results (note any checks skipped in your environment). -->

```bash
node --check scripts/qa-driver.mjs
node --check scripts/dom-probes.js
node --check scripts/report-builder.mjs
python3 -m py_compile scripts/sync-tokens-hook.py
node --test
```

## Checklist

- [ ] Scoped to a single task/issue from `README.md`.
- [ ] Does not modify upstream `gstack`.
- [ ] Zero extra npm dependencies for core scripts (Node built-ins + Python stdlib only).
- [ ] No `data/`, screenshots, local URLs, secrets, or telemetry logs committed.
- [ ] Preserves strict `dom_only` / `vision_only` / `hybrid` arm separation and `QA_RUN_ID=` anchor line.

## AI Disclosure (optional)

<!-- If an AI coding agent authored or assisted with this PR, briefly note it here. -->

---

Thanks for contributing! If `gstack-ui-qa` is useful to you or saves your coding sessions context tokens, please consider giving the repository a star on GitHub — it really helps others discover the project: https://github.com/UnknownObject777/gstack-ui-qa
