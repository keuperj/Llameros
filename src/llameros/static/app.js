/**
 * @file Llameros dashboard controller: session lifecycle, API calls, model/key views, and telemetry.
 * Uses the helper scripts loaded by index.html; server-side checks remain authoritative.
 */
'use strict';
/** @param {string} id - Dashboard element ID. @returns {?HTMLElement} Matching page element. */
const $ = id => document.getElementById(id);
let csrf = '', timer = null, lastResult = '', selectedFit = null, fitVersion = 0, refreshing = false;
let storageInitialized = false;
let catalogueVersion = 0, familyVersion = 0, catalogueEntries = [];
let loadedCatalogueQuery = '';
let busy = false, jobTimer = null, pollingJob = false;
let runtimeState = null, infoVersion = 0;
let accessConfig = null, accessContext = 4096;
let sessionEpoch = 0;
let dockerRestartSubmitting = false;
/** Invalidate all outstanding account/board requests and erase private presentation. */
function clearSessionView() {
  if (typeof SchedulerConfig !== 'undefined') SchedulerConfig.reset();
  if (typeof OllamaConfig !== 'undefined') OllamaConfig.reset();
  if (typeof OllamaRelease !== 'undefined') OllamaRelease.reset();
  if (typeof BenchmarkSharing !== 'undefined') BenchmarkSharing.reset();
  if (typeof UserActivity !== 'undefined') UserActivity.reset();
  if (typeof ActivityLog !== 'undefined') ActivityLog.reset();
  if (typeof TokenLimits !== 'undefined') TokenLimits.reset();
  sessionEpoch++;
  lastResult = ''; selectedFit = null; catalogueEntries = []; loadedCatalogueQuery = '';
  runtimeState = null; accessConfig = null; storageInitialized = false;
  busy = false; refreshing = false; pollingJob = false;
  dockerRestartSubmitting = false;
  $('docker-restart').disabled = false;
  $('docker-restart-feedback').textContent = '';
  catalogueVersion++; familyVersion++; fitVersion++; infoVersion++;
  localActionEvents.length = 0; serverEvents = []; modelBoxes.clear();
  actionFeedback.reset(); clearKeySecret();
  $('certificate-download').hidden = true;
  for (const id of ['output', 'events', 'job', 'hardware', 'installed', 'runtime-models', 'fit', 'catalog-progress', 'model-info-content', 'model-info-title', 'storage-current', 'storage-feedback', 'api-keys', 'users', 'notice']) $(id).replaceChildren();
  for (const node of document.querySelectorAll('#dashboard input, #dashboard textarea')) {
    if (node.type === 'checkbox') node.checked = node.defaultChecked;
    else node.value = node.defaultValue;
  }
  for (const id of ['families', 'tags', 'generate-model', 'api-key-models']) $(id).replaceChildren();
  draw([]);
}
/**
 * Encode a resident instance identity so identical names on different devices remain distinct.
 * @param {Object} model - Runtime model metadata with an optional target.
 * @returns {string} Stable selector/card identity.
 */
const modelKey = model => model.target ? JSON.stringify([model.name || model.model, model.target]) : (model.name || model.model);
/**
 * Decode a selector value into a model and optional hardware target.
 *
 * @param {string} value - Plain model name or JSON-encoded model/target pair.
 * @returns {{model: string, target?: string}} Selection sent to the API.
 */
function selectedModel(value) { if (value.startsWith('[')) { const [model, target] = JSON.parse(value); return {model, target}; } return {model: value}; }
/**
 * Return resident model instances only when the latest runtime state is healthy.
 *
 * @returns {Array<Object>} Loaded instances, including hardware target metadata.
 */
function loadedChoices() { return runtimeState && runtimeState.running && !runtimeState.error ? (runtimeState.loaded || []) : []; }
const modelBoxes = new Map();
const localActionEvents = [];
const actionFeedback = ActionFeedback.create({document, notice, log: logActionError});
/**
 * Merge local and persisted events, retaining scroll position and a 240-event limit.
 *
 * @param {Array<Object>} [events=[]] - Content-free server activity records.
 */
function renderEvents(events = []) {
  if (typeof ActivityLog !== 'undefined') {
    ActivityLog.events([...localActionEvents.filter(event => !event.persisted), ...events].sort((a, b) => b.timestamp - a.timestamp).slice(0, 1000));
    return;
  }
  const panel = $('events'), top = panel.scrollTop, left = panel.scrollLeft;
  const merged = [...localActionEvents, ...events].sort((a, b) => b.timestamp - a.timestamp).slice(0, 240);
  panel.replaceChildren();
  for (const event of merged) panel.append(element('div', `${new Date(event.timestamp * 1000).toLocaleString()} · ${event.kind} · ${event.model} ${event.detail}`, 'event'));
  panel.scrollTop = top; panel.scrollLeft = left;
}
let serverEvents = [];
/**
 * Show an action failure locally and optionally persist bounded metadata; never retry logging failures.
 *
 * @param {{action: string, message: string}} failure - Safe control identity and error text.
 * @param {boolean} persist - False when the lifecycle worker already recorded the failure.
 */
function logActionError({action, message}, persist) {
  const event = {timestamp: Date.now() / 1000, kind: 'dashboard-action:failed', model: action, detail: message};
  localActionEvents.unshift(event); localActionEvents.splice(240); renderEvents(serverEvents);
  if (persist && csrf) {
    // Do not recursively report logging failures; retain the local event if offline.
    api('/api/action-errors', {action: action.slice(0, 300), message: message.slice(0, 2000)})
      .then(() => { event.persisted = true; }).catch(() => {});
  } else if (!persist) event.persisted = true;
}
/**
 * Submit lifecycle work and associate its returned job ID with the triggering control.
 *
 * @param {HTMLElement} control - Control receiving eventual job errors.
 * @param {string} path - Dashboard API endpoint.
 * @param {Object} body - Operation payload, not retained by action feedback.
 * @returns {Promise<Object>} Initial job snapshot.
 */
async function submitAction(control, path, body) {
  const result = await api(path, body);
  actionFeedback.track(control, result);
  return result;
}
/**
 * Reconcile running-model cards by model/target identity without rebuilding unchanged controls.
 * @param {boolean} [allowManagement=true] Include admin stop controls; switching boards clears cards.
 */
