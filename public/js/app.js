import { ApiError, get, post, store } from './api.js';
import { canPromptInstall, canPush, dropPush, isAndroid, isInstalled, isIOS, isPhone, promptInstall, syncPush, watchInstall } from './device.js';
import { attachHold } from './hold.js';
import { getLocation, lastLocation, locationPermission, onLocation, startLocating, stopLocating } from './locator.js';
import { startSiren, stopSiren } from './siren.js';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const ui = {
  screen: 'sos', // sos | group | phone | alert, or signed out: welcome | register | login | code | forgot | reset
  alertId: null,
  viewed: null, // an alert that has ended, opened from an old notification
  error: null,
  busy: false,
  online: true,
  push: 'unknown', // working | on | off | denied | unsupported
  location: 'prompt',
};
let state = store.get('state'); // last known, so the button is there instantly and offline
let creds = null; // kept in memory between "create account" and the emailed code
let pending = store.get('pendingSos'); // an SOS the server has not confirmed yet
const seenHere = new Set();

// ---- helpers ---------------------------------------------------------------

let toastTimer;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 4500);
}

function ask({ title, text, yes, no = 'Cancel', password = false }) {
  const d = $('#dialog');
  d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2><p>${esc(text)}</p>
    ${password ? '<label for="dlg-pass">Password</label><input id="dlg-pass" type="password" autocomplete="current-password">' : ''}
    <button class="btn primary" value="yes">${esc(yes)}</button><button class="btn" value="no">${esc(no)}</button></form>`;
  d.returnValue = '';
  d.showModal();
  return new Promise((resolve) => {
    d.addEventListener('close', () => resolve(d.returnValue === 'yes' && (password ? $('#dlg-pass').value : true)), { once: true });
  });
}

function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s} seconds ago`;
  if (s < 3600) return `${plural(Math.floor(s / 60), 'minute', 'minutes')} ago`;
  return `${plural(Math.floor(s / 3600), 'hour', 'hours')} ago`;
}

function setState(next) {
  state = next;
  store.set('state', next);
  ui.online = true;
  render();
  if (ui.screen === 'alert') loadEnded();
}

function signedOut() {
  stream?.close();
  stream = null;
  stopLocating();
  state = null;
  store.set('state', null);
  if (['sos', 'group', 'phone', 'alert'].includes(ui.screen)) ui.screen = 'welcome';
  render();
}

let refreshing = null;
let refreshAgain = false;
async function refresh() {
  if (refreshing) { refreshAgain = true; return refreshing; }
  refreshing = (async () => {
    try {
      setState(await get('/state'));
    } catch (err) {
      if (err.status === 401) signedOut();
      else { ui.online = false; render(); }
    }
  })();
  await refreshing;
  refreshing = null;
  if (refreshAgain) { refreshAgain = false; return refresh(); }
}

let stream = null;
function connect() {
  if (!state || stream?.readyState === EventSource.OPEN || stream?.readyState === EventSource.CONNECTING) return;
  stream?.close();
  stream = new EventSource('/api/stream');
  stream.addEventListener('changed', refresh);
  let first = true;
  stream.onopen = () => { if (!first || !ui.online) refresh(); first = false; };
}

// ---- pieces ----------------------------------------------------------------

