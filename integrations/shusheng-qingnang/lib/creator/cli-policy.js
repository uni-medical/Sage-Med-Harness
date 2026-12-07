import assert from 'node:assert/strict'
import {SEARCH_CURSOR} from './discovery-view.js'

const createActions = ['search', 'draft', 'review', 'revise', 'build', 'check', 'repair', 'install', 'history']

/** Select native commands; DSH-Med owns Entry generation, digests and admission. */
export function planCli(input) {
  assert(input && typeof input === 'object' && Object.keys(input).every(k => ['args', 'research', 'view'].includes(k)), 'Invalid med_cli input')
  assert(Array.isArray(input.args) && input.args.length > 0 && input.args.length <= 40, 'Provide 1..40 CLI arguments')
  assert(input.args.every(a => typeof a === 'string' && a.length > 0 && a.length <= 20000 && !/[\x00-\x1f\x7f]/.test(a)), 'Invalid CLI argument')
  const argv = [...input.args]
  assert(input.view === undefined || input.view === 'full' && argv[0] === 'inspect', 'view=full is only available for inspect; use the search cursor for more candidates')
  const files = [], request = { argv, files, mutation: false, research: false, help: false, ...(input.view ? {view: input.view} : {}) }
  assert(argv[0] !== 'entryedit', 'entryedit was replaced by metaharness edit; use create history for existing drafts')
  assert(!(argv[0] === 'metaharness' && argv[1] === 'paper2plugin'), 'paper2plugin was merged into create; use create draft QUERY --paper FILE [--module FILE --tests FILE]')
  const helpFlags = ['--help', '-h', '--help-all']
  if (argv.length === 1 && helpFlags.includes(argv[0])) {
    assert(input.research === undefined, 'Help does not perform research')
    request.help = true; return request
  }
  function options(start, allowed, positionalCount = 0, repeat = []) {
    const found = new Map(), positional = []
    for (let i = start; i < argv.length; i++) {
      const token = argv[i]
      if (!token.startsWith('-')) {positional.push(token); continue}
      assert(Object.hasOwn(allowed, token), 'Unsupported CLI option: ' + token)
      assert(!found.has(token) || repeat.includes(token), 'Duplicate CLI option: ' + token)
      if (allowed[token] === 'flag') {found.set(token, true); continue}
      const value = argv[++i]
      assert(value && !value.startsWith('-'), 'CLI option requires a value: ' + token)
      found.set(token, value)
      if (allowed[token] === 'file') {
        assert(!/^[a-z][a-z0-9+.-]*:\/\//i.test(value), 'CLI inputs require local native-FS files')
        files.push({index: i, path: value})
      }
    }
    if (positionalCount === 'draft') {
      const material = ['--paper', '--pmcid', '--search-papers'].some(flag => found.has(flag))
      assert(found.has('--draft') ? !positional.length && !material : material ? positional.length <= 1 : positional.length === 1, 'Provide a task, document material or --draft ID')
    } else assert(positional.length === positionalCount, 'Unexpected CLI positional arguments')
    return found
  }

  const [command, sub] = argv
  const edit = command === 'metaharness' && sub === 'edit'
  const create = command === 'create'
  assert(create || ['search', 'inspect', 'neighbors'].includes(command) || command === 'metaharness' && ['edit', 'install'].includes(sub),
    'Use search, inspect, neighbors, create, or metaharness edit/install')
  if (create) request.create = true
  if (helpFlags.includes(argv.at(-1))) {
    const head = argv.slice(0, -1)
    assert(create ? head.length === 1 || head.length === 2 && createActions.includes(sub)
      : edit ? head.length === 2 || head.length === 3 && ['update', 'exclude', 'restore'].includes(head[2])
      : head.length === (command === 'metaharness' ? 2 : 1), 'Help must be requested separately')
    assert(input.research === undefined, 'Help does not perform research')
    request.help = true; return request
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
  } else if (create) {
    assert(createActions.includes(sub), 'Use create --help for the supported subcommands')
    if (sub === 'history') {
      assert(argv.length === 2 || argv.length === 3 && /^a-[a-f0-9]{20}$/.test(argv[2]), 'Invalid create history request')
    } else if (sub === 'search') {
      options(2, {'--limit': 'value', '--json': 'flag'}, 1)
      request.approvalReason = 'Search Europe PMC over the network for the supplied literature query.'
    } else if (['check', 'repair', 'install'].includes(sub)) {
      const allowed = sub === 'check' ? {'--checks': 'file'}
        : sub === 'repair' ? {'--rounds': 'value'} : {'--profile': 'value'}
      const found = options(2, {'--id': 'value', '--json': 'flag', ...allowed}, 0, sub === 'check' ? ['--id'] : [])
      assert(found.has('--id'), 'Provide an Entry ID')
      request.mutation = true
      request.entryEffect = 'admit'
      request.modelGeneration = sub === 'repair'
      request.profileInstall = sub === 'install'
      request.approvalReason = sub === 'repair' ? 'Repair the Candidate with the configured model and re-run its frozen DSH admission checks.'
        : sub === 'check' ? 'Run the independent DSH admission checks for the selected Entries.'
        : 'Install the verified paper Plugin into the named isolated Creator DSH Profile.'
    } else {
      const flags = sub === 'draft' ? {'--paper': 'file', '--module': 'file', '--tests': 'file', '--self-checks': 'file',
        '--role': 'value', '--replaces': 'value', '--pmcid': 'value', '--search-papers': 'flag', '--search-query': 'value',
        '--limit': 'value', '--new-plugin': 'flag'}
        : sub === 'build' ? {'--accept': 'value', '--checks': 'file', '--repair': 'flag', '--repair-rounds': 'value'}
        : sub === 'revise' ? {'--feedback': 'value'} : {}
      const found = options(2, {'--draft': 'value', '--json': 'flag', ...flags}, sub === 'draft' ? 'draft' : 0, ['--paper', '--pmcid'])
      const id = found.get('--draft'), accept = found.get('--accept')
      assert(sub === 'draft' && id === undefined || /^a-[a-f0-9]{20}$/.test(id), 'Invalid draft ID')
      assert(sub !== 'build' || /^[a-f0-9]{64}$/.test(accept), 'Use the current review.digest for --accept')
      assert(sub !== 'revise' || found.has('--feedback'), 'Provide revision feedback')
      if (sub !== 'review') {
        const externalPapers = found.has('--pmcid') || found.has('--search-papers')
        request.mutation = true
        request.draft = true
        request.research = input.research === true
        request.entry = {id, accept, feedback: sub === 'revise', paper: found.has('--paper') || externalPapers, externalPapers,
          searchModel: found.has('--search-papers') && !found.has('--search-query'), suppliedImplementation: found.has('--module'),
          independentChecks: found.has('--checks'), repair: found.has('--repair') || found.has('--repair-rounds')}
      }
    }
  } else if (edit) {
    const action = argv[2]
    assert(['update', 'exclude', 'restore'].includes(action), 'Use metaharness edit update/exclude/restore for existing Entries, or create for new ones')
    options(3, action === 'update' ? {'--name': 'value', '--description': 'value', '--tags': 'value'} : {}, 1)
    request.mutation = action !== 'update' || argv.length > 4
  } else {
    const found = options(2, {'--dry-run': 'flag', '--json': 'flag'}, 1)
    assert(/^(skill|mcp|cli|dsh-plugin):[^\s]+$/.test(argv[2]), 'Install requires a catalog Entry id before options')
    request.install = {entryId: argv[2], dryRun: found.has('--dry-run')}
    request.mutation = !request.install.dryRun
    if (!found.has('--json')) argv.push('--json')
  }
  assert(input.research === undefined || typeof input.research === 'boolean' && create && ['draft', 'revise'].includes(sub), 'research applies to create draft or revise')
  return request
}