function renderAccess(allowManagement = true) {
  const active = loadedChoices();
  const identities = new Set(active.map(modelKey));
  for (const [identity, box] of modelBoxes) {
    if (!identities.has(identity)) { box.remove(); modelBoxes.delete(identity); }
  }
  for (const model of active) {
    const identity = modelKey(model), name = model.name || model.model;
    let box = modelBoxes.get(identity);
    if (!box) {
      box = element('details', '', 'card running-model');
      box.open = true;
      box.append(element('summary', name));
      box.dataset.identity = identity;
      const head = element('div', '', 'section-head');
      head.append(element('h3', name));
      if (allowManagement) {
        const actions = element('div', '', 'running-model-actions');
        const stop = element('button', '■ Stop model'); stop.type = 'button'; stop.dataset.stop = 'true';
        stop.setAttribute('aria-label', `Stop ${name} on ${model.hardware || model.target || 'CPU'}`);
        actionFeedback.bind(stop, JSON.stringify(['running-stop', name, model.target || 'cpu']));
        stop.addEventListener('click', safe(async (event, control) => { await submitAction(control, '/api/models/unload', {model: name, target: model.target || ''}); await refresh(); }));
        actions.append(stop);
        const benchmark = element('button', 'Benchmark'); benchmark.type = 'button'; benchmark.dataset.benchmark = 'true';
        benchmark.setAttribute('aria-label', `Benchmark ${name} on ${model.hardware || model.target || 'CPU'}`);
        actionFeedback.bind(benchmark, JSON.stringify(['benchmark', name, model.target || 'cpu']));
        benchmark.addEventListener('click', safe(async (event, control) => {
          const replicas = model.placement === 'replicated'
            ? ' The six speed tests measure one worker. The stress test first checks every replica concurrently, then balances sustained requests across the pool.' : '';
          if (!window.confirm(`Benchmark this model?${replicas} After six speed tests, the stress test stops on the first failure while scaling up, or the first success while scaling down. You can also select Stop benchmark. The inference API is unavailable for all users during the run.`)) return;
          await submitAction(control, '/api/benchmark', {model: name, target: model.target || ''}); await refresh();
        }));
        actions.append(benchmark); head.append(actions);
      }
      box.append(head);
      box.append(element('p', `Status: loaded · ${model.hardware || model.target || 'CPU'} · ${model.target || 'cpu'}`, 'model-status'));
      const details = element('details', '', 'access-menu');
      details.append(element('summary', 'Access model · API URL & Python examples'));
      details.append(element('p', 'Use a bearer key from Key Management. Set LLAMEROS_API_KEY and LLAMEROS_CA_CERT; never disable TLS verification.'));
      const fields = {};
      const feedback = element('p', ''); feedback.setAttribute('role', 'status');
      for (const [field, title] of [['url', 'Ollama API base URL'], ['openai', 'OpenAI-compatible base URL'], ['install', 'Install command'], ['code', 'Python example']]) {
        const label = element('label', title), input = element(field === 'code' ? 'textarea' : 'input', '');
        input.readOnly = true;
        if (field === 'code') { input.rows = 16; input.className = 'access-code'; input.spellcheck = false; }
        label.append(input); details.append(label); fields[field] = input;
        const copy = element('button', 'Copy ' + title); copy.type = 'button';
        actionFeedback.bind(copy, JSON.stringify(['copy', identity, field]));
        copy.addEventListener('click', async () => {
          actionFeedback.clear(copy);
          try { await navigator.clipboard.writeText(input.value); feedback.textContent = 'Copied to clipboard.'; }
          catch { input.focus(); input.select(); feedback.textContent = 'Text selected; press Ctrl+C or Command+C.'; actionFeedback.fail(copy, 'Clipboard unavailable. Text selected; press Ctrl+C or Command+C.'); }
        }); details.append(copy);
      }
      const label = element('label', 'Python client / framework'), framework = element('select', '');
      for (const [value, title] of Object.entries(ModelAccess.frameworks)) { const option = element('option', title); option.value = value; framework.append(option); }
      label.append(framework); details.insertBefore(label, details.children[2]);
      const update = () => {
        const url = accessConfig.secure_url;
        const example = ModelAccess.example(framework.value, name, url, accessContext, model.target || 'cpu');
        for (const [field, value] of Object.entries({url, openai: url + '/v1', install: example.install, code: example.code})) {
          if (fields[field].value !== value) fields[field].value = value;
        }
      };
      framework.addEventListener('change', update); box.updateAccess = update;
      details.append(feedback); box.append(details);
      modelBoxes.set(identity, box); $('runtime-models').append(box);
    }
    box.updateAccess();
  }
}
/**
 * Refresh the key-permission selector while retaining an existing explicit model selection.
 *
 * @param {Array<Object>} models - Loaded model metadata.
 */
function renderKeyModels(models) {
  const select = $('api-key-models'), previous = select.value || '*';
  const names = [...new Set(models.map(model => model.name || model.model))].sort();
  if (previous !== '*' && !names.includes(previous)) names.push(previous);
  const values = ['*', ...names];
  if (JSON.stringify([...select.options].map(option => option.value)) === JSON.stringify(values)) return;
  select.replaceChildren();
  for (const value of values) {
    const option = element('option', value === '*' ? 'All models' : value); option.value = value;
    select.append(option);
  }
  select.value = values.includes(previous) ? previous : (values[0] || '');
}
/**
 * Derive display status with deletion and revocation taking precedence over expiry.
 *
 * @param {Object} key - Safe key metadata; expiry is Unix seconds.
 * @returns {string} Human-readable lifecycle state.
 */
function keyState(key) {
  return key.deleted ? 'deleted' : key.revoked ? 'revoked' : key.expires && key.expires * 1000 <= Date.now() ? 'expired' : 'active';
}
/**
 * Discard the one-time plaintext key from the form and disable copying; never persist it.
 */
function clearKeySecret() {
  $('api-key-secret').value = ''; $('api-key-copy').disabled = true;
  $('api-key-result').hidden = true; $('api-key-feedback').textContent = '';
}
/**
 * Copy the masked one-time key, falling back to masked keyboard selection on clipboard denial.
 *
 * @returns {Promise<void>} Resolves after copy or visible fallback feedback.
 */
async function copyKeySecret() {
  actionFeedback.clear($('api-key-copy'));
  const field = $('api-key-secret');
  if (!field.value) return;
  try {
    await navigator.clipboard.writeText(field.value);
    $('api-key-feedback').textContent = 'Key copied. Store it securely; it cannot be retrieved later.';
  } catch {
    // Keep the secret masked even when Clipboard API access is denied.
    field.focus(); field.select();
    $('api-key-feedback').textContent = 'Clipboard unavailable. The masked key is selected; press Ctrl+C or Command+C.';
    actionFeedback.fail($('api-key-copy'), $('api-key-feedback').textContent);
  }
}
let modelUsageTable = null, keyUsageTable = null;
/**
 * Update the reusable key-usage table from server-scoped aggregates.
 *
 * @param {Array<Object>} keys - Safe metadata and usage, including deleted-key tombstones.
 */
function renderKeyUsage(keys) {
  if (!keyUsageTable) keyUsageTable = UsageTable.create($('key-usage'), UsageTable.keyColumns);
  keyUsageTable.update(keys.map(key => ({...key, status: keyState(key), limits_text: typeof TokenLimits === 'undefined' ? '' : TokenLimits.summary(key.limits), user_limits_text: typeof TokenLimits === 'undefined' ? '' : TokenLimits.summary(key.user_limits)})));
}
/**
 * Update overall model totals, shared by both boards rather than filtered by key owner.
 *
 * @param {Array<Object>} models - Per-model generation aggregates.
 */