const ICONS = {
  sos: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4" fill="currentColor"/>',
  group: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-4 3-6.5 6.5-6.5s6.5 2.5 6.5 6.5M16 5a3.5 3.5 0 0 1 0 6.5M18 14.2c2.2.9 3.5 3 3.5 5.8"/>',
  phone: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M11 18h2"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;

const tabs = () => `<nav class="tabs">${[['sos', 'SOS'], ['group', 'Group'], ['phone', 'This phone']].map(([id, label]) =>
  `<button data-go="${id}" ${ui.screen === id ? 'aria-current="page"' : ''}>${icon(id)}${label}</button>`).join('')}</nav>`;

const errorBox = () => (ui.error ? `<p class="error" role="alert">${esc(ui.error)}</p>` : '');
const submit = (label) => `<button class="btn primary" ${ui.busy ? 'disabled' : ''}>${ui.busy ? 'One moment…' : label}</button>`;
const field = (id, label, attrs) => `<label for="${id}">${label}</label><input id="${id}" name="${id}" required ${attrs}>`;

function installSteps() {
  if (isInstalled()) return '';
  if (canPromptInstall()) return '<button class="btn primary" data-do="install">Install the app</button>';
  if (isIOS) {
    return `<ol class="steps"><li>Open this page in Safari.</li><li>Tap the Share button, then <b>Add to Home Screen</b>.</li><li>Open Sentry from your Home Screen.</li></ol>`;
  }
  if (isAndroid) {
    return `<ol class="steps"><li>Open this page in Chrome.</li><li>Tap the menu (three dots), then <b>Add to Home screen</b> and <b>Install</b>.</li><li>Open Sentry from your Home screen.</li></ol>`;
  }
  return '<p>Open this address on your phone to install the app there.</p>';
}

function people(alert) {
  return `<ul class="list">${alert.people.map((p) => {
    const [cls, text] = p.seenAt ? ['good', 'Has seen it']
      : p.pushed ? ['', 'Alarm sent']
        : p.email === 'sent' ? ['', 'Email sent']
          : p.email === 'failed' ? ['bad', 'Could not be reached'] : ['', 'Sending…'];
    return `<li><span>${esc(p.name)}</span><span class="status ${cls}">${text}</span></li>`;
  }).join('')}</ul>`;
}

/** The one thing most worth fixing on this phone, or null. */
function nextStep() {
  if (isPhone && !isInstalled()) return { text: 'Install the app, so alarms reach this phone.', go: 'phone', label: 'Install' };
  if (ui.push === 'working') return { text: 'Connecting this phone to the alarm service. The first time can take a minute.' };
  if (ui.push === 'off') return { text: 'Alarms are off on this phone. You will not hear an SOS.', do: 'push', label: 'Turn on alarms' };
  if (ui.push === 'denied') return { text: 'Alarms are blocked on this phone. You will not hear an SOS.', go: 'phone', label: 'Fix' };
  if (ui.location === 'prompt') return { text: 'Allow location, so people know where to find you.', do: 'location', label: 'Allow location' };
  if (ui.location === 'denied') return { text: 'Location is blocked. People will not see where you are.', go: 'phone', label: 'Fix' };
  return null;
}

// ---- screens ---------------------------------------------------------------

const screens = {
  welcome: () => {
    const install = isPhone && !isInstalled();
    const code = store.get('joinCode');
    return `<main class="plain welcome"><div class="hero"><img src="/icons/logo.svg" alt="" width="104" height="104"><h1>Sentry</h1>
      <p>Hold one button for 3 seconds. Everyone in your group gets an alarm and your location.</p></div>
      ${code ? `<p class="note">You were invited to a group. The code is <b class="code-inline">${esc(code)}</b>. ${install ? 'Remember it: you will need it in the app.' : 'Create an account to join.'}</p>` : ''}
      ${install ? `<h2>First, install it</h2>${installSteps()}<button class="link" data-go="login">Continue in the browser</button>`
    : '<button class="btn primary" data-go="register">Create a free account</button><button class="btn" data-go="login">Sign in</button>'}
      <p class="small">Free, no ads. Sentry alerts people you know. It does not contact the emergency services: call 112 for that.</p></main>`;
  },

  register: () => `<main class="plain"><h1>Create your account</h1><form data-form="register">
      ${field('name', 'Your name, as your group will see it', 'autocomplete="name" maxlength="40"')}
      ${field('email', 'Email', 'type="email" autocomplete="email" inputmode="email" autocapitalize="off"')}
      ${field('password', 'Password, at least 8 characters', 'type="password" autocomplete="new-password" minlength="8"')}
      ${errorBox()}${submit('Create account')}</form>
      <button class="link" data-go="login">I already have an account</button></main>`,

  login: () => `<main class="plain"><h1>Sign in</h1><form data-form="login">
      ${field('email', 'Email', 'type="email" autocomplete="email" inputmode="email" autocapitalize="off"')}
      ${field('password', 'Password', 'type="password" autocomplete="current-password"')}
      ${errorBox()}${submit('Sign in')}</form>
      <button class="link" data-go="forgot">I forgot my password</button><button class="link" data-go="register">Create an account</button></main>`,

  code: () => `<main class="plain"><h1>Check your email</h1><p>We sent a 6-digit code to <b>${esc(creds?.email)}</b>. If it is not there in a minute, look in the spam folder.</p>
      <form data-form="code">${field('code', 'Code', 'class="code-input" inputmode="numeric" autocomplete="one-time-code" maxlength="7"')}
      ${errorBox()}${submit('Confirm')}</form>
      <button class="link" data-do="resend">Send a new code</button><button class="link" data-go="register">Use another email</button></main>`,

  forgot: () => `<main class="plain"><h1>Reset your password</h1><form data-form="forgot">
      ${field('email', 'Email', 'type="email" autocomplete="email" inputmode="email" autocapitalize="off"')}
      ${errorBox()}${submit('Email me a code')}</form><button class="link" data-go="login">Back to sign in</button></main>`,

  reset: () => `<main class="plain"><h1>Choose a new password</h1><p>If <b>${esc(creds?.email)}</b> has an account, a code is on its way there.</p>
      <form data-form="reset">${field('code', 'Code', 'class="code-input" inputmode="numeric" autocomplete="one-time-code" maxlength="7"')}
      ${field('password', 'New password, at least 8 characters', 'type="password" autocomplete="new-password" minlength="8"')}
      ${errorBox()}${submit('Save password')}</form><button class="link" data-go="forgot">Send a new code</button></main>`,

  sos: () => {
    if (pending) return sendingScreen();
    if (state.sos) return activeScreen(state.sos);
    const step = nextStep();
    const alarms = state.incoming.map((a) => `<button class="banner" data-alert="${a.id}"><b>${esc(a.sender)} needs help</b><span>Open</span></button>`).join('');
    const reach = state.reach
      ? `Alerts ${plural(state.reach, 'person', 'people')} in ${state.groups.length === 1 ? esc(state.groups[0].name) : `${state.groups.length} groups`}`
      : '';
    return `<main class="home">${alarms}
      ${ui.online ? '' : '<p class="offline">No connection. You can still press SOS: it is sent as soon as there is signal.</p>'}
      <div class="stage"><div class="sos-wrap"><svg class="ring" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="47.5" pathLength="100"/></svg>
        <button id="sos" class="sos" aria-describedby="hint"><span id="sos-label">SOS</span></button></div>
        <p id="hint" class="hint" aria-live="assertive">Hold for 3 seconds, then let go</p>
        <p class="reach">${reach}</p></div>
      ${!state.reach ? `<div class="next"><p>Nobody would be alerted yet. ${state.groups.length ? 'Invite someone to your group.' : 'Create a group or join one.'}</p><button class="btn" data-go="group">${state.groups.length ? 'Invite people' : 'Set up a group'}</button></div>`
    : step ? `<div class="next"><p>${step.text}</p>${step.label ? `<button class="btn" ${step.do ? `data-do="${step.do}"` : `data-go="${step.go}"`}>${step.label}</button>` : ''}</div>` : ''}
      </main>${tabs()}`;
  },

  alert: () => {
    const a = state.incoming.find((x) => x.id === ui.alertId) ?? (ui.viewed?.id === ui.alertId ? ui.viewed : null);
    if (!a) return `<main class="plain"><h1>Opening the alert…</h1><button class="btn" data-go="sos">Back</button></main>`;
    if (a.status !== 'active') {
      return `<main class="plain"><h1>${a.status === 'safe' ? `${esc(a.sender)} is safe` : 'This SOS has ended'}</h1>
        <p>The SOS was sent ${ago(a.createdAt)} and ended ${ago(a.endedAt)}. The location is no longer shared.</p><button class="btn" data-go="sos">Back</button></main>`;
    }
    return `<main class="plain"><h1 class="red">${esc(a.sender)} needs help</h1><p>SOS sent ${ago(a.createdAt)}.</p>
      ${whereabouts(a)}<a class="btn" href="tel:112">Call 112</a>
      <h2>Who knows</h2>${people(a)}<button class="link" data-go="sos">Back</button></main>`;
  },

  group: () => `<main class="page"><h1>Group</h1>
      ${state.invites.map((i) => `<section class="invite"><p><b>${esc(i.inviter)}</b> invited you to <b>${esc(i.group)}</b>.</p>
        <button class="btn primary" data-do="accept" data-id="${i.groupId}">Join ${esc(i.group)}</button><button class="link" data-do="decline" data-id="${i.groupId}">Decline</button></section>`).join('')}
      ${state.groups.map(groupSection).join('')}
      ${state.groups.length ? '' : '<p>A group is the people who get your SOS, and whose SOS you get. Everyone in it can see your location while your SOS is on, never otherwise.</p>'}
      <details ${state.groups.length && !store.get('joinCode') ? '' : 'open'}><summary>${state.groups.length ? 'Join or create another group' : 'Join or create a group'}</summary>
      <form data-form="join">${field('join-code', 'Group code', `class="code-input" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="12" value="${esc(store.get('joinCode') ?? '')}"`)}<button class="btn">Join group</button></form>
      <form data-form="create">${field('group-name', 'Name for a new group', 'autocomplete="off" maxlength="40" placeholder="Family"')}<button class="btn">Create group</button></form></details>
      </main>${tabs()}`,

  phone: () => {
    const done = '<span class="status good">On</span>';
    const install = isPhone || canPromptInstall();
    return `<main class="page"><h1>This phone</h1>
      ${install ? `<section><div class="row"><h2>App</h2>${isInstalled() ? '<span class="status good">Installed</span>' : ''}</div>${installSteps()}</section>` : ''}
      <section><div class="row"><h2>Alarms</h2>${ui.push === 'on' ? done : ''}</div>
        ${{
    on: '<p>A test only goes to your own phones.</p><button class="btn" data-do="test">Send a test notification</button>',
    off: '<p>Without this, an SOS only reaches you by email.</p><button class="btn primary" data-do="push">Turn on alarms</button>',
    denied: `<p>Notifications are blocked. ${isIOS ? 'Open Settings, Notifications, Sentry and allow them.' : 'Long-press the Sentry icon, open App info, then Notifications, and allow them. In a browser, use the icon next to the address.'}</p>`,
    unsupported: `<p>${isIOS && !isInstalled() ? 'On iPhone, alarms work once the app is on your Home Screen (iOS 16.4 or newer).' : 'This browser cannot receive alarms. Use Chrome on Android, or Safari on iPhone.'}</p>`,
  }[ui.push] ?? '<p>Connecting this phone to the alarm service. The first time can take a minute.</p>'}
        <button class="btn" data-do="siren">${sirenTest ? 'Stop the alarm' : 'Hear the alarm'}</button></section>
      <section><div class="row"><h2>Location</h2>${ui.location === 'granted' ? done : ''}</div>
        ${ui.location === 'granted' ? '<p>Only shared while your SOS is on.</p>' : ui.location === 'denied'
    ? `<p>Location is blocked. ${isIOS ? 'Open Settings, Privacy &amp; Security, Location Services, Safari Websites and allow it.' : 'Allow it for Sentry in your phone or browser settings.'}</p>`
    : '<p>Only shared while your SOS is on.</p><button class="btn primary" data-do="location">Allow location</button>'}</section>
      ${loudSection()}
      <section><h2>${esc(state.user.name)}</h2><p>${esc(state.user.email)}</p><button class="btn" data-do="logout">Sign out</button>
        <button class="link" data-do="delete">Delete my account</button></section></main>${tabs()}`;
  },
};

function loudSection() {
  const android = `<ol class="steps"><li><a href="/sounds/sentry-sos-alarm.mp3" download>Download the alarm sound</a>.</li>
      <li>Long-press the Sentry icon and open <b>App info</b>, then <b>Notifications</b>.</li>
      <li>Open the notification category, tap <b>Sound</b> and choose the file.</li>
      <li>In the same place, turn on <b>Override Do Not Disturb</b>.</li></ol>`;
  const ios = `<ol class="steps"><li>Keep the ringer on. In silent mode the phone only vibrates.</li>
      <li>In Settings, open <b>Focus</b>, then each mode you use, and allow notifications from Sentry.</li></ol>
      <p>iPhones use their own notification sound for web apps. The full alarm plays when Sentry is open.</p>`;
  return `<section><h2>Make it loud</h2><p>When the screen is locked, the phone plays its notification sound again and again until you react.</p>${isIOS ? ios : isAndroid ? android : '<p>Open this page on your phone for the steps.</p>'}</section>`;
}

function groupSection(g) {
  return `<section class="group"><h2>${esc(g.name)}</h2>
    <ul class="list">${g.members.map((m) => {
    const me = m.id === state.user.id;
    return `<li><span>${esc(m.name)}${me ? ' (you)' : ''}</span><span class="status ${m.devices ? 'good' : ''}">${m.devices ? 'Alarm on' : 'Email only'}</span>
      ${g.owner && !me ? `<button class="mini" data-do="remove" data-id="${g.id}" data-user="${m.id}" data-name="${esc(m.name)}" aria-label="Remove ${esc(m.name)}">Remove</button>` : ''}</li>`;
  }).join('')}
    ${g.invited.map((e) => `<li><span class="ellipsis">${esc(e)}</span><span class="status">Invited</span></li>`).join('')}</ul>
    <p>Invite with this code</p><p class="code">${esc(g.code.slice(0, 4))} ${esc(g.code.slice(4))}</p>
    <button class="btn" data-do="share" data-code="${g.code}" data-name="${esc(g.name)}">${navigator.share ? 'Share invitation' : 'Copy invitation link'}</button>
    <form data-form="invite" data-id="${g.id}">${field(`invite-${g.id}`, 'Or invite by email', 'type="email" inputmode="email" autocomplete="off" autocapitalize="off"')}<button class="btn">Send invitation</button></form>
    <button class="link" data-do="leave" data-id="${g.id}" data-name="${esc(g.name)}">Leave group</button></section>`;
}

const whereabouts = (a) => (a.location
  ? `<div class="where"><p>Within ${Math.round(a.location.accuracy)} m of <b>${a.location.lat.toFixed(5)}, ${a.location.lng.toFixed(5)}</b><br>Updated ${ago(a.location.at)}</p>
     <a class="btn primary" href="${esc(a.location.maps)}" target="_blank" rel="noopener">Open in Maps</a></div>`
  : '<div class="where"><p>Waiting for their location. It shows here as soon as their phone finds it.</p></div>');

function sendingScreen() {
  return `<main class="sent"><h1>${pending.failed ? 'Not sent yet' : 'Sending your SOS…'}</h1>
    <p>${pending.failed ? 'There is no connection. Sentry keeps trying. Keep the app open and move to where there is signal.' : 'Keep the app open.'}</p>
    <a class="btn" href="tel:112">Call 112</a><button class="link" data-do="cancel-pending">Cancel the SOS</button></main>`;
}

function activeScreen(a) {
  const seen = a.people.filter((p) => p.seenAt).length;
  return `<main class="sent"><h1>SOS sent</h1><p>${seen ? `${plural(seen, 'person has', 'people have')} seen it.` : 'Your group is being alerted.'}
    ${a.location ? `They see your location, updated ${ago(a.location.at)}. Keep the app open to keep sharing it.`
    : ui.location === 'denied' ? 'Your location is blocked, so tell them where you are.' : 'Finding your location…'}</p>
    ${people(a)}<a class="btn" href="tel:112">Call 112</a><button class="btn safe" data-do="safe">I’m safe</button></main>`;
}

// ---- rendering -------------------------------------------------------------

let shown = '';
let detachHold = null;
let holding = false;

function render() {
  if (holding) return; // never redraw the button under someone's finger
  if (!state && ['sos', 'group', 'phone', 'alert'].includes(ui.screen)) ui.screen = 'welcome';
  const html = screens[ui.screen]();
  const app = $('#app');
  if (html !== shown) {
    shown = html;
    // Live updates must not wipe what someone is typing.
    const typed = new Map([...app.querySelectorAll('input')].map((i) => [i.id, i.value]));
    const openDetails = app.querySelector('details')?.open;
    const focus = document.activeElement?.id;
    const same = app.dataset.screen === ui.screen;
    const scroll = window.scrollY;
    detachHold?.();
    detachHold = null;
    app.innerHTML = html;
    app.dataset.screen = ui.screen;
    if (same) {
      for (const input of app.querySelectorAll('input')) if (typed.has(input.id)) input.value = typed.get(input.id);
      if (openDetails) app.querySelector('details')?.setAttribute('open', '');
      if (focus) document.getElementById(focus)?.focus({ preventScroll: true });
    }
    window.scrollTo(0, same ? scroll : 0);
    if ($('#sos')) bindSos();
  }
  const yellow = ui.screen === 'sos' && state && !state.sos && !pending;
  const red = ui.screen === 'sos' && (state?.sos || pending);
  document.body.className = yellow ? 'yellow' : red ? 'red-bg' : '';
  renderAlarm();
  const alarmOn = !$('#alarm').hidden;
  $('meta[name=theme-color]').content = alarmOn || red ? '#d3121b' : yellow ? '#ffcd00' : '#ffffff';
}

let alarmShown = '';
function renderAlarm() {
  const el = $('#alarm');
  const a = state?.incoming.find((x) => !x.seen && !seenHere.has(x.id));
  if (!a) {
    if (!el.hidden) { el.hidden = true; el.innerHTML = alarmShown = ''; stopSiren(); $('#app').inert = false; }
    return;
  }
  const html = `<div role="alertdialog" aria-labelledby="alarm-title"><h1 id="alarm-title">${esc(a.sender)} needs help</h1>
    <p>${a.location ? `Within ${Math.round(a.location.accuracy)} m of ${a.location.lat.toFixed(5)}, ${a.location.lng.toFixed(5)}` : 'Waiting for their location'}</p>
    <button class="btn" data-do="seen" data-id="${a.id}">I’ve seen it</button><p class="small">Stops the alarm and tells ${esc(a.sender)} that you know.</p></div>`;
  if (html !== alarmShown) el.innerHTML = alarmShown = html;
  if (el.hidden) {
    el.hidden = false;
    $('#app').inert = true;
    if ($('#dialog').open) $('#dialog').close('no');
    stopSirenTest();
    startSiren();
  }
}

function go(screen) {
  ui.screen = screen;
  ui.error = null;
  if (location.pathname !== '/') history.replaceState(null, '', '/');
  render();
}

/** The alert on screen is no longer active: show how it ended. */
async function loadEnded() {
  const id = ui.alertId;
  if (state.incoming.some((a) => a.id === id) || ui.viewed?.id === id) return;
  try {
    const viewed = await get(`/sos/${id}`);
    if (ui.alertId !== id || ui.screen !== 'alert') return;
    if (viewed.mine) return go('sos');
    ui.viewed = viewed;
    render();
  } catch (err) {
    if (err.status === 404 && ui.screen === 'alert') { go('sos'); toast(err.message); }
  }
}

async function openPath(path) {
  const join = /^\/join\/([\w-]+)/.exec(path);
  const alert = /^\/alert\/([\w-]+)/.exec(path);
  if (join) {
    store.set('joinCode', join[1].toUpperCase());
    history.replaceState(null, '', '/');
    if (state) ui.screen = 'group';
  }
  if (alert && state) {
    ui.screen = 'alert';
    ui.alertId = alert[1];
    render();
    await refresh();
  }
  render();
}

// ---- the SOS ---------------------------------------------------------------

function bindSos() {
  const button = $('#sos');
  const wrap = button.parentElement;
  const label = $('#sos-label');
  const hint = $('#hint');
  let countdown;
  const reset = () => {
    clearInterval(countdown);
    wrap.className = 'sos-wrap';
    label.textContent = 'SOS';
    holding = false;
  };
  detachHold = attachHold(button, {
    onStart() {
      holding = true;
      wrap.classList.add('holding');
      navigator.vibrate?.(40);
      let left = 3;
      label.textContent = left;
      hint.textContent = 'Keep holding';
      countdown = setInterval(() => { if (left > 1) { label.textContent = --left; navigator.vibrate?.(40); } }, 1000);
    },
    onArmed() {
      clearInterval(countdown);
      wrap.classList.add('armed');
      label.textContent = 'Let go';
      hint.textContent = 'Let go to send the SOS';
      navigator.vibrate?.(300);
    },
    onCancel() {
      reset();
      hint.textContent = 'Not sent. Hold for the full 3 seconds.';
      render();
    },
    onSend() {
      reset();
      sendSos();
    },
  });
}

function sendSos() {
  // The server decides who gets it: the list on this phone may be out of date.
  pending = { clientId: crypto.randomUUID(), at: Date.now(), location: lastLocation() };
  store.set('pendingSos', pending);
  render();
  deliver();
}

let delivering = false;
let wake = () => {};
/** Tries until the server confirms. The id makes retries harmless. */
async function deliver() {
  if (delivering) return;
  delivering = true;
  // With no position yet, give GPS two seconds. After that the alarm goes out
  // without one, and the location follows.
  if (pending && !pending.location) {
    const location = await getLocation(2000);
    if (pending) { pending.location = location; store.set('pendingSos', pending); }
  }
  for (let wait = 1000; pending; wait = Math.min(wait * 1.5, 8000)) {
    const { clientId } = pending;
    try {
      const next = await post('/sos', { clientId, location: lastLocation() ?? pending.location }, { timeout: 8000, keepalive: true });
      if (pending?.clientId !== clientId) { // cancelled while it was on its way
        if (next.sos) await post(`/sos/${next.sos.id}/safe`);
        break;
      }
      pending = null;
      store.set('pendingSos', null);
      navigator.vibrate?.([80, 80, 80]);
      setState(next);
    } catch (err) {
      if (!pending) break;
      if (err.status === 401 || err.code === 'nobody') {
        pending = null;
        store.set('pendingSos', null);
        toast(err.status === 401 ? 'Not sent: you were signed out. Call 112 or your contacts.' : err.message);
        if (err.status === 401) signedOut(); else refresh();
        break;
      }
      pending.failed = true;
      render();
      await new Promise((resolve) => { wake = resolve; setTimeout(resolve, wait); });
    }
  }
  delivering = false;
  if (pending) deliver();
  else render();
}
window.addEventListener('online', () => { wake(); refresh(); });

// Live location while an SOS is on.
let lastSent = { at: 0, accuracy: Infinity };
async function shareLocation(fix) {
  if (!fix || !state?.sos) return;
  const better = fix.accuracy < lastSent.accuracy * 0.7;
  if (state.sos.location && Date.now() - lastSent.at < (better ? 1000 : 5000)) return;
  const previous = lastSent;
  lastSent = { at: Date.now(), accuracy: fix.accuracy };
  try { await post(`/sos/${state.sos.id}/location`, { location: fix }); } catch { lastSent = previous; }
}
onLocation((fix) => {
  const before = ui.location;
  ui.location = fix ? 'granted' : 'denied';
  if (ui.location !== before) render();
  shareLocation(fix);
});

let wakeLock = null;
async function keepAwake() {
  const want = Boolean(state?.sos) && !document.hidden;
  if (want && (!wakeLock || wakeLock.released)) wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);
  if (!want && wakeLock) { wakeLock.release(); wakeLock = null; }
}

