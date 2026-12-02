const $ = id => document.getElementById(id);
let config, activeId, activeResult, selection = 0, polling = false, submitting = false;
const labels = { planner: 'Planning the work', planned: 'Team ready', specialist: 'Specialist working', specialist_completed: 'Finding submitted', independent_reviewer: 'Independent solution', reviewer: 'Checking claims', reviewed: 'Review completed', adaptive_planner: 'Assessing specialist needs', team_expanded: 'Team expanded', repair: 'Revising affected findings', synthesizer: 'Drafting the answer', final_auditor: 'Auditing final statements', final_audited: 'Final audit completed', tool_completed: 'Tool result received', tool_failed: 'Tool unavailable', baseline: 'Single agent working', finished: 'Run finished' };
function error(message) { $('error').textContent = message || ''; $('error').hidden = !message; }
function element(tag, text, className) { const el = document.createElement(tag); if (text != null) el.textContent = text; if (className) el.className = className; return el; }
async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...(config ? { 'X-Session-Token': config.token } : {}), ...options.headers } });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Request failed');
  return value;
}
function sourceRow(source = { id: `source_${Date.now()}`, text: '' }) {
  const row = element('div', null, 'source');
  const head = element('div', null, 'source-head');
  const idLabel = element('label', 'Source ID'); const id = element('input'); id.value = source.id; id.maxLength = 100; id.required = true; id.pattern = '[a-zA-Z0-9_-]+'; id.className = 'source-id'; idLabel.append(id);
  const remove = element('button', 'Remove', 'quiet'); remove.type = 'button'; remove.addEventListener('click', () => row.remove());
  head.append(idLabel, remove);
  const textLabel = element('label', 'Source text'); const text = element('textarea'); text.rows = 4; text.maxLength = 30000; text.value = source.text; text.className = 'source-text'; textLabel.append(text);
  row.append(head, textLabel); $('sources').append(row);
  if (config?.demo) { id.readOnly = true; text.readOnly = true; remove.disabled = true; }
}
function setTab(button) {
  document.querySelectorAll('[role=tab]').forEach(tab => { const selected = tab === button; tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1; $(tab.dataset.panel).hidden = !selected; });
}
document.querySelectorAll('[role=tab]').forEach(tab => {
  tab.addEventListener('click', () => setTab(tab));
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault(); const tabs = [...document.querySelectorAll('[role=tab]')];
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    setTab(tabs[index]); tabs[index].focus();
  });
});
function renderActivity(events = []) {
  $('activity').replaceChildren();
  events.forEach(event => {
    const item = element('li'); item.append(element('time', `${(event.elapsedMs / 1000).toFixed(1)}s`));
    const extraLabels = { model_completed: 'Agent response received', model_failed: 'Agent response failed', model_retry: 'Retrying agent response', communication: 'Delivering peer messages', message_sent: 'Peer message sent', message_delivered: 'Peer message delivered' };
    const resourceLabels = { budget_preserved: 'Preserving the final audit budget', repair_stalled: 'Repair stopped: no progress', repair_rolled_back: 'Retained previously reviewed findings' };
    const text = element('div', labels[event.stage] || extraLabels[event.stage] || resourceLabels[event.stage] || event.stage);
    const details = [event.agent, event.taskId || event.taskIds?.join(', '), event.call != null ? `Call ${event.call}` : '', event.round != null ? `${event.stage === 'communication' ? 'Discussion' : 'Review'} round ${event.stage === 'communication' ? event.round : event.round + 1}` : '', event.from ? `From ${event.from}` : '', event.to ? `To ${event.to}` : '', event.durationMs != null ? `${event.durationMs} ms` : '', event.error || event.reason];
    if (details.some(Boolean)) text.append(element('small', details.filter(Boolean).join(' · ')));
    if (event.stage === 'message_sent') text.append(element('p', event.text));
    item.append(text); $('activity').append(item);
  });
}
function renderEvidence(claims = [], sources = []) {
  $('evidence').replaceChildren();
  if (!claims.length) { $('evidence').textContent = 'No reviewed claims are available for this run.'; return; }
  claims.forEach(claim => {
    const card = element('article', null, 'claim'); const header = element('header');
    const badge = element('span', claim.status, 'badge'); badge.dataset.status = claim.status === 'supported' ? 'completed' : 'limited';
    header.append(element('span', claim.id), badge); card.append(header, element('p', claim.text));
    claim.evidence.forEach(evidence => {
      card.append(element('blockquote', evidence.quote), element('div', `Source: ${evidence.sourceId}`, 'hint'));
      const source = sources.find(s => s.id === evidence.sourceId);
      if (source?.url) {
        try { const url = new URL(source.url); if (['http:', 'https:'].includes(url.protocol)) { const link = element('a', 'Open source'); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; card.append(link); } } catch {}
      }
    });
    if (claim.dependsOn.length) card.append(element('p', `Depends on: ${claim.dependsOn.join(', ')}`, 'hint'));
    if (claim.assumptions.length) card.append(element('p', `Assumptions: ${claim.assumptions.join('; ')}`, 'hint'));
    claim.checks.forEach(check => card.append(element('div', check, 'hint')));
    $('evidence').append(card);
  });
}
function render(result, progress) {
  const status = result.status || progress.status;
  $('status').textContent = status; $('status').dataset.status = status;
  $('cancel').hidden = status !== 'running';
  const events = result.events || progress.events || [];
  const calls = result.usage?.calls ?? (events.some(e => e.call) ? Math.max(...events.map(e => e.call || 0)) : undefined);
  $('calls').textContent = calls ?? '—';
  $('supported').textContent = result.evidence ? result.evidence.filter(c => c.status === 'supported').length : '—';
  const elapsed = result.elapsedMs ?? events.at(-1)?.elapsedMs;
  $('elapsed').textContent = elapsed == null ? '—' : `${(elapsed / 1000).toFixed(1)}s`;
  renderActivity(events);
  $('answer').classList.toggle('empty', !result.answer);
  $('answer').textContent = result.answer || 'The team is working. Follow its progress in Activity.';
  $('limitations').replaceChildren(...(result.limitations || []).map(text => element('li', text)));
  $('coverage').replaceChildren(); $('coverage-section').hidden = !result.coverage?.length;
  for (const criterion of result.coverage || []) $('coverage').append(element('li', `${criterion.status === 'covered' ? 'Covered' : criterion.status === 'incomplete' ? 'Incomplete' : 'Not assessed'}: ${criterion.criterion}`));
  renderEvidence(result.evidence, result.sources);
  $('record').textContent = JSON.stringify(result, null, 2);
  $('copy').disabled = !result.answer; $('export').disabled = !result.answer;
  if (result.storageError || progress.storageError) error(result.storageError || progress.storageError);
}
async function refreshHistory() {
  const { tasks } = await api('/api/tasks'); $('history').replaceChildren();
  if (!tasks.length) $('history').append(element('p', 'No runs yet.', 'muted'));
  tasks.slice().reverse().forEach(task => {
    const button = element('button', task.status === 'running' ? 'Task in progress' : `Run · ${task.taskId.slice(0, 8)}`);
    button.classList.toggle('selected', task.taskId === activeId);
    button.append(element('small', `${task.status} · ${new Date(task.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`));
    button.addEventListener('click', () => selectTask(task.taskId)); $('history').append(button);
  });
}
async function selectTask(id) { activeId = id; activeResult = undefined; selection++; $('action-status').textContent = ''; error(''); await refreshHistory().catch(e => error(e.message)); await poll(); }
async function poll() {
  if (!activeId || polling) return;
  polling = true; const id = activeId, version = selection;
  try {
    const [result, progress] = await Promise.all([api(`/api/tasks/${id}`), api(`/api/tasks/${id}/progress`)]);
    if (id !== activeId || version !== selection) return;
    activeResult = result; render(result, progress);
    if (result.status !== 'running') await refreshHistory();
  } catch (err) { if (version === selection) error(err.message); }
  finally { polling = false; }
}
$('task-form').addEventListener('submit', async event => {
  event.preventDefault(); if (submitting) return; submitting = true; $('submit').disabled = true; error('');
  try {
    const sources = [...document.querySelectorAll('.source')].map(row => ({ id: row.querySelector('.source-id').value.trim(), text: row.querySelector('.source-text').value.trim() })).filter(source => source.text);
    const task = { prompt: $('prompt').value.trim(), sources, mode: $('mode').value, limits: { maxAgents: Number($('max-agents').value), maxCalls: Number($('max-calls').value) } };
    const { taskId } = await api('/api/tasks', { method: 'POST', body: JSON.stringify(task) });
    await selectTask(taskId); setTab($('tab-activity'));
  } catch (err) { error(err.message); }
  finally { submitting = false; $('submit').disabled = !config?.configured; }
});
$('add-source').addEventListener('click', () => { if (document.querySelectorAll('.source').length < 30) sourceRow(); });
$('refresh').addEventListener('click', () => refreshHistory().catch(err => error(err.message)));
$('cancel').addEventListener('click', async () => { const id = activeId; $('cancel').disabled = true; try { await api(`/api/tasks/${id}/cancel`, { method: 'POST' }); await poll(); } catch (err) { error(err.message); } finally { $('cancel').disabled = false; } });
$('new-task').addEventListener('click', () => { if (!config?.demo) { $('prompt').value = ''; $('sources').replaceChildren(); sourceRow({ id: 'brief', text: '' }); } $('prompt').focus(); });
$('mode').addEventListener('change', () => { $('submit').textContent = $('mode').value === 'team' ? 'Run the team' : 'Run baseline'; });
$('copy').addEventListener('click', async () => { try { await navigator.clipboard.writeText(activeResult.answer); $('action-status').textContent = 'Answer copied.'; } catch { error('Clipboard unavailable. Select and copy the answer text instead.'); } });
$('export').addEventListener('click', () => {
  if (!activeResult?.answer) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(activeResult, null, 2)], { type: 'application/json' }));
  const link = element('a'); link.href = url; link.download = `chain-of-command-${activeId}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  $('action-status').textContent = 'Record exported.';
});
try {
  config = await api('/api/config');
  $('connection').textContent = config.demo ? 'Offline demo' : config.configured ? config.modelName : 'Model not configured';
  $('notice').textContent = config.demo ? 'Demo mode · This fixed example uses scripted responses to show review and repair. No model API is called.' : config.configured ? 'Live mode · Tasks use the model configured on your server. Inspect evidence and limitations alongside every answer.' : 'Add your model endpoint and model name to .env, then restart. To explore without an API, run npm run dashboard:demo.';
  $('submit').disabled = !config.configured;
  if (config.demo) { $('prompt').value = config.demoInput.prompt; $('prompt').readOnly = true; $('add-source').disabled = true; config.demoInput.sources.forEach(sourceRow); }
  else sourceRow({ id: 'brief', text: '' });
  await refreshHistory();
  setInterval(() => { if (activeId && (!activeResult || activeResult.status === 'running')) poll(); }, 800);
} catch (err) { error(err.message); $('connection').textContent = 'Disconnected'; $('submit').disabled = true; }
