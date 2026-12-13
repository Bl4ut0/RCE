import assert from 'node:assert/strict';
import vm from 'node:vm';
import path from 'node:path';
import { automationRoot, readJson } from './lib.mjs';
const workflow = readJson(path.join(automationRoot, 'workflows/rce-unified.template.json'));
const nodes = new Map(workflow.nodes.map(n => [n.name, n]));
const minute = 60000, now = Date.parse('2026-01-01T12:00:00Z');
const iso = value => new Date(value).toISOString();
let execution = 100;
function run(name, rows = [], body = {}, at = now) {
  class Clock extends Date { constructor(value) { super(value === undefined ? at : value); } static now() { return at; } }
  return vm.runInNewContext('(function(){' + nodes.get(name).parameters.jsCode + '})()', {
    Date: Clock, $execution: {id: String(execution++)}, $input: { all: () => rows.map(json => ({json})), first: () => ({json: rows[0]}) },
    $: lookup => ({item: {json: rows[0]}, first: () => ({json: body}), all: () => rows.map(json => ({json}))}),
  });
}
const select = (row, at = now) => run('Select New or Expired Checkpoint', [row], {}, at)[0].json;
const base = { id: 1, report_code: 'TESTREPORTCODE01', state: 'RPB_RUNNING', stage: 'RPB_ALL_DATA', stage_attempt_count: 1,
  correlation_id: 'rce2:first:RPB_ALL_DATA:1', attempt_count: 1, heartbeat_at: iso(now), callback_received_at: iso(now),
  lease_expires_at: iso(now + 10 * minute), last_error: '' };
const callback = (row, values = {}) => ({body: { project: row.state.startsWith('CLA') ? 'CLA' : 'RPB', reportId: row.report_code,
  correlationId: row.correlation_id, callbackStage: row.state.startsWith('CLA') ? 'CLA_ACTION_COMPLETE' : 'RPB_ACTION_COMPLETE',
  action: 'runAllSheet', status: 'complete', ...values }});
const advance = (row, values = {}, at = now) => run('Validate and Advance ' + (row.state.startsWith('CLA') ? 'CLA' : 'RPB') + ' Checkpoint', [row], callback(row, values), at);

// Reproduce the incident: a normal 3-6 minute RPB action MUST NOT be replaced at two minutes.
for (const elapsed of [2, 3, 6, 9.99]) assert.equal(select(base, now + elapsed * minute).hasWork, false);
const recovered = select(base, now + 10 * minute);
assert.equal(recovered.stage_attempt_count, 2);
assert.notEqual(recovered.correlation_id, base.correlation_id);
assert.equal(recovered.stage, base.stage);
for (const status of ['complete', 'error']) {
  assert.equal(advance(recovered, {correlationId: base.correlation_id, status}).length, 0, 'An old attempt must neither write nor dispatch.');
}
const success = advance(base)[0].json;
assert.equal(success.stage, 'RPB_EXPORT_ROLES');
assert.notEqual(success.correlation_id, base.correlation_id);
assert.equal(advance(success, {correlationId: base.correlation_id}).length, 0);

for (const message of ['Fetch failed with status 429 [Retry after: 2400 seconds]', 'Warcraft Logs cooldown is active. Retry in approximately 2400 seconds.']) {
  const error = advance(base, {status: 'error', error: {message}})[0].json;
  assert.equal(Date.parse(error.lease_expires_at), now + 41 * minute);
  assert.equal(select(error, now + 40 * minute).state, 'COOLDOWN');
  assert.equal(select(error, now + 41 * minute).hasWork, true);
  assert.equal(advance(error, {correlationId: base.correlation_id, status: 'error'}).length, 0, 'Duplicate failure must not extend cooldown.');
  assert.equal(run('Scanner Cooldown Gate', [error], {}, now + 40 * minute).length, 0);
}
const legacy = {...base, correlation_id: 'old-root-token', stage_attempt_count: 19, lease_expires_at: iso(now),
  last_error: 'RPB runAllSheet failed: cooldown is active. Retry in approximately 600 seconds.'};