// ---- actions ---------------------------------------------------------------

let sirenTest = null;
function stopSirenTest() {
  if (!sirenTest) return;
  clearTimeout(sirenTest);
  sirenTest = null;
  stopSiren();
}

async function readPush() {
  if (!canPush()) ui.push = 'unsupported';
  else if (Notification.permission === 'denied') ui.push = 'denied';
  else if (Notification.permission !== 'granted') ui.push = 'off';
  else if (state) {
    if (ui.push !== 'on') { ui.push = 'working'; render(); }
    try { setState(await syncPush(state.vapidKey)); ui.push = 'on'; } catch (err) {
      console.error(err);
      if (ui.push !== 'on') ui.push = err instanceof ApiError && err.status === 0 ? 'unknown' : 'off';
    }
  }
  render();
}

async function afterSignIn(next) {
  creds = null;
  ui.screen = store.get('joinCode') || next.invites.length || !next.groups.length ? 'group' : 'sos';
  ui.error = null;
  setState(next);
  connect();
  readPush();
  if (ui.location === 'granted') startLocating();
}

const actions = {
  async install() { await promptInstall(); render(); },
  async push() {
    // Must be the first thing after the tap, or iOS refuses.
    const answer = await Notification.requestPermission();
    if (answer === 'granted') {
      await readPush();
      toast(ui.push === 'on' ? 'Alarms are on.' : 'Alarms could not be turned on. Check your connection and try again.');
    } else readPush();
  },
  async test() { await post('/devices/test'); toast('Test sent. It arrives in a few seconds.'); },
  siren() {
    if (sirenTest) stopSirenTest();
    else { startSiren(); sirenTest = setTimeout(() => { stopSirenTest(); render(); }, 7000); }
    render();
  },
  async location() { startLocating(); await getLocation(15_000); ui.location = await locationPermission(); render(); },
  async share({ code, name }) {
    const url = `${location.origin}/join/${code}`;
    const text = `Join my SOS group "${name}" on Sentry. Install the app and enter the code ${code}.`;
    if (navigator.share) await navigator.share({ title: 'Sentry SOS', text, url }).catch(() => {});
    else { await navigator.clipboard.writeText(`${text} ${url}`); toast('Invitation copied.'); }
  },
  async accept({ id }) { setState(await post(`/groups/${id}/accept`)); toast('You joined the group.'); },
  async decline({ id }) { setState(await post(`/groups/${id}/decline`)); },
  async leave({ id, name }) {
    if (await ask({ title: `Leave ${name}?`, text: 'You will not get their SOS, and they will not get yours.', yes: 'Leave group' })) setState(await post(`/groups/${id}/leave`));
  },
  async remove({ id, user, name }) {
    if (await ask({ title: `Remove ${name}?`, text: 'They stop getting alerts from this group. The group code changes, so the old one no longer works.', yes: 'Remove' })) {
      setState(await post(`/groups/${id}/remove`, { userId: Number(user) }));
    }
  },
  seen({ id }) {
    seenHere.add(id); // silence first, tell the server after
    ui.screen = 'alert';
    ui.alertId = id;
    render();
    (async function tell() {
      try { setState(await post(`/sos/${id}/seen`)); } catch (err) { if (err.status === 0 || err.status >= 500) setTimeout(tell, 3000); }
    })();
  },
  async safe() {
    const { id } = state.sos;
    if (await ask({ title: 'Are you safe?', text: 'This ends the SOS, stops sharing your location and tells everyone you are safe.', yes: 'Yes, I’m safe', no: 'No, keep it on' })) {
      setState(await post(`/sos/${id}/safe`));
      toast('Everyone knows you are safe.');
    }
  },
  async 'cancel-pending'() {
    pending = null;
    store.set('pendingSos', null);
    wake();
    render();
    toast('SOS cancelled.');
  },
  async resend() { await post('/login', creds); toast('A new code is on its way, unless one was sent in the last 30 seconds.'); },
  async logout() {
    if (!(await ask({ title: 'Sign out?', text: 'This phone will no longer get alarms, and you cannot send an SOS from it.', yes: 'Sign out' }))) return;
    await post('/logout');
    await dropPush().catch(() => {});
    signedOut();
  },
  async delete() {
    const password = await ask({ title: 'Delete your account?', text: 'You leave all groups and everything about you is erased. Enter your password to confirm.', yes: 'Delete account', password: true });
    if (password === false) return;
    await post('/account/delete', { password });
    await dropPush().catch(() => {});
    signedOut();
    toast('Your account is deleted.');
  },
};

