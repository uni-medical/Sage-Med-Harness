---
name: sagemed-component-authoring
description: Use when a documented capability gap warrants a reusable SageMed component or the user asks to adapt a paper or pinned repository method.
---

Search existing capabilities first. Reuse an installable implementation through the native installer when its interface covers the gap. Record the selected version, license evidence, and what was adapted from source.

Use `med_cli` with `args: ["create", "draft", QUERY]` for a reusable component draft. Local drafts are the default. `research: true` invokes the existing approval path for configured research using papers, pinned repositories or documentation. For an implementation already written by the current Agent, use `["create", "draft", QUERY, "--paper", FILE, "--role", "environment", "--module", CODE, "--tests", TESTS]`. Supply actual local files through native FS. A source URL belongs in provenance. Omitting implementation files for paper generation or requesting paper feedback may require the separately configured model and approval.

Use the native `review.phase`, `review.digest` and `nextActions`. Review `produce` material and then the actual `add` candidate according to the current receipt. Reconcile unknown outcomes through `create history` before retrying. Check `ready`, concrete installation/verification evidence, and the target Host's own activation separately. Paper-generated `dsh-plugin` components may lack an Agent binding adapter. Keep the reviewable draft and use the scoped native Creator path when the current task needs a custom tool now. Component admission and user Save are separate actions.
