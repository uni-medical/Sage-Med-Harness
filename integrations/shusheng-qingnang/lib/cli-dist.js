import {statSync} from 'node:fs';
import {join} from 'node:path';

/**
 * Compiled SageMed CLI modules the workbench loads directly, keyed by their logical name.
 * Resolves the current cli/ layout first, with fallback to older domain/flat layouts.
 */
const MODULE_LAYOUTS = Object.freeze({
  'sagemed-cli.js': ['bin/sagemed-cli.js', 'dsh-med.js'],
  'cli-inventory.js': ['core/catalog/cli-inventory.js', 'catalog/cli-inventory.js'],
  'capability-retrieval.js': ['commands/search/capability-retrieval.js', 'search/capability-retrieval.js'],
  'search.js': ['commands/search/search.js', 'search/search.js'],
  'profile-planner.js': ['commands/metaharness/profile-planner.js', 'workflow/profile-planner.js'],
  'metaharness-settings.js': ['commands/metaharness/settings.js', 'metaharness/settings.js'],
  'entry-edit-policy.js': ['core/catalog/entry-edit-policy.js', 'entry/entry-edit-policy.js'],
  'entry-index.js': ['core/catalog/entry-index.js', 'entry/entry-index.js'],
  'create-cli.js': ['commands/create/create-cli.js', 'authoring/create-cli.js'],
  'entry-edit-cli.js': ['commands/create/entry-edit-cli.js', 'authoring/entry-edit-cli.js'],
  'entry-add-draft.js': ['commands/create/entry-add-draft.js', 'authoring/entry-add-draft.js'],
  'snapshot-digest.js': ['core/shared/snapshot-digest.js', 'shared/snapshot-digest.js'],
});

/** Resolve a CLI dist module: current cli/ layout when present, otherwise legacy layouts. */
export function cliDistFile(root, name) {
  const candidates = MODULE_LAYOUTS[name];
  if (candidates) {
    for (const rel of candidates) {
      const file = join(root, 'dist', ...rel.split('/'));
      if (statSync(file, {throwIfNoEntry: false})?.isFile()) return file;
    }
  }
  return join(root, 'dist', ...name.split('/'));
}