function renderModelUsage(models) {
  if (!modelUsageTable) modelUsageTable = UsageTable.create($('usage'), UsageTable.modelColumns);
  modelUsageTable.update(models.map(model => ({...model, limits_text: typeof TokenLimits === 'undefined' ? '' : TokenLimits.summary(model.limits)})));
}
/**
 * Recompute lifecycle/playground button availability from known runtime state and active work.
 */
function updateControls() {
  const state = JobProgress.controls(runtimeState, busy);
  $('container-start').disabled = !state.start;
  $('container-stop').disabled = !state.stop;
  $('generate-model').disabled = busy || !state.active.length;
  $('generate-form').querySelector('button').disabled = busy || !loadedChoices().some(model => modelKey(model) === $('generate-model').value);
  $('storage-save').disabled = busy || !runtimeState || runtimeState.running || !!runtimeState.error;
  document.querySelectorAll('#installed button[data-action]').forEach(button => {
    const controls = JobProgress.modelControls(runtimeState, busy, button.dataset.model);
    if (button.dataset.action === 'delete') {
      button.disabled = !JobProgress.canDelete(runtimeState, busy, button.dataset.model);
      button.title = button.disabled ? 'Stop this model on all hardware targets before deleting. Runtime status must be available.' : 'Delete model from storage';
      return;
    }
    button.disabled = !controls[button.dataset.action];
    button.title = button.dataset.action === 'load' && !controls.load
      ? (state.active.includes(button.dataset.model) ? 'This model is already running. Stop it before starting it again.' : 'Select a free hardware slot, or stop a running model first.') : '';
  });
  document.querySelectorAll('#runtime-models button[data-stop]').forEach(button => { button.disabled = busy; });
  document.querySelectorAll('#runtime-models button[data-benchmark]').forEach(button => { button.disabled = busy; });
}
/**
 * Create a labeled progress indicator, supporting indeterminate values.
 *
 * @param {string} label - Accessible progress description.
 * @param {?number} value - Percentage, or null when unknown.
 */
function progressBar(label, value) {
  const wrapper = element('div', '', 'progress-row');
  wrapper.append(element('div', label));
  const bar = document.createElement('progress'); bar.max = 100; bar.setAttribute('aria-label', label);
  if (value !== null) bar.value = value;
  wrapper.append(bar); return wrapper;
}
/**
 * Paint lifecycle phase/layer progress and update the global busy state and action feedback.
 *
 * @param {Object} job - Current server job snapshot.
 */
function renderJob(job) {
  actionFeedback.job(job);
  busy = job.state === 'running';
  $('docker-restart').disabled = busy || dockerRestartSubmitting;
  if (job.action === 'docker-restart') {
    $('docker-restart-feedback').textContent = busy ? 'Restarting Docker…' :
      job.state === 'completed' ? 'Docker daemon restarted.' : job.error || 'Docker restart failed.';
  }
  $('job').replaceChildren();
  if (job.state !== 'idle') {
    const p = job.progress || {}, value = job.state === 'completed' ? 100 : JobProgress.percent(p);
    const elapsed = Math.max(0, Math.round((job.finished || Date.now() / 1000) - job.started));
    $('job').append(element('strong', `${job.action} · ${job.state}${job.model ? ' · ' + job.model : ''} · ${elapsed}s`));
    if (job.state === 'failed') $('job').append(element('p', job.error || 'Operation failed'));
    else $('job').append(progressBar(`${p.status || 'Working…'}${value !== null ? ' · ' + value.toFixed(0) + '%' : ' · progress percentage unavailable'}`, value));
    if (busy) for (const layer of p.layers || []) {
      const percent = JobProgress.percent(layer), id = layer.id || layer.digest || '';
      $('job').append(progressBar(`${id.slice(0, 20)} · ${layer.status || 'Downloading'}${percent === null ? '' : ' · ' + percent.toFixed(0) + '% · ' + bytes(layer.completed) + ' / ' + bytes(layer.total)}`, percent));
    }
  }
  if (job.action === 'benchmark' && job.result) {
    const result = job.result;
    $('job').append(element('p', `Benchmark ${result.status}: ${result.tokens_per_second == null ? 'No throughput available' : result.tokens_per_second.toFixed(1) + ' tokens/s'}. ${result.error || 'Saved in Benchmarks → Model performance rankings.'}`));
  }
  if (job.action === 'benchmark' && busy) {
    const stop = element('button', '■ Stop benchmark'); stop.type = 'button';
    stop.addEventListener('click', safe(async () => { await api('/api/benchmark/stop', {}); stop.disabled = true; stop.textContent = 'Stopping benchmark…'; }));
    $('job').append(stop);
  }
  updateControls();
  $('pull').disabled = busy || !selectedFit || !selectedFit.fits;
  if (busy) document.querySelectorAll('#installed button, #generate-form button, #storage-save').forEach(button => { button.disabled = true; });
}
/**
 * Poll lifecycle progress without overlapping requests and refresh the dashboard on completion.
 *
 * @returns {Promise<void>} Resolves after this poll, including guarded error handling.
 */
async function pollJob() {
  if (!csrf || pollingJob) return;
  pollingJob = true;
  const epoch = sessionEpoch;
  try { const job = await api('/api/job'); if (csrf) { const finished = busy && job.state !== 'running'; renderJob(job); if (finished) await refresh(); } } catch (error) { if (!error.staleSession) notice(error.message); }
  finally { if (epoch === sessionEpoch) pollingJob = false; }
}
/** @returns {boolean} Whether catalogue estimates are restricted to CPU RAM fit. */
const cpuOnly = () => $('cpu-only').checked;
/** @param {?number} n - Byte count. @returns {string} GiB label or an explicit unknown marker. */
const bytes = n => n == null ? 'unknown' : `${(n / 1073741824).toFixed(1)} GiB`;
/**
 * Replace the dashboard-wide status message using text content.
 *
 * @param {string} [message=""] - Message or empty string to clear.
 */
function notice(message = '') { if (message) $('notice').textContent = message; else $('notice').textContent = ''; }
/**
 * Call a session API, attach CSRF on writes, and clear local state on session expiry.
 * Personal-board key calls add board=user so admins also receive owner-scoped results.
 *
 * @param {string} path - Same-origin API path.
 * @param {Object} [body] - JSON payload; absence defaults to GET.
 * @param {string} [method] - Explicit HTTP method override.
 * @returns {Promise<Object>} Decoded JSON; rejects with a displayable API error.
 */
