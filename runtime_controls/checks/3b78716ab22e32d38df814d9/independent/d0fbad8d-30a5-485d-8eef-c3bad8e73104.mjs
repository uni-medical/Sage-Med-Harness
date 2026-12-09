/**
 * Independent acceptance check for the BioMedAgent layered-memory Entry
 * (role: contextMemory).
 *
 * Ground rules honoured here:
 * - no import of the plugin source, no copy of the shipped self-tests;
 * - only host contracts are used: cordis `ctx.provide`/`ctx.reflect.get`,
 *   the real `ctx.systemPrompt.assemble`, the real `agent.followup` turn and
 *   the real model requests/events captured by the harness `runTask`;
 * - the check is written against the paper mechanism + the declared public
 *   service surface, not against private fields or internal helper names;
 * - the mechanism must be a uniquely named runtime service and must not
 *   replace the native Agent loop.
 *
 * Declared public contract (must be kept by any repair):
 *   service  : ctx.provide('biomedagentLayeredMemory', service)
 *   section  : a real system-prompt section whose text is '' when no query is
 *              set and renders the retrieved memories once a query is set
 *   methods  : setQuery, addPlanning, addCoding, addTool, retrieve,
 *              retrieveTools, setStrategy, setCutoff, size,
 *              snapshot
 *   records  : {namespace, query, text, steps, round}
 *   placeholders: <FILE_n> / <ID_n>
 *   retrieveTools -> {selected, seeds, dropped}
 */

const SERVICE = 'biomedagentLayeredMemory';
const REQUIRED_METHODS = [
  'setQuery',
  'addPlanning',
  'addCoding',
  'addTool',
  'retrieve',
  'retrieveTools',
  'setStrategy',
  'setCutoff',
  'size',
  'snapshot'
];
const PLACEHOLDER = /<FILE[^>]*>/i;
const ANY_PLACEHOLDER = /<[A-Za-z][A-Za-z0-9_:.-]*>/;
const TOOL_MARKER = 'quartzite-tool-marker';
const CODE_MARKER = 'zebracorn-code-marker';
const PLAN_MARKER = 'zebracorn-planning-marker';

function hostService(ctx) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  try {
    return ctx.reflect.get(SERVICE);
  } catch {
    return undefined;
  }
}

function assembledText(assembly) {
  const sections = assembly && Array.isArray(assembly.sections) ? assembly.sections : [];
  return sections
    .filter((section) => section && typeof section.text === 'string')
    .map((section) => section.text)
    .join('\n');
}

function requestText(request) {
  let text = '';
  const messages = (request && request.messages) || [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      text += `\n${content}`;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') text += `\n${block.text}`;
    }
  }
  return text;
}

