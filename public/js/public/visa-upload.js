// Applicant page (no sign-in): uploads the chosen visa file to the address in data-visa-upload, then reloads.
for (const input of document.querySelectorAll('[data-visa-upload]')) {
  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    const status = input.closest('section').querySelector('[data-upload-status]');
    status.hidden = false;
    status.classList.remove('hidden');
    status.className = 'mt-2 text-sm text-slate-600';
    status.textContent = `Uploading ${file.name}…`;
    try {
      const res = await fetch(`${input.dataset.visaUpload}?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'The upload failed. Please try again.');
      location.reload();
    } catch (err) {
      status.className = 'mt-2 text-sm text-rose-700';
      status.textContent = err.message;
    }
  });
}
