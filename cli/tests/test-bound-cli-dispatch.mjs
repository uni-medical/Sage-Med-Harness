import assert from 'node:assert/strict';
import {test} from 'node:test';
import {externalServiceBindings, externalServiceCall} from '../../integrations/shusheng-qingnang/lib/creator/external-services.js';
import {taskDiagnostics} from '../../integrations/shusheng-qingnang/lib/creator/diagnostics.js';
import {observeToolResult} from '../../integrations/shusheng-qingnang/lib/creator/observations.js';
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js';

const cli = {
  entryId: 'cli:example/pubmed', publicTool: 'cli_pubmed_68c8c01b8783', resolvedSource: 'pinned-source',
  invocation: {command:'/runtime/bin/node', args:['/provider/pubmed.js']}, artifacts:[{path:'/provider/pubmed.js',sha256:'1'.repeat(64)}]
};
const spec = {entries:[{id:cli.entryId}]};

test('only the bound CLI is charged for its service and a changed source has a new identity', () => {
  const bindings = externalServiceBindings(spec, {clis:[cli]});
  const call = externalServiceCall(bindings, {name:cli.publicTool});
  assert.equal(call.service.billing, 'unknown');
  assert.equal(externalServiceCall(bindings, {name:'read'}), null);
  assert.equal(externalServiceCall(bindings, {name:'pwsh'}), null);
  assert.notEqual(call.name, externalServiceCall(externalServiceBindings(spec, {clis:[{...cli,resolvedSource:'new-source'}]}), {name:cli.publicTool}).name);
});

test('the CLI body requires its own live native call reservation and a compatible protocol', async () => {
  const agent = {id:'native',session:{id:'owner'}}, args={name:cli.publicTool, callId:'tool-1',agent};
  const version={experimentId:'exp',bindings:externalServiceBindings(spec, {clis:[cli]})};
  const alias = version.bindings.aliases[cli.publicTool];
  const grant = {ownerSessionId:'owner',experimentId:'exp',calls:{},expiresAt:Date.now()+60000};
  const receiver = {ctx:{agents:{get:()=>agent}},runtime:{},nativeVersion:()=>version,store:{state:{taskAuthorizations:{grants:{grant}}}}};
  const check = () => CreatorService.prototype.beforeCliDispatch.call(receiver,args,cli);
  await assert.rejects(check);
  grant.calls[args.callId]={toolName:alias};
  assert.equal((await check()).allowed,true);
  version.clis=[{entryId:cli.entryId,publicTool:cli.publicTool,operationId:'a'.repeat(64)}];
  receiver.ecosystem={preparedCliProtocol:async row => {assert.equal(row.entryId,cli.entryId);return 'stdio-mcp'}};
  await assert.rejects(check,/starts an MCP service/);
  receiver.ecosystem.preparedCliProtocol=async ()=> 'argv';
  assert.equal((await check()).allowed,true);
  args.callId='unapproved';
  await assert.rejects(check);
  args.callId='tool-1';
  grant.expiresAt=Date.now()-1;
  await assert.rejects(check);
});

test('availability, an unverified completion and a successful CLI exit remain distinct', () => {
  const report = toolCalls => taskDiagnostics(spec, {evidence:{toolSet:[{name:cli.publicTool}]},toolCalls}, {clis:[cli]}).bindings[0];
  const completed = {name:cli.publicTool,status:'completed'};
  assert.equal(report([]).status,'cli-tool-available');
  assert.equal(report([completed]).status,'cli-outcome-unverified');
  assert.equal(report([{...completed,observation:{reportedOutcome:'failure'}}]).status,'cli-call-failed');
  const observed=report([{...completed,observation:{reportedOutcome:'success'}}]);
  assert.equal(observed.status,'cli-call-succeeded');
  assert.equal(observed.businessVerified,false);
});

test('an older empty CLI receipt has no verified output', () => {
  const call = {name:cli.publicTool,status:'completed'};
  const receipt = {ok:true,entryId:cli.entryId,exitCode:0,signal:null,stdout:'',stderr:'Fixture process started'};
  const observation = observeToolResult(call,{content:[{type:'text',text:JSON.stringify(receipt)}]});
  assert.equal(observation.reportedOutcome,'unverified');
  const report = taskDiagnostics(spec,{evidence:{toolSet:[{name:cli.publicTool}]},toolCalls:[{...call,observation}]},{clis:[cli]});
  assert.equal(report.bindings[0].status,'cli-outcome-unverified');
});

test('an MCP tool that reports failure is recorded as a failed invocation', () => {
  const entryId = 'mcp:example/literature', tool = 'literature_lookup';
  const run = {evidence:{toolSet:[{name:tool}]},toolCalls:[{name:tool,status:'completed',observation:{reportedOutcome:'failure'}}]};
  const report = taskDiagnostics({entries:[{id:entryId}]},run,{mcps:[{entryId,publicTools:[tool]}]});
  assert.equal(report.bindings[0].status,'mcp-tool-failure');
  assert.equal(report.bindings[0].observations[0].completed,0);
  assert.equal(report.toolCoverage[0].status,'incomplete-or-failed');
});
