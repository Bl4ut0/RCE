// Source for embedded n8n Code nodes. No installation configuration.
function retryInfo(row) {
  const text = String(row.last_error || '');
  if (text.startsWith('RCE_RETRY ')) {
    try { return JSON.parse(text.slice(10)); } catch { return { kind: 'manual', message: text }; }
  }
  // Honor pre-upgrade cooldowns without rewriting their ledger rows.
  if (/cooldown|rate.limit|status 429|too many requests/i.test(text)) {
    const seconds = Number(text.match(/(?:approximately|after:?)\s*(\d+)\s*seconds/i)?.[1] || 3600);
    const observed = Date.parse(row.heartbeat_at || row.last_seen_at || row.updatedAt || 0);
    return { kind: 'rate', notBefore: new Date(observed + seconds * 1000 + 60000).toISOString(), message: text };
  }
  return null;
}

function sharedCooldown(rows) {
  return rows.reduce((latest, row) => {
    const retry = retryInfo(row);
    return retry?.kind === 'rate' ? Math.max(latest, Date.parse(retry.notBefore) || 0) : latest;
  }, 0);
}

function attemptToken(stage, attempt) {
  return 'rce2:' + $execution.id + ':' + stage + ':' + attempt;
}

function claim(row, changes) {
  return { ...row, ...changes, _expected_id: row.id, _expected_state: row.state,
    _expected_correlation: row.correlation_id ?? null, _expected_heartbeat: row.heartbeat_at ?? null };
}

function selectCheckpoint() {
  const rows = $input.all().map(i => i.json).filter(r => r.id && r.report_code);
  const now = Date.now(), iso = new Date(now).toISOString();
  const activeRows = rows.filter(r => ['CLA_RUNNING', 'RPB_RUNNING'].includes(r.state));
  if (activeRows.length > 1) return [{ json: { hasWork: false, state: 'NEEDS_ATTENTION', reason: 'Multiple active report rows; no automatic dispatch.' } }];
  const active = activeRows[0];
  const cooldown = sharedCooldown(rows);
  if (cooldown > now) return [{ json: { hasWork: false, state: 'COOLDOWN', retry_at: new Date(cooldown).toISOString(), active_report: active?.report_code } }];
  if (active) {
    const retry = retryInfo(active);
    if (retry?.kind === 'manual') {
      return [{ json: claim(active, { hasWork: true, state: 'FAILED', correlation_id: attemptToken(active.stage, 'failed'), heartbeat_at: iso,
        lease_expires_at: null, last_error: active.last_error }) }];
    }
    // The entire action lease is honored; no two-minute first-stage shortcut.
    const expiry = Date.parse(active.lease_expires_at || '');
    const retryAt = Math.max(expiry || Infinity, Date.parse(retry?.notBefore || '') || 0);
    if (retryAt > now) return [{ json: { hasWork: false, state: 'WAITING', active_report: active.report_code, stage: active.stage, retry_at: active.lease_expires_at } }];
    const modern = String(active.correlation_id || '').startsWith('rce2:');
    const attempt = modern ? Number(active.stage_attempt_count || 1) + 1 : 2;
    const uncertainExport = !active.last_error && ['CLA_EXPORT', 'RPB_EXPORT_ROLES'].includes(active.stage);
    if (uncertainExport || (modern && attempt > 3 && retry?.kind !== 'rate')) {
      const message = uncertainExport ? 'Export callback missing. Verify output before replaying export.' : 'Checkpoint retry limit reached. Inspect the sheet before resuming.';
      return [{ json: claim(active, { hasWork: true, state: 'FAILED', correlation_id: attemptToken(active.stage, 'failed'), heartbeat_at: iso,
        lease_expires_at: null, last_error: 'RCE_RETRY ' + JSON.stringify({ kind: 'manual', message }) }) }];
    }
    return [{ json: claim(active, { hasWork: true, recovery: true, correlation_id: attemptToken(active.stage, attempt),
      execution_id: String($execution.id), stage_attempt_count: attempt, heartbeat_at: iso,
      lease_expires_at: new Date(now + 10 * 60000).toISOString(), last_error: '' }) }];
  }
  const completed = new Set(rows.filter(r => r.state === 'COMPLETE').map(r => r.report_code));
  const row = rows.filter(r => r.state === 'QUEUED' && !completed.has(r.report_code))
    .sort((a, b) => Date.parse(a.queued_at || a.createdAt) - Date.parse(b.queued_at || b.createdAt))[0];
  if (!row) return [{ json: { hasWork: false, state: 'IDLE' } }];
  return [{ json: claim(row, { hasWork: true, state: 'CLA_RUNNING', stage: 'CLA_GEAR_ISSUES', processing_started_at: iso,
    attempt_count: Number(row.attempt_count || 0) + 1, stage_attempt_count: 1,
    correlation_id: attemptToken('CLA_GEAR_ISSUES', 1), execution_id: String($execution.id),
    heartbeat_at: iso, lease_expires_at: new Date(now + 10 * 60000).toISOString(), last_error: '' }) }];
}

