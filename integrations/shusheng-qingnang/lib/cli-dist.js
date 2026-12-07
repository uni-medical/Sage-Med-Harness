import {statSync} from 'node:fs';
import {join} from 'node:path';

/**
 * Compiled DSH-Med CLI modules the workbench loads directly, keyed by their flat (pre-domain) dist name.
 * The CLI groups src/ by domain; older catalogs still ship the flat layout, so both are accepted.
 */
const DOMAIN_LAYOUT = Object.freeze({
  'cli-inventory.js': 'catalog/cli-inventory.js',
  'capability-retrieval.js': 'search/capability-retrieval.js',
  'search.js': 'search/search.js',
  'profile-planner.js': 'workflow/profile-planner.js',
  'entry-edit-policy.js': 'entry/entry-edit-policy.js',
  'entry-index.js': 'entry/entry-index.js',
  'entry-edit-cli.js': 'authoring/entry-edit-cli.js',
  'entry-add-draft.js': 'authoring/entry-add-draft.js',
  'snapshot-digest.js': 'shared/snapshot-digest.js',
});

/** Resolve a CLI dist module: the domain layout when present, otherwise the legacy flat path. */
export function cliDistFile(root, name) {
  const domain = DOMAIN_LAYOUT[name];
  if (domain) {
    const file = join(root, 'dist', ...domain.split('/'));
    if (statSync(file, {throwIfNoEntry: false})?.isFile()) return file;
  }
  return join(root, 'dist', ...name.split('/'));
}