async function api(path, body, method) {
  const epoch = sessionEpoch;
  try {
  if (typeof userBoard !== 'undefined' && userBoard && path.startsWith('/api/keys')) path += (path.includes('?') ? '&' : '?') + 'board=user';
  const response = await fetch(path, {method: method || (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? {} : {'Content-Type': 'application/json', 'X-CSRF-Token': csrf},
    body: body === undefined ? undefined : JSON.stringify(body)});
  const data = await response.json();
  if (epoch !== sessionEpoch) throw new Error('Stale session');
  if (!response.ok) {
    if (response.status === 401 && path !== '/api/login') {
      const wasSignedIn = Boolean(csrf);
      signedOut();
      if (wasSignedIn) $('session-banner').hidden = false;
    }
    throw new Error(typeof data.detail === 'string' ? data.detail : Array.isArray(data.detail) ? data.detail.map(item => item.msg || 'Invalid value').join('; ') : 'Request failed');
  }
  return data;
  } catch (error) {
    if (epoch !== sessionEpoch) { error.staleSession = true; error.message = ''; }
    throw error;
  }
}
/**
 * Capture the actual triggering button before asynchronous event dispatch clears currentTarget.
 *
 * @param {Event} event - Browser event, optionally a form submission.
 * @returns {?HTMLElement} Button/control to associate with action feedback.
 */
function actionControl(event) {
  if (!event || !event.currentTarget) return null;
  const node = event.currentTarget;
  return node.tagName === 'FORM' ? (event.submitter || node.querySelector('button[type=submit], button:not([type])')) : node;
}
/**
 * Wrap an async handler with preventDefault and control-local error feedback.
 *
 * @param {Function} fn - Handler receiving the event and captured control.
 * @returns {Function} Async event handler that displays failures instead of leaking rejections.
 */
function safe(fn) { return async event => {
  const epoch = sessionEpoch;
  if (event) event.preventDefault();
  // Capture before await: browsers clear currentTarget after event dispatch.
  const control = actionControl(event);
  actionFeedback.clear(control);
  try { await fn(event, control); }
  catch (error) { if (epoch === sessionEpoch && !error.staleSession) actionFeedback.fail(control, error.message || 'Operation failed'); }
}; }
/**
 * Build an element using textContent, never interpreting server strings as HTML.
 *
 * @param {string} tag - Element tag name.
 * @param {string} text - Plain text content.
 * @param {string} [className] - Optional CSS classes.
 * @returns {HTMLElement} Detached DOM element.
 */
function element(tag, text, className) { const node = document.createElement(tag); node.textContent = text; if (className) node.className = className; return node; }
/**
 * Replace a select with literal values and an optional empty placeholder.
 *
 * @param {HTMLSelectElement} select - Destination control.
 * @param {string[]} values - Labels and values.
 * @param {string} [placeholder] - Empty-choice label.
 */
function options(select, values, placeholder) {
  select.replaceChildren(); if (placeholder) select.add(new Option(placeholder, ''));
  values.forEach(value => select.add(new Option(value, value)));
}

function selectedLoadTargets() {
  return [...$('load-target-options').querySelectorAll('input:checked')].map(input => input.value);
}

function renderLoadTargets(runtime) {
  const picker = $('load-target-options');
  const previous = selectedLoadTargets();
  const free = (runtime.slots || []).filter(slot => slot.available)
    .sort((a, b) => Number(a.vendor === 'cpu') - Number(b.vendor === 'cpu'));
  const multi = new Set(runtime.multi_available || []);
  const valid = previous.filter(id => free.some(slot => slot.id === id));
  const selected = new Set(valid.length > 1 ? valid.filter(id => multi.has(id)) : valid);
  if (!selected.size && free.length) selected.add(free[0].id);
  function updateLabel() {
    const labels = free.filter(slot => selected.has(slot.id)).map(slot => slot.label);
    $('load-target-label').textContent = labels.length > 1 ? `${labels.length} GPUs selected` : labels[0] || 'No free hardware';
  }
  const focus = picker.contains(document.activeElement) ? document.activeElement.value : '';
  picker.replaceChildren();
  for (const slot of free) {
    const input = element('input', '');
    input.type = 'checkbox'; input.value = slot.id; input.checked = selected.has(slot.id);
    const row = element('label', '', 'checkbox-label'); row.append(input, document.createTextNode(slot.label)); picker.append(row);
    input.addEventListener('change', () => {
      if (input.checked) {
        if (!multi.has(slot.id) || [...selected].some(id => !multi.has(id))) selected.clear();
        selected.add(slot.id);
      } else if (selected.size > 1) selected.delete(slot.id);
      for (const option of picker.querySelectorAll('input')) option.checked = selected.has(option.value);
      updateLabel();
    });
    if (focus === slot.id) input.focus({preventScroll: true});
  }
  updateLabel();
}
/**
 * Enable model information only for a valid official catalogue selection.
 */
function updateModelInfo() {
  const link = $('model-info');
  const url = Catalogue.modelInfoUrl($('tags').value || $('families').value);
  link.disabled = !url;
}
/**
 * Hide the info overlay and invalidate pending responses, optionally restoring focus.
 *
 * @param {boolean} [restore=true] - Return focus to the model-info trigger.
 */
function closeModelInfo(restore = true) {
  infoVersion++; $('model-info-overlay').hidden = true;
  if (restore) $('model-info').focus();
}
$('model-info').addEventListener('click', safe(async (event, control) => {
  const model = $('tags').value || $('families').value, url = Catalogue.modelInfoUrl(model);
  if (!url) return;
  const version = ++infoVersion;
  $('model-info-overlay').hidden = false;
  $('model-info-title').textContent = model;
  $('model-info-content').textContent = 'Loading model description…';
  $('model-info-source').href = url;
  $('model-info-close').focus();
  try {
    const data = await api('/api/model-info?model=' + encodeURIComponent(model));
    if (version === infoVersion && csrf) $('model-info-content').textContent = data.description;
  } catch (error) { if (version === infoVersion) { $('model-info-content').textContent = 'Could not load model description: ' + error.message; throw error; } }
}));
$('model-info-close').addEventListener('click', () => closeModelInfo());
$('model-info-overlay').addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeModelInfo(); } });
$('generate-model').addEventListener('change', updateControls);
$('image-availability').addEventListener('click', safe(refresh));
/**
 * Clear session UI, timers, stale async versions, telemetry, and one-time secrets on logout.
 */
function signedOut() { clearSessionView(); if (typeof dashboardIdentity !== 'undefined') { dashboardIdentity = null; userBoard = false; $('board-switch').hidden = true; $('users').replaceChildren(); }  actionFeedback.reset(); localActionEvents.length = 0; serverEvents = [];  clearKeySecret(); $('api-key-add').open = false; $('api-keys').replaceChildren(); $('key-usage').replaceChildren(); if (keyUsageTable) keyUsageTable.update([]); if (modelUsageTable) modelUsageTable.update([]); closeModelInfo(false); runtimeState = null; accessConfig = null; renderAccess();  csrf = ''; catalogueVersion++; familyVersion++; fitVersion++; storageInitialized = false; $('config-menu').open = false; clearInterval(timer); clearInterval(jobTimer); jobTimer = null; timer = null; $('dashboard').hidden = true; $('login-panel').hidden = false; $('logout').hidden = true; $('identity').textContent = ''; }
/**
 * Initialize identity/board state, start polling, and refresh session-visible data.
 *
 * @param {Object} data - Session identity, CSRF token, and current role.
 * @returns {Promise<void>} Resolves when initial dashboard data has loaded.
 */
