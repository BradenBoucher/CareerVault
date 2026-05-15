// popup.js — pings /health, shows status, wires Walk + Autofill buttons
(async () => {
  const statusEl = document.getElementById('status');
  const filesEl = document.getElementById('files');
  const walkBtn = document.getElementById('walk');
  const autofillBtn = document.getElementById('autofill');

  walkBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'CV_POPUP_WALK' }, () => window.close());
  });
  autofillBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'CV_POPUP_AUTOFILL' }, () => window.close());
  });

  try {
    const r = await fetch('http://127.0.0.1:7878/health');
    if (!r.ok) throw new Error(`server ${r.status}`);
    const data = await r.json();
    statusEl.textContent = 'running';
    statusEl.className = 'ok';
    filesEl.textContent = data.files;
  } catch (err) {
    statusEl.textContent = 'not running';
    statusEl.className = 'err';
    walkBtn.disabled = true;
    autofillBtn.disabled = true;
  }
})();
