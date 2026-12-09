<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Paper Plugin Generation & Repair

Paper plugins are created and validated through `sagemed-cli create`. This directory handles Europe PMC full-text retrieval, frozen paper materials, generation prompts, and automated repair of failing implementations. The unified CLI lives at `cli/commands/create/create-cli.ts` and shares the same draft workflow, independent admission checks, Formal inventory, and DSH installer.

You can follow the repository walkthrough to generate a plugin from a method note, pass independent admission, and run a real task in an assembled named Profile: [English walkthrough](../../../../README.md#create-new-components) · [中文流程](../../../../README.zh.md#创造新组件)

```bash
sagemed-cli search "context compression" --limit 5
sagemed-cli create draft "Implement an evidence-based context mechanism" --from ./method.md --role contextMemory --new-plugin
sagemed-cli create review --draft DRAFT_ID
sagemed-cli create build --draft DRAFT_ID --accept DIGEST --checks ./independent.mjs --repair
sagemed-cli install FORMAL_ENTRY_ID --profile paper-method
```

To fetch open full text automatically from search results, run `create draft QUERY --search-papers`. For a known paper, pass `--from PMC_ID`. Both paths share the same multi-round verification entry point. Independent admission runs inside a real DSH Profile, and the resulting Formal Entry ID returned by `build` can be connected directly into Meta Harness.

## Plugin Entrypoint & Revisions

- `apply(ctx, config)` is invoked when DSH loads the plugin to register tools or mechanisms. The context example registers the `medical-evidence` section here.
- The `accept-with-repair` action from `create review` takes a reviewed independent check file and invokes `create build --repair --checks FILE`. Each plugin allows up to five repair rounds by default. Every round records the revised implementation under a new Entry ID while reusing the original paper, self-tests, and independent checks, returning the final Formal ID once admission passes.
- `create revise --draft ID --feedback TEXT` creates a child draft from the original draft for re-review. Feedback may request changes to the implementation or self-tests. When accepting, supply the new draft ID and review digest.

[Context plugin implementation](../../../../docs/examples/metaharness/context/index.mjs) · [Live repair demo](../../../../docs/examples/metaharness/README.md#create-auto-repair-demo)