async function signedIn(data) {
  $('session-banner').hidden = true;
  clearSessionView();
  csrf = data.csrf; $('identity').textContent = data.username; $('dashboard').hidden = false;
  $('login-panel').hidden = true; $('logout').hidden = false; notice();
  if (data.role) configureBoard(data);
  clearInterval(timer); timer = setInterval(safe(refresh), 5000); clearInterval(jobTimer); jobTimer = setInterval(pollJob, 1000);
  if (data.role === 'user') { clearInterval(jobTimer); jobTimer = null; await Promise.all([refreshKeys(), refresh()]); return; }
  if (data.role === 'admin') await refreshUsers();
  // Load keys independently: unavailable runtimes/catalogue must not leave the table empty.
  await Promise.all([refreshKeys(), refresh(), catalogue()]);
}
for (const id of ['login-form', 'api-key-form', 'storage-form', 'generate-form', 'search-form']) {
  actionFeedback.bind($(id).querySelector('button[type=submit], button:not([type])'), id);
}
$('login-form').addEventListener('submit', safe(async () => {
  try { const data = await api('/api/login', {username: $('username').value, password: $('password').value}); await signedIn(data); }
  finally { $('password').value = ''; }
}));
$('logout').addEventListener('click', safe(async () => { const pending = api('/api/logout', {}); signedOut(); try { await pending; } catch { /* Local secrets stay cleared even when offline. */ } }));
$('refresh').addEventListener('click', safe(refresh));
/**
 * Fetch scoped keys and reconcile the management table without retaining any plaintext secret.
 *
 * @returns {Promise<void>} Resolves after authorized key metadata is rendered.
 */
async function refreshKeys() {
  const data = await api('/api/keys');
  if (!csrf) return;
  const scroll = $('api-key-table-scroll').scrollTop;
  $('api-keys').replaceChildren();
  for (const key of data.keys) {
    const row = element('tr', ''), state = keyState(key);
    const name = element('td', ''), models = element('td', ''), status = element('td', '');
    const nameText = element('span', key.name, 'key-cell-text'); nameText.title = key.name; name.append(nameText);
    if (key.user) name.append(element('small', key.user, 'key-cell-text'));
    const modelText = key.models.includes('*') ? 'All models' : key.models.join(', ');
    const modelLabel = element('span', modelText, 'key-cell-text'); modelLabel.title = modelText; models.append(modelLabel);
    const badge = element('span', state, 'key-status'); badge.dataset.state = state; status.append(badge);
    const expires = element('td', key.expires ? new Date(key.expires * 1000).toLocaleDateString() : 'Never');
    const actions = element('td', '', 'key-action'), button = element('button', '', 'key-delete'); button.type = 'button';
    actionFeedback.bind(button, 'delete-key:' + key.id);
    button.title = `Delete key ${key.name}`; button.setAttribute('aria-label', button.title);
    const icon = element('span', '🗑'); icon.setAttribute('aria-hidden', 'true'); button.append(icon);
    button.addEventListener('click', safe(async () => { await api('/api/keys/' + key.id, {}, 'DELETE'); clearKeySecret(); await refreshKeys(); await refresh(); }));
    if (typeof TokenLimits !== 'undefined') actions.append(TokenLimits.button('key', key.id, key.name));
    actions.append(button); row.append(name, models, status, expires, actions); $('api-keys').append(row);
  }
  if (!data.keys.length) {
    const row = element('tr', ''), cell = element('td', 'No keys yet. Open “Add key” below to securely share a model.');
    cell.colSpan = 5; cell.className = 'key-empty'; row.append(cell); $('api-keys').append(row);
  }
  $('api-key-table-scroll').scrollTop = scroll;
  actionFeedback.restore();
}
$('api-key-form').addEventListener('submit', safe(async () => {
  clearKeySecret();
  const owner = typeof dashboardIdentity !== 'undefined' && dashboardIdentity ? {user: userBoard ? dashboardIdentity.username : $('api-key-user').value.trim() || dashboardIdentity.username} : {};
  const result = await api('/api/keys', {...owner, ...(typeof TokenLimits !== 'undefined' ? {limits: TokenLimits.draft} : {}), name: $('api-key-name').value.trim(), models: [$('api-key-models').value || '*'], max_tokens: null, expires_days: $('api-key-days').value === 'never' ? null : Number($('api-key-days').value)});
  if (!csrf) return;
  $('api-key-secret').value = result.key; $('api-key-result').hidden = false; $('api-key-copy').disabled = false;
  if (typeof TokenLimits !== 'undefined') TokenLimits.reset();
  $('api-key-feedback').textContent = 'Key generated. Copy it now; only its digest is stored.';
  $('api-key-add').open = false; $('api-key-copy').focus();
  await refreshKeys(); await refresh();
}));
$('api-key-copy').addEventListener('click', copyKeySecret);
$('api-key-clear').addEventListener('click', clearKeySecret);
$('api-keys-refresh').addEventListener('click', safe(refreshKeys));
$('storage-form').addEventListener('submit', safe(async (event, control) => {
  await submitAction(control, '/api/storage', {directory: $('storage-directory').value.trim(), confirmed: $('storage-confirm').checked});
  $('storage-feedback').textContent = 'Storage change queued; see the runtime job for completion or errors.';
  $('storage-confirm').checked = false;
  await refresh();
}));
for (const action of ['start', 'stop']) $('container-' + action).addEventListener('click', safe(async (event, control) => { await submitAction(control, '/api/container/' + action, {}); await refresh(); }));
$('docker-restart').addEventListener('click', safe(async (event, control) => {
  if (busy || dockerRestartSubmitting) return;
  if (!window.confirm('Restart the Docker daemon? This will stop or interrupt all running containers on this daemon, including containers not managed by Llameros. Some containers may not restart automatically. Continue?')) return;
  const epoch = sessionEpoch;
  dockerRestartSubmitting = true;
  control.disabled = true;
  $('docker-restart-feedback').textContent = '';
  try {
    await submitAction(control, '/api/docker/restart', {confirmed: true});
    await pollJob();
  } finally {
    if (epoch === sessionEpoch) {
      dockerRestartSubmitting = false;
      control.disabled = busy;
    }
  }
}));
/**
 * Search families and progressively check compatibility with bounded request concurrency.
 * Version counters ignore stale responses after a new search, selection, or logout.
 *
 * @param {Event} [event] - Optional triggering event.
 * @param {HTMLElement} [control] - Control receiving partial-search error feedback.
 * @returns {Promise<void>} Resolves after this search and its workers finish.
 */