function advanceCheckpoint(project) {
  const request = $(project + ' Action Callback').first().json;
  const b = request.body || request;
  if (b.project !== project || b.callbackStage !== project + '_ACTION_COMPLETE' || !b.action || !b.correlationId) throw new Error('Invalid action callback');
  const row = $input.all().map(i => i.json).find(r => r.id && r.report_code === b.reportId);
  if (!row) throw new Error('No ledger row for action callback');
  const expected = { CLA_GEAR_ISSUES: 'runGearIssues', CLA_GEAR_LISTING: 'runGearListing', CLA_CONSUMABLES: 'runConsumables',
    CLA_DRUMS: 'runDrums', CLA_SHADOW_RESISTANCE: 'runSR', CLA_EXPORT: 'runCLA', RPB_ALL_DATA: 'runAllSheet', RPB_EXPORT_ROLES: 'runExport' };
  // Ignored callbacks produce NO writes and NO dispatch. Rotate tokens on every result.
  if (row.state !== project + '_RUNNING' || expected[row.stage] !== b.action || String(row.correlation_id) !== String(b.correlationId)) return [];
  const now = Date.now(), iso = new Date(now).toISOString();
  if (b.status !== 'complete' && b.status !== 'skipped') {
    const message = JSON.stringify(b.errors || b.error || b);
    const rate = b.error?.is429 || b.error?.type === 'RATE_LIMITED' || /cooldown|status 429|too many requests|rate.limit/i.test(message);
    const seconds = Number(message.match(/(?:approximately|after:?)\s*(\d+)\s*seconds/i)?.[1] || 3600);
    const attempt = Number(row.stage_attempt_count || 1);
    const manual = !rate && (b.error?.isAuthFailure || attempt >= 3);
    const delay = rate ? seconds * 1000 + 60000 : Math.min(30, 5 * Math.pow(2, Math.max(0, attempt - 1))) * 60000;
    const notBefore = new Date(now + delay).toISOString();
    const retry = { kind: rate ? 'rate' : manual ? 'manual' : 'transient', notBefore, message };
    return [{ json: claim(row, { state: manual ? 'FAILED' : row.state,
      correlation_id: attemptToken(row.stage, manual ? 'failed' : 'settled'), heartbeat_at: iso,
      lease_expires_at: manual ? null : notBefore, callback_received_at: iso,
      last_error: 'RCE_RETRY ' + JSON.stringify(retry) }) }];
  }
  const next = { runGearIssues: 'CLA_GEAR_LISTING', runGearListing: 'CLA_CONSUMABLES', runConsumables: 'CLA_DRUMS',
    runDrums: 'CLA_SHADOW_RESISTANCE', runSR: 'CLA_EXPORT', runCLA: 'RPB_ALL_DATA', runAllSheet: 'RPB_EXPORT_ROLES', runExport: 'COMPLETE' }[b.action];
  const done = next === 'COMPLETE';
  return [{ json: claim(row, { state: done ? 'COMPLETE' : next.startsWith('RPB_') ? 'RPB_RUNNING' : 'CLA_RUNNING',
    stage: next, stage_attempt_count: 1, correlation_id: attemptToken(next, 1), execution_id: String($execution.id),
    completed_at: done ? iso : row.completed_at, heartbeat_at: iso, callback_received_at: iso,
    lease_expires_at: done ? null : new Date(now + 10 * 60000).toISOString(), last_error: '' }) }];
}

function scanGate() {
  const rows = $input.all().map(i => i.json);
  if (sharedCooldown(rows) > Date.now() || rows.some(r => ['CLA_RUNNING', 'RPB_RUNNING'].includes(r.state))) return [];
  return [{ json: { scan: true } }];
}

const shared = [retryInfo, sharedCooldown, attemptToken, claim].map(fn => fn.toString()).join('\n');
export const selectorCode = shared + '\n' + selectCheckpoint.toString() + '\nreturn selectCheckpoint();';
export const callbackCode = project => shared + '\n' + advanceCheckpoint.toString() + '\nreturn advanceCheckpoint(' + JSON.stringify(project) + ');';
export const scanGateCode = shared + '\n' + scanGate.toString() + '\nreturn scanGate();';
