import('./files.js').catch(error => {
  document.body.classList.remove('opening');
  document.getElementById('loading').hidden = true;
  document.getElementById('error-message').textContent = `Unable to load Files. Rebuild and reinstall River. ${error instanceof Error ? error.message : String(error)}`;
  document.getElementById('error').hidden = false;
  const retry = document.getElementById('retry');
  retry.hidden = false;
  retry.addEventListener('click', () => location.reload(), { once: true });
  document.getElementById('status').textContent = 'Unable to start Files';
  console.error('Files initialization failed', error);
});