const forms = {
  async register(f) {
    creds = { email: f.email.trim(), password: f.password };
    await post('/register', { name: f.name, ...creds });
    go('code');
  },
  async login(f) {
    creds = { email: f.email.trim(), password: f.password };
    const res = await post('/login', creds);
    if (res.needsCode) go('code');
    else await afterSignIn(res);
  },
  async code(f) { await afterSignIn(await post('/login', { ...creds, code: f.code })); },
  async forgot(f) { creds = { email: f.email.trim() }; await post('/password/forgot', creds); go('reset'); },
  async reset(f) { await afterSignIn(await post('/password/reset', { email: creds.email, code: f.code, password: f.password })); toast('Password saved.'); },
  async join(f, form) { const next = await post('/groups/join', { code: f['join-code'] }); store.set('joinCode', null); form.reset(); setState(next); toast('You joined the group.'); },
  async create(f, form) { const next = await post('/groups', { name: f['group-name'] }); form.reset(); setState(next); toast('Group created. Now invite people.'); },
  async invite(f, form) {
    const email = f[`invite-${form.dataset.id}`];
    const next = await post(`/groups/${form.dataset.id}/invite`, { email });
    form.reset();
    setState(next);
    toast(`Invitation sent to ${email}.`);
  },
};
const FULL_PAGE = ['register', 'login', 'code', 'forgot', 'reset'];

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-go],[data-do],[data-alert]');
  if (!el) return;
  if (el.dataset.go) return go(el.dataset.go);
  if (el.dataset.alert) return openPath(`/alert/${el.dataset.alert}`);
  try { await actions[el.dataset.do]({ ...el.dataset }); } catch (err) {
    if (err.status === 401) signedOut();
    toast(err.message);
  }
});

