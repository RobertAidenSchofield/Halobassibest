// The sign-in, setup, join, connect and change-password forms: each posts its fields as
// JSON to /api/<data-action> and goes to / on success, which leads to the right next page.

export async function post(action, body = {}) {
  const resp = await fetch(`/api/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!resp) throw new Error("Couldn't reach the server.");
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `Failed (${resp.status})`);
  return data;
}

const form = document.querySelector('form[data-action]');
const error = form.querySelector('.error');
const button = form.querySelector('button');
const showError = (message) => {
  error.textContent = message;
  error.hidden = !message;
};
// Invite and reset codes are after the #, which browsers never send, so they stay out of proxy logs.
const code = location.pathname === '/join' ? location.hash.slice(1) : undefined;

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  button.disabled = true;
  try {
    await post(form.dataset.action, { ...(code !== undefined && { code }), ...Object.fromEntries(new FormData(form)) });
    location.assign('/');
  } catch (err) {
    showError(err.message);
    button.disabled = false;
  }
});

if (code !== undefined) {
  try {
    const { kind, name } = await post('code', { code });
    if (kind === 'reset') {
      const username = form.querySelector('#username');
      username.value = name;
      username.readOnly = true;
      button.textContent = 'Set new password';
      document.getElementById('join-note').textContent = 'This signs out your other devices.';
    }
  } catch (err) {
    showError(err.message);
    button.disabled = true;
  }
}