assert.equal(select(legacy, now + 5 * minute).state, 'COOLDOWN');
const migrated = select(legacy, now + 12 * minute);
assert.equal(migrated.hasWork, true);
assert.equal(migrated.stage_attempt_count, 2, 'Migration must not repeat report-ID setup.');
assert.equal(advance(migrated, {correlationId: 'old-root-token'}).length, 0);
const failure = advance(base, {status: 'error', error: {message: 'Spreadsheet unavailable'}})[0].json;
assert.equal(select(failure, now + minute).hasWork, false);
assert.equal(select(failure, now + 5 * minute).hasWork, true);
const capped = advance({...base, stage_attempt_count: 3}, {status: 'error', error: {message: 'Spreadsheet unavailable'}})[0].json;
assert.equal(capped.state, 'FAILED');
assert.equal(select(capped, now + 100 * minute).state, 'IDLE');
const nextQueued = {id: 3, report_code: 'QUEUEDREPORT01', state: 'QUEUED', correlation_id: null, heartbeat_at: null, queued_at: iso(now)};
const queuedClaim = run('Select New or Expired Checkpoint', [capped, nextQueued], {}, now + 100 * minute)[0].json;
assert.equal(queuedClaim.hasWork, true, 'Failed reports must not block subsequent queued reports.');
assert.equal(queuedClaim.report_code, 'QUEUEDREPORT01');
assert.equal(run('Scanner Cooldown Gate', [capped]).length, 1, 'Failed reports must not block the scanner.');
const uncertain = select({...base, stage: 'RPB_EXPORT_ROLES'}, now + 11 * minute);
assert.equal(uncertain.state, 'FAILED');
assert.match(uncertain.last_error, /Export callback missing/);
assert.equal(run('Prepare Checkpoint Dispatch', [uncertain])[0].json.dispatch, false);

// Exercise the full fixed task order and one token per dispatched stage.
let row = select({id: 2, report_code: 'TESTREPORTCODE02', state: 'QUEUED', correlation_id: null, heartbeat_at: null, queued_at: iso(now)});
const stages = ['CLA_GEAR_ISSUES','CLA_GEAR_LISTING','CLA_CONSUMABLES','CLA_DRUMS','CLA_SHADOW_RESISTANCE','CLA_EXPORT','RPB_ALL_DATA','RPB_EXPORT_ROLES'];
const actions = ['runGearIssues','runGearListing','runConsumables','runDrums','runSR','runCLA','runAllSheet','runExport'];
const tokens = new Set();
for (let i = 0; i < stages.length; i++) {
  assert.equal(row.stage, stages[i]); tokens.add(row.correlation_id);
  row = advance(row, {action: actions[i]})[0].json;
}
assert.equal(tokens.size, 8);
assert.equal(row.state, 'COMPLETE');
assert.equal(row.lease_expires_at, null);
assert.equal(select(row).state, 'IDLE');

// Simulate optimistic claims using the actual emitted n8n filter expressions.
const save = nodes.get('Save Checkpoint');
assert.equal(save.parameters.matchType, 'allConditions');
assert.equal(save.parameters.columns.mappingMode, 'defineBelow');
function evaluate(value, data) { return value.startsWith('={{') ? vm.runInNewContext(value.slice(3, -2), {$json: data}) : value; }
function matches(current, update) {
  return save.parameters.filters.conditions.every(c => {
    const op = evaluate(c.condition, update), value = evaluate(c.keyValue, update);
    return op === 'isEmpty' ? current[c.keyName] == null || current[c.keyName] === '' : current[c.keyName] === value;
  });
}
assert.equal(matches(base, recovered), true);
assert.equal(matches(recovered, success), false, 'A callback read before recovery cannot overwrite the new owner.');
assert.equal(matches(success, recovered), false, 'A watchdog read before completion cannot overwrite the advanced stage.');
const queueRow = {id: 4, report_code: 'TESTREPORTCODE04', state: 'QUEUED', correlation_id: null, heartbeat_at: null, queued_at: iso(now)};
const firstClaim = select(queueRow), secondClaim = select(queueRow);
assert.equal(matches(queueRow, firstClaim), true);
assert.equal(matches(firstClaim, secondClaim), false, 'Only one concurrent queue claimant may dispatch.');
for (const name of ['Save Checkpoint','Classify Live, Complete, and Eligible Reports','Validate and Advance CLA Checkpoint','Validate and Advance RPB Checkpoint']) assert.equal(nodes.get(name).alwaysOutputData, false);
assert.equal(run('Scanner Cooldown Gate', [base]).length, 0);
const scan429 = run('Classify Live, Complete, and Eligible Reports', [], {statusCode: 429, headers: {'retry-after':'2400'}})[0].json;
assert.equal(scan429.report_code, 'WCL_API_COOLDOWN');
assert.equal(run('Scanner Cooldown Gate', [scan429], {}, now + 40 * minute).length, 0);
assert.equal(run('Scanner Cooldown Gate', [scan429], {}, now + 42 * minute).length, 1);
assert.equal(run('Select New or Expired Checkpoint', [queueRow, {...scan429, id: 5}])[0].json.state, 'COOLDOWN');
assert.equal(run('Classify Live, Complete, and Eligible Reports', [], {body: {data: {reportData: {reports: {data: []}}}}}).length, 0);
console.log('Recovery regression tests passed: deadlines, ownership races, stale callbacks, cooldowns, bounded retries, idle scans, task ordering.');