document.addEventListener('submit', async (e) => {
  const form = e.target;
  if (!form.dataset.form) return;
  e.preventDefault();
  if (ui.busy) return;
  const values = Object.fromEntries(new FormData(form));
  const full = FULL_PAGE.includes(form.dataset.form);
  ui.busy = true;
  ui.error = null;
  if (full) render();
  try {
    await forms[form.dataset.form](values, form);
  } catch (err) {
    if (full) ui.error = err.message;
    else toast(err.message);
  }
  ui.busy = false;
  render();
});

// ---- start -----------------------------------------------------------------

watchInstall(render);
navigator.serviceWorker?.register('/sw.js', { updateViaCache: 'none' }).catch((err) => console.error('service worker', err));
navigator.serviceWorker?.addEventListener('message', ({ data }) => {
  if (data.type === 'refresh') refresh();
  if (data.type === 'open') openPath(data.path);
});

async function wakeUp() {
  if (document.hidden) return keepAwake();
  await refresh();
  connect();
  keepAwake();
  if (state) readPush();
  ui.location = await locationPermission();
  // Asking here, not when the button is pressed: a permission question would interrupt the hold.
  if (state && ui.location === 'granted') startLocating();
  render();
}
document.addEventListener('visibilitychange', wakeUp);

setInterval(() => {
  if (document.hidden || !state) return;
  if (stream?.readyState !== EventSource.OPEN) { connect(); refresh(); }
  keepAwake();
  render(); // keeps "x seconds ago" true
}, 5000);

if (pending) {
  // The app was closed before an SOS got through. Send it, unless it is old news.
  if (state && Date.now() - pending.at < 15 * 60_000) deliver();
  else { pending = null; store.set('pendingSos', null); }
}
render();
wakeUp().then(() => openPath(location.pathname));
