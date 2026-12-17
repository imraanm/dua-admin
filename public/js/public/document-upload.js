// Applicant page (no sign-in): uploads a new ID or passport copy to the address in data-document-upload. The server
// checks how clear it is (a few seconds), then the page reloads to show the result: clear, or what to fix.
const MAX = 10.5 * 1024 * 1024;
for (const input of document.querySelectorAll('[data-document-upload]')) {
  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    const status = input.closest('section').querySelector('[data-upload-status]');
    const say = (text, tone = 'text-slate-600') => { status.classList.remove('hidden'); status.className = `mt-2 text-sm ${tone}`; status.textContent = text; };
    if (file.size > MAX) { say('This file is larger than 10 MB. Please send a smaller photo or scan.', 'text-rose-700'); input.value = ''; return; }
    for (const el of document.querySelectorAll('[data-document-upload]')) el.disabled = true;
    say(`Uploading ${file.name} and checking that it can be read… this takes a few seconds.`);
    try {
      const res = await fetch(`${input.dataset.documentUpload}&name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'The upload failed. Please try again.');
      location.reload();
    } catch (err) {
      say(err.message, 'text-rose-700');
      for (const el of document.querySelectorAll('[data-document-upload]')) el.disabled = false;
      input.value = '';
    }
  });
}
