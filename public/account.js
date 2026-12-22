// The account page: HALO connection, sign out, and (for admins) who can use this website.

import { post } from './auth.js';

const $ = (id) => document.getElementById(id);

async function run(fn) {
  $('error').hidden = true;
  try {
    await fn();
  } catch (err) {
    $('error').textContent = err.message;
    $('error').hidden = false;
  }
}

function button(text, onclick) {
  const b = document.createElement('button');
  Object.assign(b, { type: 'button', className: 'link', textContent: text, onclick });
  return b;
}

function showLink({ path, base }, note) {
  $('link-url').value = (base ?? location.origin) + path;
  $('link-note').textContent = note;
  $('link').hidden = false;
}

async function load() {
  const resp = await fetch('/api/me');
  if (resp.status === 401) return location.assign('/login');
  const me = await resp.json();
  $('me').textContent = me.name;
  $('halo').textContent = me.halo ?? 'Not connected';
  $('halo-button').textContent = me.halo ? 'Disconnect HALO' : 'Connect HALO';
  $('halo-button').onclick = () => {
    if (!me.halo) return location.assign('/connect');
    if (confirm('Disconnect HALO? This server will forget your HALO login.')) run(async () => (await post('halo-disconnect'), load()));
  };
  $('people').hidden = !me.people;
  $('people-list').replaceChildren(...(me.people ?? []).map((p) => {
    const row = document.createElement('div');
    row.className = 'row';
    const name = document.createElement('span');
    name.textContent = `${p.name}${p.admin ? ' (admin)' : ''}`;
    row.append(name);
    if (p.id !== me.id) {
      row.append(
        button('Reset password', () => run(async () => showLink(await post('reset', { id: p.id }), `Send this to ${p.name}. It works once, for 24 hours.`))),
        button('Remove', () => confirm(`Remove ${p.name}?`) && run(async () => (await post('remove', { id: p.id }), load()))),
      );
    }
    return row;
  }));
}

$('logout').onclick = () => run(async () => (await post('logout'), location.assign('/login')));
$('invite').onclick = () => run(async () => showLink(await post('invite'), 'Send this to one person. It works once, for 2 days.'));
$('copy').onclick = () => run(async () => {
  $('link-url').select();
  if (navigator.clipboard) await navigator.clipboard.writeText($('link-url').value); // https only
  else document.execCommand('copy');
  $('copy').textContent = 'Copied';
  setTimeout(() => ($('copy').textContent = 'Copy link'), 2000);
});
run(load);
