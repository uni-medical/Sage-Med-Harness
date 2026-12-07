import assert from 'node:assert/strict'
import {SEARCH_CURSOR} from './discovery-view.js'

/** Select native commands; DSH-Med owns Entry generation, digests and admission. */
export function planCli(input) {
  assert(input && typeof input === 'object' && Object.keys(input).every(k => ['args', 'research', 'view'].includes(k)), 'Invalid med_cli input')
  assert(Array.isArray(input.args) && input.args.length > 0 && input.args.length <= 40, 'Provide 1..40 CLI arguments')
  assert(input.args.every(a => typeof a === 'string' && a.length > 0 && a.length <= 20000 && !/[\x00-\x1f\x7f]/.test(a)), 'Invalid CLI argument')
  // Normalize before permission/effect classification and receipt hashing.
  const argv = input.args[0] === 'create' ? ['metaharness', 'edit', 'add', ...input.args.slice(1)] : [...input.args]
  assert(input.view === undefined || input.view === 'full' && argv[0] === 'inspect', 'view=full is only available for inspect; use the search cursor for more candidates')
  const files = [], request = { argv, files, mutation: false, research: false, help: false, ...(input.view ? {view: input.view} : {}) }
  assert(argv[0] !== 'entryedit', 'entryedit was replaced by metaharness edit; use metaharness edit add history for existing drafts')
  assert(!(argv[0] === 'metaharness' && argv[1] === 'paper2plugin'), 'paper2plugin was replaced by metaharness edit add QUERY --paper FILE [--module FILE --tests FILE]; inspect drafts with metaharness edit add history')
  const helpFlags = ['--help', '-h', '--help-all']
  if (argv.length === 1 && helpFlags.includes(argv[0])) {
    assert(input.research === undefined, 'Help does not perform research')
    request.help = true; return request
  }
  function options(start, allowed, positionalCount = 0, repeat = []) {
    const found = new Map(), positional = []
    for (let i = start; i < argv.length; i++) {
      const token = argv[i]
      if (!token.startsWith('-')) { positional.push(token); continue }
      assert(Object.hasOwn(allowed, token), 'Unsupported CLI option: ' + token)
      assert(!found.has(token) || repeat.includes(token), 'Duplicate CLI option: ' + token)
      if (allowed[token] === 'flag') { found.set(token, true); continue }
      const value = argv[++i]
      assert(value && !value.startsWith('-'), 'CLI option requires a value: ' + token)
      found.set(token, value)
      if (allowed[token] === 'file') files.push({ index: i, path: value })
    }
    assert(positionalCount === 'paper-query' ? positional.length === 1 || positional.length === 0 && found.has('--paper') : positional.length === positionalCount, 'Unexpected CLI positional arguments')
    return found
  }
  const command = argv[0], sub = argv[1], edit = command === 'metaharness' && sub === 'edit'
  assert(['search', 'inspect', 'neighbors'].includes(command) || command === 'metaharness' && ['edit', 'install'].includes(sub), 'Use search/inspect/neighbors or metaharness edit/install; independent Meta Harness runtime commands are not Creator operations')
  if (helpFlags.includes(argv.at(-1))) {
    const head = argv.slice(0, -1)
    assert(edit ? head.length === 2 || head.length === 3 && ['add','update','exclude','restore'].includes(head[2]) || head.length === 4 && head[2] === 'add' && head[3] === 'history' : head.length === (command === 'metaharness' ? 2 : 1), 'Help must be requested separately')
    assert(input.research === undefined, 'Help does not perform research')
    request.help = true; request.entryEdit = edit; return request
  }
  if (command === 'search') {
    if (sub === '--cursor') {
      assert(argv.length === 3 && SEARCH_CURSOR.test(argv[2]) && input.research === undefined, 'Use search --cursor TOKEN on its own')
      request.searchCursor = argv[2]
      return request
    }
    options(1, { '--type': 'value', '--source': 'value', '--role': 'value', '--limit': 'value' }, 1)
    request.searchRecord = true
  } else if (command === 'inspect' || command === 'neighbors') {
    const shared = { '--query': 'value', '--limit': 'value', '--max-bytes': 'value', '--next': 'value', '--json': 'flag' }
    const found = options(1, { ...shared, ...(command === 'inspect' ? { '--section': 'value', '--material': 'value', '--start': 'value', '--length': 'value' } : { '--mode': 'value', '--depth': 'value' }) }, 1)
    if (command === 'inspect' && !argv[1].startsWith('-') && !found.has('--material')) {
      request.inspectEntry = argv[1]
      request.inspectSection = found.get('--section') ?? 'overview'
    }
    if (found.get('--section') === 'audit') {
      assert(request.inspectEntry && [...found.keys()].every(key => ['--section', '--json'].includes(key)), 'Use inspect ENTRY --section audit [--json]')
      argv[argv.indexOf('--section') + 1] = 'overview'
    }
    request.compactDirectory = command === 'neighbors' && found.get('--mode') !== 'relations' ||
      request.inspectSection === 'interfaces' && input.view !== 'full'
    request.restoreLegacyInterface = request.compactDirectory && request.inspectSection === 'interfaces' &&
      !found.has('--next') && !found.has('--max-bytes')
    request.defaultInterfaceInspection = request.restoreLegacyInterface &&
      [...found.keys()].every(key => key === '--section' || key === '--json')
    if (request.defaultInterfaceInspection && !found.has('--json')) argv.push('--json')
  } else if (edit) {
    request.entryEdit = true
    const action = argv[2]
    assert(['add', 'update', 'exclude', 'restore'].includes(action), 'Supported Entry edits: add/update/exclude/restore; API settings and independent Harness edits are operator operations')
    if (action !== 'add') {
      options(3, action === 'update' ? { '--name': 'value', '--description': 'value', '--tags': 'value' } : {}, 1)
      request.mutation = action !== 'update' || argv.length > 4
    } else if (argv[3] === 'history') {
      assert(argv.length === 4 || argv.length === 5 && /^a-[a-f0-9]{20}$/.test(argv[4]), 'Invalid add history request')
    } else {
      const resume = argv[3] === '--draft'
      const found = options(3, resume ? { '--draft': 'value', '--accept': 'value', '--feedback': 'value' }
        : { '--paper': 'file', '--module': 'file', '--tests': 'file', '--checks': 'file', '--role': 'value', '--replaces': 'value' }, resume ? 0 : 'paper-query', ['--paper'])
      if (resume) {
        assert(/^a-[a-f0-9]{20}$/.test(found.get('--draft')), 'Invalid add draft ID')
        assert(!found.has('--accept') || /^[a-f0-9]{64}$/.test(found.get('--accept')), 'Use the current review.digest for --accept')
        assert(!(found.has('--accept') && found.has('--feedback')), 'Accept and feedback cannot be combined')
      } else {
        assert(files.filter(f => argv[f.index - 1] === '--paper').length <= 6, 'Provide at most six paper files')
        assert(found.has('--module') === found.has('--tests'), 'Supply --module and --tests together')
        assert(found.has('--paper') || !['--module', '--tests', '--checks', '--role', '--replaces'].some(flag => found.has(flag)), 'Implementation, checks and Harness role require --paper')
        if (found.has('--role')) assert(['environment', 'orchestration', 'contextMemory', 'permissions', 'evaluationFeedback'].includes(found.get('--role')), 'Invalid Entry Harness role')
        for (const file of files) assert(!/^[a-z][a-z0-9+.-]*:\/\//i.test(file.path), '--paper and code inputs require local native-FS files; fetch actual materials before adding')
      }
      request.mutation = true; request.draft = true; request.research = input.research === true
      request.entry = { ...(resume ? { id: found.get('--draft') } : {}), ...(found.has('--accept') ? { accept: found.get('--accept') } : {}), feedback: found.has('--feedback'), paper: found.has('--paper'), suppliedImplementation: found.has('--module') }
    }
  } else {
    const found = options(2, { '--dry-run': 'flag', '--json': 'flag' }, 1)
    assert(/^(skill|mcp|cli|dsh-plugin):[^\s]+$/.test(argv[2]), 'Install requires a catalog Entry id before options')
    request.install = { entryId: argv[2], dryRun: found.has('--dry-run') }
    request.mutation = !request.install.dryRun
    if (!found.has('--json')) argv.push('--json')
  }
  assert(input.research === undefined || typeof input.research === 'boolean' && request.draft, 'research applies only to metaharness edit add, resume or feedback')
  return request
}
