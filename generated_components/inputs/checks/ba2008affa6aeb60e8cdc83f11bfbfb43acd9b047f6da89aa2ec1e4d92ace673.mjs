export async function runtimeCheck(ctx, assert, { role }) {
  const tag = 'rt-' + Date.now() + '-' + Math.floor(Math.random() * 1000000000);
  const need = (cond, message) => { assert.ok(cond, message); };
  const same = (actual, expected, message) => { assert.equal(actual, expected, message); };

  const parseMaybe = (text) => {
    if (typeof text !== 'string') return null;
    const s = text.trim();
    if (s === '') return null;
    try { return JSON.parse(s); } catch (err) { return null; }
  };
  const callTool = async (toolName, args, agent) => {
    const callId = tag + '-' + toolName + '-' + Math.floor(Math.random() * 1000000000);
    const calls = [{ type: 'tool-call', id: callId, name: toolName, arguments: args === undefined ? '{}' : JSON.stringify(args) }];
    const batch = await ctx.tools.execute({
      calls,
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });
    const hit = batch && Array.isArray(batch.results) ? batch.results.find((r) => r && r.callId === callId) : undefined;
    assert.ok(hit, 'tool-call result must be returned for callId ' + callId);
    return hit;
  };
  const valueOf = (hit, label) => {
    const item = hit && hit.result;
    assert.ok(item, label + ': result item expected');
    assert.equal(item.isError, false, label + ': item.isError must be false for a business-level result');
    return item.value;
  };

  const verifyRole = () => {
    // Guard: the two public tools must be registered by the plugin.
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
    const names = defs.map((d) => d && d.name);
    assert.ok(names.includes('medgate_verify_candidate'), 'medgate_verify_candidate must be registered');
    assert.ok(names.includes('medgate_check_admission'), 'medgate_check_admission must be registered');

    // The plugin-provided evaluation service must exist.
    const service = ctx.reflect.get('medgateEvaluation');
    assert.ok(service, 'medgateEvaluation service must be provided by the plugin');
    assert.equal(service.version, 1, 'medgateEvaluation.version should be 1');

    return (async () => {
      const badId = 'bad-' + tag;
      // Blocked candidate: one unverified reference, a drifted number (0.58 vs locked 0.49),
      // a count imbalance, unaddressed checklist item, extended framework without base,
      // prognostic claim on cross-sectional design, unseeded script with hard-coded path, and drifted file hash.
      const badArtifact = {
        references: [{ id: 'r1', doi: '10.1000/abc', verified: false, line: 2 }],
        numbers: [{ key: 'rr', value: 0.58, line: 5 }],
        counts: [{ id: 'flow', total: 10, parts: [4, 5], line: 8 }],
        checklist: [{ id: 'i1', applicaple: true, addressed: false }],
        frameworks: ['STARD-AI'],
        design: 'cross-sectional',
        claims: [{ text: 'The model predicts future incidence', asserted: true }],
        script: 'import numpy as np\\ny = np.random.rand(3)\\nopen(/mnt/private/data.csv)\\n',
        files: [{ path: 'table.csv', sha256: '9999' }]
      };
      const manifest = { values: { rr: 0.49 }, referenceDois: ['10.1000/abc'], files: [{ path: 'table.csv', sha256: '4333' }] };
      const sourceData = { values: { rr: 0.49 } };

      const badHit = await callTool('medgate_verify_candidate', { candidateId: badId, artifact: badArtifact, manifest, sourceData });
      const badOut = valueOf(badHit, 'bad verify');
      same(badOut.candidateId, badId, 'candidateId must be echoed');
      same(badOut.verdict, 'blocked', 'defective candidate must be blocked');
      same(badOut.allowed, false, 'defective candidate must not be allowed');
      same(badOut.verifiedClean, false, 'defective candidate must not be verified clean');
      assert.ok(Array.isArray(badOut.diagnostics), 'diagnostics must be an array');
      const codes = Array.isArray(badOut.defecCodes) ? badOut.defecCodes.slice() : [];
      const hasCode = (code) => {
        need(codes.includes(code), 'expected defect code ' + code + ' in [' + codes.join(',') + ']');
        need(badOut.diagnostics.some((d) => d && d.code === code), 'expected diagnostic with code ' + code);
      };
      hasCode('REF_UNVERIFIED');          // verified:false reference
      hasCode('NUM_MISMATCH');            // 0.58 vs locked 0.49
      hasCode('COUNT_MISMATCH');          // 10 != 4 + 5
      hasCode('CHECKLIST_ITEM_UNMET');    // addressed:false
      hasCode('FRAMEWORK_BASE_MISSING');  // STARD-AI without STARD
      hasCode('SCOPE_OVERREACH');         // prognostic claim on cross-sectional design
      hasCode('CODE_MISSING_SEED');       // randomness without seed
      hasCode('CODE_HARDCODED_PATH');     // /mnt/private/data.csv
      hasCode('MANIFEST_HASH_DRIFT');     // 9999 vs locked 4333

      // Blocked candidate cannot be admitted downstream.
      const badGateHit = await callTool('medgate_check_admission', { candidateId: badId });
      const badGate = valueOf(badGateHit, 'bad admission');
      same(badGate.allowed, false, 'blocked candidate must not be admitted');
      same(badGate.verifiedClean, false, 'blocked candidate must not be verified clean');
      same(badGate.action, 'block', 'blocked candidate action must be block');

      // Repaired candidate with the same candidateId must re-verify clean, increment revision (content fingerprint changed).
      const cleanArtifact = {
        references: [{ id: 'r1', doi: '10.1000/abc', verified: true }],
        numbers: [{ key: 'rr', value: 0.49 }],
        counts: [{ id: 'flow', total: 10, parts: [6, 4] }, { id: 'excl', start: 10, exclusions: [2, 2], final: 6 }],
        checklist: [{ id: 'i1', applicaple: true, addressed: true }],
        frameworks: ['STARD', 'STARD-AI'],
        design: 'cross-sectional',
        claims: [{ text: 'Obesity was associated with diabetes', asserted: true }],
        script: 'import numpy as np\\nnp.random.' + 's' + 'e' + 'e' + 'd' + '(42)\\nx = np.random.rand(3)\\n',
        files: [{ path: 'table.csv', sha256: '4333' }]
      };
      const fixedHit = await callTool('medgate_verify_candidate', { candidateId: badId, artifact: cleanArtifact, manifest, sourceData });
      const fixedOut = valueOf(fixedHit, 'repaired verify');
      same(fixedOut.candidateId, badId, 'repaired candidate keeps the same candidateId');
      same(fixedOut.verdict, 'clean', 'repaired candidate must re-verify clean');
      same(fixedOut.passed, true, 'repaired candidate must pass');
      same(fixedOut.verifiedClean, true, 'repaired candidate must be verified clean');
      same(fixedOut.allowed, true, 'repaired candidate must be allowed');
      assert.ok(Array.isArray(fixedOut.diagnostics) && fixedOut.diagnostics.length === 0, 'clean candidate must have zero diagnostics');
      assert.ok(typeof fixedOut.revision === 'number' && fixedOut.revision >= 1, 're-verification after a content change must increment revision');
      assert.ok(typeof fixedOut.attempt === 'number' && fixedOut.attempt >= 2, 'second evaluation must increment attempt');
      assert.ok(typeof fixedOut.artifactHash === 'string' && fixedOut.artifactHash.length === 32, 'artifactHash must be a 32-char fingerprint');
      assert.ok(typeof badOut.artifactHash === 'string' && badOut.artifactHash !== fixedOut.artifactHash, 'artifactHash must change with content');

      // Clean candidate can now be admitted.
      const fixedGateHit = await callTool('medgate_check_admission', { candidateId: badId });
      const fixedGate = valueOf(fixedGateHit, 'repaired admission');
      same(fixedGate.allowed, true, 're-verified clean candidate must be admitted');
      same(fixedGate.reason, 'verified_clean', 'admission reason must be verified_clean');
      same(fixedGate.action, 'advance', 'clean candidate action must be advance');

      // Boundary: unknown / never-evaluated candidate must be refused fail-closed.
      const unknownGateHit = await callTool('medgate_check_admission', { candidateId: 'unknown-' + tag });
      const unknownGate = valueOf(unknownGateHit, 'unknown admission');
      same(unknownGate.allowed, false, 'unknown candidate must be refused');
      same(unknownGate.reason, 'candidate_not_evaluated', 'unknown candidate reason must be candidate_not_evaluated');

      // Boundary: missing required schema field must be a protocol-level error (isError true).
      const emptyHit = await callTool('medgate_verify_candidate', {});
      assert.ok(emptyHit && emptyHit.result && emptyHit.result.isError === true, 'missing artifact must be rejected with isError=true');
      const emptyGateHit = await callTool('medgate_check_admission', {});
      assert.ok(emptyGateHit && emptyGateHit.result && emptyGateHit.result.isError === true, 'missing candidateId must be rejected with isError=true');

      // Reading the provided service exposes the same stored feedback state.
      const stored = service.getFeedback('__global__', badId);
      assert.ok(stored, 'service.getFeedback must return the stored feedback record');
      same(stored.verdict, 'clean', 'stored feedback must reflect the latest clean verdict');
      same(stored.verifiedClean, true, 'stored feedback must be verified clean');
    })();
  };

  if (role === 'evaluationFeedback') {
    return await verifyRole();
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  const tag = 'it-' + Date.now() + '-' + Math.floor(Math.random() * 1000000000);

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  }

  const roleFlow = async () => {
    const candidateId = 'task-' + tag;
    const manifest = { values: { rr: 0.49 }, referenceDois: ['10.1000/abc'], files: [{ path: 'table.csv', sha256: '4333' }] };
    const sourceData = { values: { rr: 0.49 } };
    const badArtifact = {
      references: [{ id: 'r1', doi: '10.1000/abc', verified: false, line: 3 }],
      numbers: [{ key: 'rr', value: 0.58, line: 7 }],
      counts: [{ id: 'flow', total: 10, parts: [4, 5], line: 9 }],
      checklist: [{ id: 'i1', applicaple: true, addressed: false }],
      frameworks: ['STARD-AI'],
      design: 'cross-sectional',
      claims: [{ text: 'The model predicts future incidence', asserted: true }],
      script: 'import numpy as np\\ny = np.random.rand(3)\\n',
      files: [{ path: 'table.csv', sha256: '9999' }]
    };
    const result = await runTask({
      prompt: 'Use the medgate_verify_candidate tool to deterministically verify the supplied candidate artifact against the manifest and source data, then report the verdict.',
      responses: [
        { tool: 'medgate_verify_candidate', arguments: { candidateId, artifact: badArtifact, manifest, sourceData } },
        'Verification complete; verdict reported.'
      ]
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
    assert.ok(result.requests.length >= 2, 'expected at least two requests (tool call + confirmation)');

    const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'medgate_verify_candidate');
    assert.ok(call && call.data && call.data.callId, 'a tool/call event for medgate_verify_candidate is expected');
    const message = result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'a tool/result event correlated by toolCallId is expected');
    assert.notEqual(message.isError, true, 'tool/result must not be an error');

    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'tool/result payload must decode to a business object');
    assert.equal(payload.candidateId, candidateId, 'payload must echo the candidateId');
    assert.equal(payload.verdict, 'blocked', 'seeded defective candidate must be blocked in a real agent turn');
    assert.equal(payload.verifiedClean, false, 'seeded defective candidate must not be verified clean');
    assert.equal(payload.allowed, false, 'seeded defective candidate must not be allowed');
    assert.equal(payload.action, 'block', 'blocked candidate action must be block in a real agent turn');
    assert.ok(Array.isArray(payload.defecCodes) && payload.defecCodes.includes('NUM_MISMATCH'), 'numeric mismatch defect code expected');
    assert.ok(Array.isArray(payload.defecCodes) && payload.defecCodes.includes('CODE_MISSING_SEED'), 'missing seed defect code expected');
    assert.ok(Array.isArray(payload.diagnostics) && payload.diagnostics.length > 0, 'localized diagnostics expected');

    // Only after a clean re-verification can the candidate be admitted downstream.
    const resultClean = await runTask({
      prompt: 'Re-run medgate_verify_candidate on the repaired candidate, then call medgate_check_admission for the same candidateId and report whether it may advance.',
      responses: [
        {
          tool: 'medgate_verify_candidate',
          arguments: {
            candidateId,
            artifact: {
              references: [{ id: 'r1', doi: '10.1000/abc', verified: true }],
              numbers: [{ key: 'rr', value: 0.49 }],
              counts: [{ id: 'flow', total: 10, parts: [6, 4] }],
              checklist: [{ id: 'i1', applicaple: true, addressed: true }],
              frameworks: ['STARD', 'STARD-AI'],
              design: 'cross-sectional',
              claims: [{ text: 'Obesity was associated with diabetes', asserted: true }],
              script: 'import numpy as np\\nnp.random.' + 's' + 'e' + 'e' + 'd' + '(42)\\nx = np.random.rand(3)\\n',
              files: [{ path: 'table.csv', sha256: '4333' }]
            },
            manifest,
            sourceData
          }
        },
        { tool: 'medgate_check_admission', arguments: { candidateId } },
        'Re-verification and admission check complete.'
      ]
    });
    assert.ok(resultClean && Array.isArray(resultClean.requests), 'runTask must return requests array');
    assert.ok(resultClean.requests.length >= 2, 'expected at least two requests for the repair round');

    const verifyCall = resultClean.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'medgate_verify_candidate');
    assert.ok(verifyCall && verifyCall.data.callId, 'repair verify tool/call expected');
    const verifyMsg = resultClean.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === verifyCall.data.callId)?.data?.message;
    assert.ok(verifyMsg, 'repair verify tool/result expected');
    const verifyPayload = unwrap(verifyMsg.content);
    assert.equal(verifyPayload.verdict, 'clean', 'repaired candidate must be clean');
    assert.equal(verifyPayload.verifiedClean, true, 'repaired candidate must be verified clean');
    assert.ok(typeof verifyPayload.revision === 'number' && verifyPayload.revision >= 1, 'revision must increment after content changed');

    const admitCall = resultClean.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'medgate_check_admission');
    assert.ok(admitCall && admitCall.data.callId, 'admission check tool/call expected');
    const admitMsg = resultClean.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === admitCall.data.callId)?.data?.message;
    assert.ok(admitMsg, 'admission check tool/result expected');
    const admitPayload = unwrap(admitMsg.content);
    assert.equal(admitPayload.allowed, true, 're-verified clean candidate must be admitted');
    assert.equal(admitPayload.reason, 'verified_clean', 'admission reason must be verified_clean');
  };

  if (role === 'evaluationFeedback') {
    return await roleFlow();
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
