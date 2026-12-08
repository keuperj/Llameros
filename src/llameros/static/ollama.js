/** Admin Ollama environment settings; explicit stopped-container recreation only. */
'use strict';
const OllamaConfig = {
  data: null,
  reset() { this.data = null; },
  render(data) {
    if (this.data) return;
    this.data = data;
    document.getElementById('ollama-keep-alive').value = data.ollama_keep_alive;
    document.getElementById('ollama-flash-attention').value = data.ollama_flash_attention ? '1' : '0';
    document.getElementById('ollama-kv-cache-type').value = data.ollama_kv_cache_type;
  },
};
const OllamaRelease = {
  latest: null, request: 0,
  reset() {
    this.request++; this.latest = null;
    $('ollama-update-banner').hidden = true;
    $('ollama-update-banner').textContent = '';
    $('ollama-version-status').textContent = '';
    $('ollama-version-update').disabled = true;
    $('ollama-version-check').disabled = false;
  },
  async check() {
    this.reset();
    const request = this.request;
    $('ollama-version-check').disabled = true;
    $('ollama-version-status').textContent = 'Checking the latest stable Ollama release…';
    try {
      const data = await api('/api/ollama/version');
      if (request !== this.request) return;
      this.latest = data.latest;
      const message = data.update_available === true ? 'Update available.' : data.update_available === null ?
        'Cannot identify the current version. You can select the official stable release.' : 'No newer stable release.';
      $('ollama-version-status').textContent = `Running: ${data.running || 'not detected'}. Configured: ${data.configured || 'custom or unknown'}. Latest stable: ${data.latest}. ${message}`;
      $('ollama-version-update').disabled = data.update_available === false;
      if (data.update_available) {
        $('ollama-update-banner').textContent = `Ollama ${data.latest} is available. See Configuration → Ollama version to update.`;
        $('ollama-update-banner').hidden = false;
      } else if (data.running && data.configured === data.latest && data.running !== data.configured) {
        $('ollama-update-banner').textContent = `Ollama ${data.running} is running; ${data.configured} is already selected. Stop and start Ollama to apply it.`;
        $('ollama-update-banner').hidden = false;
      }
    } catch (error) {
      if (request === this.request && !error.staleSession) $('ollama-version-status').textContent = 'Could not check Ollama versions. Try Check for updates again.';
    } finally { if (request === this.request) $('ollama-version-check').disabled = false; }
  },
};
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('ollama-version-check').addEventListener('click', () => OllamaRelease.check());
  document.getElementById('ollama-version-update').addEventListener('click', safe(async () => {
    const version = OllamaRelease.latest;
    if (!version || !window.confirm(`Select official Ollama ${version} images for the next start? This overrides configured image pins. Model files will be kept.`)) return;
    const request = OllamaRelease.request;
    $('ollama-version-update').disabled = $('ollama-version-check').disabled = true;
    try {
      await api('/api/ollama/version', {version, confirmed: true});
      if (request !== OllamaRelease.request) return;
      OllamaRelease.reset();
      $('ollama-version-status').textContent = `Ollama ${version} selected. Click Start Ollama to download and apply it.`;
    } finally {
      if (request === OllamaRelease.request) $('ollama-version-update').disabled = $('ollama-version-check').disabled = false;
    }
  }));
  document.getElementById('ollama-form').addEventListener('submit', safe(async event => {
    event.preventDefault();
    if (!window.confirm('Stop all Ollama runtimes first. Recreate their containers with these environment settings? Model files are preserved. Start Ollama afterwards; restarting Llameros alone does not apply these changes.')) return;
    const data = await api('/api/ollama', {
      ollama_keep_alive: document.getElementById('ollama-keep-alive').value,
      ollama_flash_attention: document.getElementById('ollama-flash-attention').value === '1',
      ollama_kv_cache_type: document.getElementById('ollama-kv-cache-type').value,
      confirmed: true,
    });
    OllamaConfig.reset(); OllamaConfig.render(data);
    document.getElementById('ollama-feedback').textContent = 'Ollama settings saved. Start Ollama to recreate CPU/GPU containers and apply them. Model files are preserved.';
    await refresh();
  }));
});