function assertService(assert, svc) {
  assert.ok(svc && typeof svc === 'object', `host service "${SERVICE}" must be provided by the plugin`);
  for (const method of REQUIRED_METHODS) {
    assert.equal(typeof svc[method], 'function', `service "${SERVICE}.${method}" must be a function`);
  }
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory', 'entry role must be contextMemory');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt must be available');
  const svc = hostService(ctx);
  assertService(assert, svc);

  // --- declared defaults -------------------------------------------------
  const initial = svc.snapshot();
  assert.ok(initial && typeof initial === 'object', 'snapshot() must return an object');
  assert.equal(initial.topK, 3, 'default Top-K must be 3');
  assert.equal(initial.strategy, 'imf', 'default strategy must be imf');
  assert.equal(typeof initial.cutoff, 'number', 'snapshot().cutoff must be a number');
  assert.ok(initial.cutoff >= 0.4 && initial.cutoff <= 0.8, 'default cutoff must stay within [0.4, 0.8]');
  assert.ok(initial.sizes && typeof initial.sizes === 'object', 'snapshot().sizes must report per-namespace sizes');

  // --- three independent namespaces + placeholder generalization ----------
  svc.addPlanning({
    query: 'align tumor_R1.fastq.gz to hg38',
    workflow: ['align tumor_R1.fastq.gz to hg38 with BWA', 'sort alignment with samtools'],
    round: 1
  });
  svc.addCoding({
    goal: 'call germline variants',
    code: `gatk HaplotypeCaller -R hg38.fa -I sample.bam > out.vcf # ${CODE_MARKER}`,
    round: 1
  });
  svc.addTool({ tool: 'BWA', contribution: `align reads to the reference genome ${TOOL_MARKER}`, round: 1 });
  assert.equal(svc.size('planning'), 1, 'planning namespace must hold exactly one record');
  assert.equal(svc.size('coding'), 1, 'coding namespace must hold exactly one record');
  assert.equal(svc.size('tool'), 1, 'tool namespace must hold exactly one record');

  const planningHits = svc.retrieve('planning', 'align tumor_R1.fastq.gz to hg38');
  assert.equal(planningHits.length, 1, 'the written planning memory must be retrievable by its task');
  const storedPlan = planningHits[0].record;
  assert.equal(storedPlan.query, 'align tumor_R1.fastq.gz to hg38', 'planning memory keeps the task query');
  assert.equal(storedPlan.steps, 2, 'planning memory must count workflow steps');
  assert.ok(!storedPlan.text.includes('tumor_R1.fastq.gz'), 'concrete input files must be generalized before storage');
  assert.ok(PLACEHOLDER.test(storedPlan.text), 'generalized workflow must carry a <FILE_n> placeholder');

  // --- no query -> nothing is injected into the system prompt ------------
  const emptyText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(!emptyText.includes(TOOL_MARKER), 'no memory may be injected before a query is chosen');
  assert.ok(!emptyText.includes(CODE_MARKER), 'no coding memory may be injected before a query is chosen');

  // --- coding memory is keyed by goal, never by code text -----------------
  assert.equal(
    svc.retrieve('coding', 'HaplotypeCaller gatk sample.bam').length,
    0,
    'coding retrieval must match the goal description, not the stored code text'
  );
  const goalHits = svc.retrieve('coding', 'germline variants call');
  assert.equal(goalHits.length, 1, 'coding memory must be retrieved by its goal description');
  assert.equal(goalHits[0].record.query, 'call germline variants', 'coding hit must report the goal');

  // --- query drives the injected system-prompt section -------------------
  svc.setQuery('call germline variants and align tumor_R1.fastq.gz to hg38');
  const injected = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(injected.includes(TOOL_MARKER), 'tool memory must be injected into the system-prompt section');
  assert.ok(injected.includes(CODE_MARKER), 'coding memory code must be injected into the system-prompt section');
  assert.ok(injected.includes('samtools'), 'planning memory steps must be injected into the system-prompt section');
  assert.ok(PLACEHOLDER.test(injected), 'injected planning memory must keep the <FILE_n> placeholder');

  // --- clearing the query clears the injection ---------------------------
  svc.setQuery('');
  const cleared = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(!cleared.includes(TOOL_MARKER), 'clearing the query must remove the injected memory');
  assert.ok(!cleared.includes(CODE_MARKER), 'clearing the query must remove the coding memory');

  // --- Top-K: default 3, descending score, positive scores only ----------
  svc.addTool({ tool: 'Bowtie2', contribution: 'align reads to the reference genome', round: 1 });
  svc.addTool({ tool: 'samtools', contribution: 'sort alignment files by coordinate', round: 1 });
  svc.addTool({ tool: 'GATK', contribution: 'call germline variants from alignments', round: 1 });
  svc.addTool({ tool: 'Seurat', contribution: 'cluster single cells into clusters', round: 1 });
  const rankingQuery = 'align reads and call germline variants';
  const topTwo = svc.retrieve('tool', rankingQuery, 2);
  assert.equal(topTwo.length, 2, 'explicit Top-K must cap the number of hits');
  assert.ok(topTwo[0].score >= topTwo[1].score, 'hits must be sorted by descending score');
  assert.ok(topTwo[0].score > 0 && topTwo[1].score > 0, 'returned hits must have a positive score');
  const topDefault = svc.retrieve('tool', rankingQuery);
  assert.equal(topDefault.length, 3, 'default Top-K must return three hits when three tools match');
  assert.ok(topDefault.every((hit, index) => index === 0 || topDefault[index - 1].score >= hit.score));
  assert.equal(
    svc.retrieve('tool', 'quantum chromodynamics lattice').length,
    0,
    'a query with no semantic overlap must return no hits (scores must stay above zero)'
  );

  // --- IMF: same generalized task keeps the shorter path, newer on ties --
  svc.setStrategy('imf');
  const imfTask = 'assemble contigs then annotate genes';
  const longer = ['assemble contigs with SPAdes', 'filter contigs', 'annotate genes with Prokka', 'annotate genes with Prokka'];
  const shorter = ['assemble contigs with SPAdes', 'filter contigs', 'annotate genes with Prokka'];
  svc.addPlanning({ query: imfTask, workflow: longer, round: 1 });
  svc.addPlanning({ query: imfTask, workflow: shorter, round: 2 });
  assert.equal(svc.size('planning'), 2, 'IMF must collapse writes that describe the same generalized task');
  const imfHits = svc.retrieve('planning', imfTask);
  assert.equal(imfHits.length, 1, 'IMF must keep a single path for the same task');
  assert.equal(imfHits[0].record.steps, 3, 'IMF must retain the path with fewer steps');
  svc.addPlanning({ query: imfTask, workflow: shorter, round: 3 });
  assert.equal(svc.size('planning'), 2, 'a same-length rewrite must not add a record');
  assert.equal(svc.retrieve('planning', imfTask)[0].record.round, 3, 'with equal step counts the newer round must win');

  // --- CMA: all writes retained ------------------------------------------
  svc.setStrategy('cma');
  svc.addPlanning({ query: imfTask, workflow: shorter, round: 4 });
  assert.equal(svc.size('planning'), 3, 'CMA must retain every write');
  const cmaHits = svc.retrieve('planning', imfTask).filter((hit) => hit.record.query === imfTask);
  assert.equal(cmaHits.length, 2, 'CMA must keep both paths for the same task');

  // --- cutoff configuration and validation -------------------------------
  svc.setCutoff(0.45);
  assert.equal(svc.snapshot().cutoff, 0.45, 'setCutoff must update the reported cutoff');
  svc.setCutoff(0.6);
  assert.throws(() => svc.setCutoff(0.3), RangeError, 'a cutoff below 0.4 must be rejected');
  assert.throws(() => svc.setCutoff(0.9), RangeError, 'a cutoff above 0.8 must be rejected');

  // --- two-round tool retrieval: seed dependencies survive the cutoff -----
  const tools = [
    { name: 'BWA', description: 'align reads to the reference genome', dependencies: ['samtools'] },
    { name: 'samtools', description: 'sort alignment files by coordinate' },
    { name: 'Seurat', description: 'cluster single cells into clusters' }
  ];
  const toolRound = svc.retrieveTools('align reads to the reference genome', tools);
  assert.ok(Array.isArray(toolRound.selected), 'retrieveTools must report the selected tools');
  assert.ok(Array.isArray(toolRound.seeds), 'retrieveTools must report the dependency seeds');
  assert.ok(toolRound.seeds.includes('samtools'), 'the seed dependency of a high-score tool must be reported');
  assert.ok(toolRound.selected.includes('BWA'), 'the high-score tool must be selected');
  assert.ok(
    toolRound.selected.includes('samtools'),
    'a seed dependency with no lexical overlap must be recalled in the second round'
  );
  assert.ok(toolRound.dropped.includes('Seurat'), 'an irrelevant tool must be dropped');
  assert.ok(!toolRound.selected.includes('Seurat'), 'an irrelevant tool must not be selected');

  // --- invalid namespace / snapshot consistency --------------------------
  assert.throws(() => svc.retrieve('bogus', 'x'), TypeError, 'unknown namespaces must be rejected');
  assert.throws(() => svc.size('bogus'), TypeError, 'unknown namespaces must be rejected by size()');
  const finalSnap = svc.snapshot();
  assert.equal(finalSnap.sizes.planning, svc.size('planning'), 'snapshot sizes must match planning size');
  assert.equal(finalSnap.sizes.coding, svc.size('coding'), 'snapshot sizes must match coding size');
  assert.equal(finalSnap.sizes.tool, svc.size('tool'), 'snapshot sizes must match tool size');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'entry role must be contextMemory');
  assert.equal(typeof runTask, 'function', 'the real-host runTask driver must be provided');
  const svc = hostService(ctx);
  assertService(assert, svc);

  const isFile = 'tumor_R1.fastq.gz';
  const prompt = `Align ${isFile} to hg38 with BWA, sort it, and call germline variants with GATK.`;

  const result = await runTask({
    prompt,
    responses: ['Aligned with BWA, sorted the BAM, and called germline variants with GATK.'],
    before(agent) {
      assert.ok(agent && typeof agent.followup === 'function', 'the harness must hand over a real agent handle');
      // Memories are written before the turn starts, so the first model request
      // is the honest test of whether the mechanism reaches the model at all.
      svc.addTool({ tool: 'BWA', contribution: `align reads to the reference genome ${TOOL_MARKER}`, round: 1 });
      svc.addPlanning({
        query: `align ${isFile} to hg38 with BWA and call germline variants with GATK`,
        workflow: [
          `align ${isFile} to hg38 with BWA ${PLAN_MARKER}`,
          'sort alignment with samtools',
          'call germline variants with GATK'
        ],
        round: 1
      });
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'a real turn must issue at least one model request');
      assert.ok(Array.isArray(events) && events.length > 0, 'a real turn must emit session events');
      assert.ok(events.some((event) => event && event.type === 'user/message'), 'the real user message must be committed');

      const first = requestText(requests[0]);
      assert.ok(first.length > 0, 'the first model request must carry messages');
      assert.ok(first.includes(TOOL_MARKER), 'tool memory must be visible to the model in the first request');
      assert.ok(first.includes(PLAN_MARKER), 'planning memory must be visible to the model in the first request');
      assert.ok(PLACEHOLDER.test(first), 'the planning memory reaching the model must use a <FILE_n> placeholder');
    }
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must report real requests');
  assert.ok(result.requests.some((request) => requestText(request).includes(TOOL_MARKER)), 'the memory must survive the whole turn');
}