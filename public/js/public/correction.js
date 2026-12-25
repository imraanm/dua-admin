// Applicant page (no sign-in): uploads a new file for an answer to the address in data-correction-upload.
// The page isn't reloaded, so the typed corrections stay as they are.
for (const input of document.querySelectorAll('[data-correction-upload]')) {
  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    const box = input.closest('section');
    const status = box.querySelector('[data-upload-status]');
    const doneLine = box.querySelector('[data-upload-done]');
    status.className = 'mt-2 text-sm text-slate-600';
    status.textContent = `Uploading ${file.name}…`;
    try {
      const res = await fetch(`${input.dataset.correctionUpload}?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'The upload failed. Please try again.');
      status.className = 'hidden';
      doneLine.textContent = `Received: ${data.name}. Jazakallah Khayran.`;
      doneLine.classList.remove('hidden');
      box.querySelector('[data-upload-label]').textContent = 'Upload a different file';
    } catch (err) {
      status.className = 'mt-2 text-sm text-rose-700';
      status.textContent = err.message;
    }
    input.value = '';
  });
}