async function catalogue(event, control) {
  const version = ++catalogueVersion;
  familyVersion++; fitVersion++; selectedFit = null; $('pull').disabled = true;
  options($('tags'), [], 'Select a variant');
  $('families').value = ''; updateModelInfo();
  const query = $('search').value.trim(), cpu = cpuOnly();
  $('catalog-progress').textContent = 'Searching Ollama…';
  if (typeof BenchmarkSharing !== 'undefined') BenchmarkSharing.recommendations(cpu).catch(() => {
    if (version === catalogueVersion) $('community-models').textContent = 'Community suggestions unavailable; local search remains available.';
  });
  const data = await api('/api/catalog?q=' + encodeURIComponent(query));
  if (version !== catalogueVersion) return;
  loadedCatalogueQuery = query;
  $('families').value = '';
  catalogueEntries = data.models.map((name, rank) => ({name, rank, fits: null, variants: []}));
  let next = 0, checked = 0, failures = 0;
  const render = () => {
    renderFamilies(); renderRecommendations();
    const visible = Catalogue.visible(catalogueEntries, loadedCatalogueQuery, cpu);
    $('catalog-progress').textContent = `Checked ${checked}/${catalogueEntries.length} families${failures ? ` · ${failures} unavailable` : ''} · ${visible.length} shown${cpu ? ' · CPU-only RAM fit filter' : ''}. ${checked < catalogueEntries.length ? 'Checking in popularity order…' : 'No results? Try another family or tag, clear CPU-only to see oversized/unknown variants, or free RAM and recheck.'}`;
  };
  render();
  /**
   * Consume catalogue families until the shared queue ends or this search becomes stale.
   *
   * @returns {Promise<void>} Completion of one bounded-concurrency worker.
   */
  async function worker() {
    while (version === catalogueVersion && csrf && next < catalogueEntries.length) {
      const entry = catalogueEntries[next++];
      try {
        const result = await api('/api/catalog/' + encodeURIComponent(entry.name) + '/compatibility?cpu_only=' + cpu);
        if (version !== catalogueVersion) return;
        Object.assign(entry, {fits: result.fits, variants: result.variants});
      } catch (error) { if (version !== catalogueVersion) return; failures++; if (failures === 1) actionFeedback.fail(control, 'Some model compatibility checks failed: ' + error.message); }
      checked++; render();
    }
  }
  // Bound network concurrency; no registry request per tag or blocking full-catalogue scan.
  await Promise.all(Array.from({length: 3}, worker));
}
/**
 * Render estimated-fit options while preserving a still-valid selection.
 *
 * @param {HTMLSelectElement} select - Destination selector.
 * @param {Array<Object>} entries - Fit-annotated catalogue entries.
 * @param {string} placeholder - Empty-choice label.
 */
function compatibleOptions(select, entries, placeholder) {
  const current = select.value;
  select.replaceChildren(new Option(placeholder, ''));
  for (const entry of entries) {
    const option = new Option(Catalogue.label(entry), entry.name);
    if (entry.fits === true) option.className = 'fit-option';
    select.add(option);
  }
  if (entries.some(entry => entry.name === current)) select.value = current;
}
/**
 * Render currently visible catalogue families with fit-priority labels.
 */
function renderFamilies() {
  compatibleOptions($('families'), Catalogue.sort(Catalogue.visible(catalogueEntries, loadedCatalogueQuery, cpuOnly())), 'Select a family');
  updateModelInfo();
}
/**
 * Render at most six fitting recommendations and their selection actions.
 */
function suggestionRow(model, source, detail, select) {
  const row = element('div', '', 'recommendation suggestion-' + source);
  const bullet = element('span', '●', 'suggestion-marker'); bullet.setAttribute('aria-hidden', 'true');
  const button = element('button', model); button.type = 'button';
  const label = source === 'community' ? 'Community' : 'Popularity';
  button.setAttribute('aria-label', `${model} · ${label} suggestion`);
  button.title = detail;
  actionFeedback.bind(button, 'recommendation:' + source + ':' + model);
  button.addEventListener('click', safe(select));
  row.append(bullet, button, element('small', detail));
  return row;
}
function renderRecommendations() {
  $('recommended').replaceChildren();
  for (const entry of Catalogue.recommendations(Catalogue.visible(catalogueEntries, loadedCatalogueQuery, cpuOnly()))) {
    const row = suggestionRow(entry.variant.name, 'popularity', `~${bytes(entry.variant.download_bytes)} · popularity rank ${entry.rank + 1}`, async () => {
      renderFamilies(); $('families').value = entry.family;
      await selectFamily(entry.variant.name);
    });
    $('recommended').append(row);
  }
  actionFeedback.restore();
  if (!$('recommended').children.length) $('recommended').append(element('p', 'No compatible recommendations found yet. Unknown or oversized variants are not recommended.'));
}
$('search').addEventListener('input', () => {
  // Do not pretend a local substring filter is an upstream catalogue search.
  catalogueVersion++; familyVersion++; fitVersion++; selectedFit = null; $('pull').disabled = true;
  $('catalog-progress').textContent = 'Press Search / recheck to search Ollama for this query.';
});
$('cpu-only').addEventListener('change', safe(catalogue));
$('search-form').addEventListener('submit', safe(catalogue));
/**
 * Load a selected family's variants and ignore results superseded by newer selections.
 *
 * @param {string} [preferred=""] - Optional variant to select after loading.
 * @returns {Promise<void>} Resolves after tags and model-info availability are updated.
 */
async function selectFamily(preferred = '') {
  const version = ++familyVersion;
  fitVersion++; selectedFit = null; $('pull').disabled = true; options($('tags'), [], 'Loading variants…');
  updateModelInfo();
  $('fit').textContent = 'Select a variant for an exact registry size and current memory check.';
  const family = $('families').value; if (!family) { options($('tags'), [], 'Select a variant'); return; }
  const cpu = cpuOnly();
  const data = await api('/api/catalog/' + encodeURIComponent(family) + '/compatibility?cpu_only=' + cpu);
  if (version !== familyVersion || $('families').value !== family) return;
  const variants = data.variants.filter(v => (!cpu || v.cpu_fits === true) && (!loadedCatalogueQuery.includes(':') || v.name.toLowerCase().includes(loadedCatalogueQuery.toLowerCase())));
  compatibleOptions($('tags'), variants, 'Select a variant');
  updateModelInfo();
  if (preferred && variants.some(v => v.name === preferred)) { $('tags').value = preferred; await checkSelectedFit(); }
}
$('families').addEventListener('change', safe(() => selectFamily()));
/**
 * Check selected variant memory fit and suppress stale results before enabling download.
 *
 * @returns {Promise<void>} Resolves after the advisory fit is displayed.
 */
async function checkSelectedFit() {
  updateModelInfo();
  const version = ++fitVersion, model = $('tags').value; selectedFit = null; $('pull').disabled = true;
  if (!model) return; $('fit').textContent = 'Checking registry and available memory…';
  const data = await api('/api/fit?model=' + encodeURIComponent(model) + '&cpu_only=' + cpuOnly());
  if (version !== fitVersion) return;
  selectedFit = data; $('pull').disabled = busy || !data.fits;
  $('fit').textContent = `${data.fits ? '✓ Estimated to fit' : '✕ Insufficient memory'} · ${bytes(data.download_bytes)} download · ${bytes(data.estimated_memory)} estimated runtime · ${data.placement}. ${data.note}`;
}
$('tags').addEventListener('change', safe(checkSelectedFit));
$('pull').addEventListener('click', safe(async (event, control) => {
  if (!selectedFit || !selectedFit.fits) return;
  await submitAction(control, '/api/models/pull', {model: selectedFit.model}); await refresh();
}));
$('generate-form').addEventListener('submit', safe(async (event, control) => {
  await submitAction(control, '/api/generate', {...selectedModel($('generate-model').value), prompt: $('prompt').value, max_tokens: 256});
  $('output').textContent = 'Generating…'; await refresh();
}));
/**
 * Refresh the active board without overlapping refreshes or painting after logout.
 * The user board uses its allowlisted endpoint instead of requesting admin-only data.
 *
 * @returns {Promise<void>} Resolves after the current dashboard snapshot is rendered.
 */
