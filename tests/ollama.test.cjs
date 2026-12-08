'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('release check announces updates and saves only a confirmed selection', async () => {
  const nodes = new Map(), writes = [];
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, {addEventListener(type, cb) { this[type] = cb; }});
    return nodes.get(id);
  }
  const context = vm.createContext({$:get, document:{getElementById:get, addEventListener(type, cb) { cb(); }},
    safe:fn => fn, window:{confirm:() => false}, api:async (url, body) => {
      assert.equal(url, '/api/ollama/version');
      if (body) writes.push(body);
      return {configured:'1.0.0', running:null, latest:'1.1.0', update_available:true};
    }});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/llameros/static/ollama.js'), 'utf8'), context);
  await get('ollama-version-check').click();
  assert.equal(get('ollama-update-banner').hidden, false);
  assert.match(get('ollama-update-banner').textContent, /1\.1\.0/);
  await get('ollama-version-update').click();
  assert.equal(writes.length, 0);
  context.window.confirm = () => true;
  await get('ollama-version-update').click();
  assert.equal(writes[0].version, '1.1.0');
  assert.equal(writes[0].confirmed, true);
  assert.equal(get('ollama-update-banner').hidden, true);
  assert.match(get('ollama-version-status').textContent, /Start Ollama/);
  context.api = async () => { throw Error('offline'); };
  await get('ollama-version-check').click();
  assert.match(get('ollama-version-status').textContent, /Could not check/);
  assert.equal(get('ollama-version-update').disabled, true);
});

test('Ollama editor preserves drafts, confirms recreation and submits typed values', async () => {
  const nodes = new Map(), calls = [];
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, {value:'', addEventListener(type, callback) { this[type] = callback; }});
    return nodes.get(id);
  };
  const context = vm.createContext({document: {getElementById:get, addEventListener(type, callback) { callback(); }},
    safe: fn => fn, api: async (url, config) => { calls.push({url, config}); return config; }, refresh: async () => {},
    window: {confirm() { calls.push('confirmed'); return true; }}});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/llameros/static/ollama.js'), 'utf8'), context);
  vm.runInContext('OllamaConfig.render({ollama_keep_alive:"-1",ollama_flash_attention:true,ollama_kv_cache_type:"q4_0"})', context);
  get('ollama-keep-alive').value = '10m';
  vm.runInContext('OllamaConfig.render({ollama_keep_alive:"-1",ollama_flash_attention:true,ollama_kv_cache_type:"q4_0"})', context);
  assert.equal(get('ollama-keep-alive').value, '10m');
  await get('ollama-form').submit({preventDefault() {}});
  assert.equal(calls[0], 'confirmed');
  assert.equal(calls[1].url, '/api/ollama');
  assert.equal(calls[1].config.ollama_keep_alive, '10m');
  assert.equal(calls[1].config.ollama_flash_attention, true);
  assert.equal(calls[1].config.confirmed, true);
  assert.match(get('ollama-feedback').textContent, /Start Ollama/);
});