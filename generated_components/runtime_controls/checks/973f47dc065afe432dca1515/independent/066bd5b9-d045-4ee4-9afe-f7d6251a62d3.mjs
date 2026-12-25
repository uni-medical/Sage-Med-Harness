export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const assembledEmpty = await ctx.systemPrompt.assemble({});
    const emptyText = (assembledEmpty.sections || []).map(s => s.text || s.content || '').join('\n');
    assert.equal(typeof emptyText, 'string');

    const service = ctx.reflect.get('medContextMemory-memory');
    assert.ok(service, 'medContextMemory-memory service must be provided');
    assert.equal(typeof service.recordRound, 'function');
    assert.equal(typeof service.getView, 'function');

    const sessionId = `cm-${Date.now()}`;
    const emptyView = service.getView(sessionId);
    assert.equal(emptyView.hasMemory, false);
    assert.equal(emptyView.view.hasContent, false);
    assert.equal(emptyView.view.statsText, '');

    const entry = service.recordRound(
      {
        roundNumber: 1,
        stats: { hypotheses: 2, eloRating: 1210 },
        feedback: ['tighten novelty check'],
        openIssues: ['novelty claim unverified'],
      },
      sessionId,
    );
    assert.equal(entry.roundNumber, 1);

    const view = service.getView(sessionId);
    assert.equal(view.hasMemory, true);
    assert.equal(view.view.hasContent, true);
    assert.ok(view.view.statsText.includes('totalRounds=1'));
    assert.ok(view.view.statsText.includes('hypotheses'));
    assert.ok(view.view.feedbackText.includes('tighten novelty check'));
    assert.ok(view.view.openIssuesText.includes('novelty claim unverified'));

    const assembled = await ctx.systemPrompt.assemble({});
    const text = (assembled.sections || []).map(s => s.text || s.content || '').join('\n');
    assert.ok(text.includes('medContextMemory-stats'));
    assert.ok(text.includes('medContextMemory-feedback'));
    assert.ok(text.includes('medContextMemory-open-issues'));

    service.reset(sessionId);
    const resetView = service.getView(sessionId);
    assert.equal(resetView.view.hasContent, false);
    assert.equal(resetView.view.statsText, '');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const service = ctx.reflect.get('medContextMemory-memory');
    assert.ok(service, 'medContextMemory-memory service must be provided');

    const sessionId = `cm-int-${Date.now()}`;
    service.selectSession(sessionId);
    service.recordRound(
      {
        roundNumber: 1,
        stats: { hypotheses: 2 },
        feedback: ['refresh the novelty criteria'],
        openIssues: ['citaton recall unverified'],
      },
      sessionId,
    );

    const result = await runTask({
      prompt: 'Summarize the current tournament state briefly.',
      responses: ['Completed.'],
    });
    assert.ok(result.requests.length >= 1);
    const first = result.requests[0];
    assert.ok(first && first.messages);
    const joined = JSON.stringify(first.messages);
    assert.ok(joined.includes('medContextMemory-stats'));
    assert.ok(joined.includes('medContextMemory-feedback'));
    assert.ok(joined.includes('medContextMemory-open-issues'));
    assert.ok(joined.includes('refresh the novelty criteria'));

    service.reset(sessionId);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