async function refresh() {
  if (refreshing || !csrf) return; refreshing = true;
  const epoch = sessionEpoch;
  try {
    const session = await api('/api/session');
    if (!csrf) return;
    if (dashboardIdentity && session.username !== dashboardIdentity.username) {
      signedOut(); await signedIn(session); return;
    }
    if (dashboardIdentity && session.role !== dashboardIdentity.role) {
      configureBoard(session); clearInterval(jobTimer); jobTimer = userBoard ? null : setInterval(pollJob, 1000);
      await refreshKeys();
    }
    if (userBoard) { await refreshUserBoard(); return; }
    const historyRequest = api('/api/history').then(history => {
      // Hardware telemetry is independent of slower Docker/Ollama status requests.
      if (csrf && epoch === sessionEpoch && !userBoard) draw(history.samples);
      return history;
    });
    const [data, history, inventory, keyUsage, activity, tokens, scheduler, ollamaConfig, sharingConfig] = await Promise.all([api('/api/status'), historyRequest, api('/api/models'), api('/api/keys/usage'), api('/api/activity?timeframe=' + $('activity-timeframe').value), api('/api/token-history'), api('/api/scheduler'), api('/api/ollama'), api('/api/benchmark-sharing')]);
    if (!csrf) return;
    UserActivity.render(tokens);
    SchedulerConfig.render(scheduler);
    OllamaConfig.render(ollamaConfig);
    if (typeof BenchmarkSharing !== 'undefined') BenchmarkSharing.render(sharingConfig);
    renderKeyUsage(keyUsage.keys); renderKeyModels(inventory.models || []);
    const storage = inventory.storage;
    $('storage-current').textContent = `Active location: ${storage.location} (${storage.mode === 'directory' ? 'host directory' : 'Docker volume'})`;
    if (!storageInitialized) { $('storage-directory').value = storage.directory; $('storage-directory').placeholder = `Empty = Docker volume; example: ${storage.suggested_directory}`; storageInitialized = true; }
    runtimeState = data.ollama;
    accessConfig = {...data.access, secure_url: window.location.origin + '/inference'}; accessContext = data.context_length; renderAccess();
    const hw = data.hardware;
    $('hardware').replaceChildren();
    for (const [label, value, detail] of [
      ['CPU', hw.cpu_percent.toFixed(0) + '%', `${hw.logical_cores} threads · ${hw.cpu}`],
      ['RAM AVAILABLE', bytes(hw.memory_available), `${bytes(hw.memory_total)} total`],
      ['GPU', hw.gpus.length ? hw.gpus.map(g => g.vendor).join(', ') : 'CPU mode', hw.gpus.map(g => `${g.name}: ${bytes(g.free)} free`).join(' · ') || 'No supported GPU detected'],
      ['RUNTIME', data.ollama.running ? 'Online' : 'Offline', `${data.gpu_mode} · ${data.context_length} context`],
    ]) { const card = element('div', '', 'metric'); card.append(element('small', label), element('strong', value), element('small', detail)); $('hardware').append(card); }
    for (const slot of data.ollama.slots || []) {
      const card = element('div', '', 'metric');
      const names = (slot.loaded || []).map(model => model.name || model.model);
      card.append(element('small', slot.label), element('strong', slot.error ? 'Unavailable' : names.length ? `${names.length} model(s) loaded` : slot.deployment ? 'Reserved' : 'Free'), element('small', slot.error || names.join(', ') || (slot.deployment ? 'Assigned to a multi-GPU deployment' : 'No model assigned by Llameros')));
      if (slot.vendor !== 'cpu') card.append(element('small', `${bytes(slot.free)} available / ${bytes(slot.total)} ${slot.unified_memory ? 'unified memory (shared with CPU)' : 'VRAM'} · ${slot.utilization == null ? 'utilization unknown' : slot.utilization + '% utilization'}`));
      $('hardware').append(card);
    }
    renderLoadTargets(data.ollama);
    const runtimeStatus = JobProgress.runtimeState(data.ollama);
    $('runtime').textContent = runtimeStatus.text; $('runtime').dataset.state = runtimeStatus.state;
    const resource = data.ollama.resources;
    $('runtime-detail').textContent = data.ollama.error || data.ollama.legacy_error || (resource ? `Container CPU ${resource.CPUPerc} · memory ${resource.MemUsage} · network ${resource.NetIO}` : 'Start the managed container to download or run models.');
    const available = JobProgress.availability(data.ollama);
    $('image-availability').textContent = available.text; $('image-availability').title = available.detail; $('image-availability').dataset.state = available.state;
    const job = data.job;
    $('storage-save').disabled = data.ollama.running || job.state === 'running';
    if (job.action === 'storage-change' && job.state !== 'running') $('storage-feedback').textContent = job.state === 'completed' ? 'Storage location saved. Start Ollama to use it. Existing models have not been moved or deleted.' : job.error;
    renderJob(job);
    const resultKey = job.started + ':' + job.state;
    if (job.action === 'generate' && job.state === 'completed' && resultKey !== lastResult) {
      lastResult = resultKey; const r = job.result;
      $('output').textContent = (r.thinking ? '[Thinking]\n' + r.thinking + '\n\n' : '') + (r.response || '') + `\n\n${r.eval_count || 0} tokens · ${((r.total_duration || 0) / 1e9).toFixed(2)} seconds`;
    }
    if (job.action === 'generate' && job.state === 'failed') $('output').textContent = job.error;
    const models = inventory.models || [], loaded = data.ollama.loaded || [];
    $('model-count').textContent = models.length;
    $('model-total-size').textContent = `Total model size: ${bytes(JobProgress.totalSize(models))}`;
    $('inventory-detail').textContent = `${inventory.source === 'live' ? 'Live Ollama inventory' : inventory.source === 'disk' ? 'Read from model directory; blob sizes checked (not checksums)' : inventory.source === 'cache' ? 'Last known inventory from ' + new Date(inventory.cached_at * 1000).toLocaleString() + ' — start Ollama to refresh' : 'Inventory unavailable until Ollama starts'}. ${(inventory.warnings || []).join(' ')}`;
    const activeNames = loadedChoices().map(modelKey);
    const current = $('generate-model').value; options($('generate-model'), activeNames, activeNames.length ? null : 'Load a model first'); if (activeNames.includes(current)) $('generate-model').value = current;
    for (const option of $('generate-model').options) { const model = loadedChoices().find(item => modelKey(item) === option.value); if (model) option.textContent = `${model.name || model.model}${model.hardware ? ' · ' + model.hardware : ''}`; }
    $('installed').replaceChildren();
    if (!models.length) $('installed').append(element('p', ['unknown', 'unavailable'].includes(inventory.source) ? 'No inventory available. Start Ollama to check this storage location.' : 'No downloaded models found in the selected storage location.'));
    models.forEach(model => {
      const row = element('div', '', 'model'), active = [
        ...loaded.filter(m => m.name === model.name),
        ...(data.ollama.deployments || []).filter(group => group.name === model.name && !group.workers.length),
      ];
      row.append(element('strong', model.name), element('small', `${bytes(model.size)}${active.length ? ' · loaded: ' + active.map(item => item.hardware || 'default runtime').join(', ') : ' · downloaded'}${model.modified_at ? ' · ' + new Date(model.modified_at).toLocaleDateString() : ''}`));
      const actions = element('div', '', 'actions');
      if (typeof TokenLimits !== 'undefined') actions.append(TokenLimits.button('model', model.name, model.name));
      for (const action of ['load', 'unload']) {
        const targets = action === 'unload' && active.length ? active : [{target: ''}];
        for (const target of targets) {
          const button = element('button', action === 'load' ? 'Load / start' : '■ Stop' + (target.hardware ? ' · ' + target.hardware : ''));
          button.dataset.action = action; button.dataset.model = model.name;
          actionFeedback.bind(button, JSON.stringify(['model', action, model.name, target.target || '']));
          button.addEventListener('click', safe(async (event, control) => {
            const selection = selectedLoadTargets();
            if (action === 'load' && !selection.length) return;
            const placement = action === 'load' && selection.length > 1
              ? {targets: selection} : {target: action === 'load' ? selection[0] : target.target || ''};
            await submitAction(control, '/api/models/' + action, {model: model.name, ...placement});
            await refresh();
          })); actions.append(button);
        }
      }
      row.append(actions); $('installed').append(row);
      const remove = element('button', '🗑 Delete', 'delete-model');
      remove.type = 'button'; remove.dataset.action = 'delete'; remove.dataset.model = model.name;
      remove.setAttribute('aria-label', `Delete ${model.name} from storage`);
      actionFeedback.bind(remove, JSON.stringify(['model', 'delete', model.name, '']));
      remove.addEventListener('click', safe(async (event, control) => {
        if (!JobProgress.canDelete(runtimeState, busy, model.name)) return;
        if (!window.confirm(`Delete ${model.name} from shared model storage? You will need to download it again to use it.`)) return;
        await submitAction(control, '/api/models/delete', {model: model.name}); await refresh();
      }));
      actions.append(remove);
    });
    renderModelUsage(history.models);
    BenchmarkResults.render(history.benchmarks);
    ActivityLog.render(activity);
    serverEvents = activity.admin;
    for (let index = localActionEvents.length - 1; index >= 0; index--) {
      const local = localActionEvents[index];
      if (local.persisted && serverEvents.some(event => event.detail === local.detail &&
          (event.model === local.model || event.kind.endsWith(':failed')) &&
          Math.abs(event.timestamp - local.timestamp) < 10)) localActionEvents.splice(index, 1);
    }
    renderEvents(serverEvents);
    actionFeedback.restore();
    updateControls();
  } finally { if (epoch === sessionEpoch) refreshing = false; }
}
/**
 * Draw CPU/RAM and individual GPU histories over time, highlighting benchmark samples.
 *
 * @param {Array<Object>} samples - Timestamped host samples; missing values are tolerated.
 */
function draw(samples) {
  const canvas = $('chart'), ctx = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
  const gpuId = (gpu, index) => String(gpu.id ?? `index-${index}`);
  const devices = new Map();
  for (const sample of samples) (sample.hardware?.gpus || []).forEach((gpu, index) => {
    const id = gpuId(gpu, index);
    if (!devices.has(id)) devices.set(id, `GPU ${devices.size + 1}${gpu.name ? ' · ' + gpu.name : ''}`);
  });
  const series = [['cpu_percent', '#bcf48c', 'CPU'], ['memory_percent', '#ffbc86', 'RAM'],
    ...[...devices].map(([id, label], index) => [id, index === 0 ? '#83bfff' : `hsl(${(210 + index * 137.5) % 360}, 75%, 70%)`, label])];
  const legend = $('chart-legend');
  legend.replaceChildren();
  for (const [, color, label] of series) {
    const item = element('span', '● ' + label); item.style.color = color; legend.append(item);
  }
  const left = 42, right = w - 3, start = samples[0]?.timestamp;
  const duration = samples[samples.length - 1]?.timestamp - start;
  const timed = duration > 0 && samples.every(sample => Number.isFinite(sample.timestamp));
  const xAt = i => left + (timed ? (samples[i].timestamp - start) / duration
    : i / Math.max(1, samples.length - 1)) * (right - left);
  ctx.clearRect(0, 0, w, h);
  if (samples.some(sample => sample.benchmark)) {
    const item = element('span', '▧ Benchmark'); item.style.color = '#c7adff'; legend.append(item);
    ctx.fillStyle = 'rgba(180, 143, 255, 0.22)';
    const pad = timed ? Math.max(2, (right - left) / duration / 2) : 2;
    for (let i = 0; i < samples.length; i++) {
      if (!samples[i].benchmark) continue;
      const x = Math.max(left - 2, xAt(i) - pad);
      while (samples[i + 1]?.benchmark) i++;
      ctx.fillRect(x, 15, Math.min(w, xAt(i) + pad) - x, h - 35);
    }
  }
  ctx.strokeStyle = '#303e35'; ctx.fillStyle = '#a1b2a6'; ctx.font = '12px system-ui';
  for (const pct of [0, 50, 100]) { const y = 15 + (100 - pct) / 100 * (h - 35); ctx.beginPath(); ctx.moveTo(40, y); ctx.lineTo(w, y); ctx.stroke(); ctx.fillText(pct + '%', 0, y + 4); }
  if (!samples.length) { ctx.fillText('Resource history appears after the first sample.', 60, 90); return; }
  for (const [seriesIndex, [key, color]] of series.entries()) {
    ctx.beginPath(); ctx.strokeStyle = ctx.fillStyle = color; ctx.lineWidth = 2;
    let connected = false;
    samples.forEach((sample, i) => {
      const hardware = sample.hardware || {};
      const value = seriesIndex < 2 ? hardware[key]
        : (hardware.gpus || []).find((gpu, index) => gpuId(gpu, index) === key)?.utilization;
      if (!Number.isFinite(value) || value < 0 || value > 100) { connected = false; return; }
      const x = xAt(i), y = 15 + (100 - value) / 100 * (h - 35);
      if (connected) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      if (sample.benchmark) ctx.fillRect(x - 1, y - 1, 2, 2);
      connected = true;
    }); ctx.stroke();
  }
}
safe(async () => { try { const data = await api('/api/session'); await signedIn(data); } catch (error) { if (csrf) notice(error.message); else signedOut(); } })();
