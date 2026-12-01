// eezee-radius web UI. Plain JS, no build step.
//
// The server is the source of truth: every view loads from the API and every
// change is saved through it. Nothing is kept in localStorage. User-supplied
// text is only ever inserted with textContent, never innerHTML.

const $ = (sel) => document.querySelector(sel);

/** Tiny element builder: h('td', { class: 'x', onclick }, 'text', childEl) */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// ---- API --------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, body) {
    super(body?.error || `Request failed (${status})`);
    this.status = status;
    this.field = body?.field;
  }
}

async function api(method, url, body) {
  const opts = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (res.status === 401 && url.startsWith('/api/')) {
    showAuth();
    throw new ApiError(401, data);
  }
  if (!res.ok) throw new ApiError(res.status, data);
  if (data?.apply) showApplyResult(data.apply);
  return data;
}

// ---- header: status pill, apply button, banner -------------------------------

function showBanner(kind, title, detail) {
  const banner = $('#banner');
  banner.replaceChildren(
    h(
      'div',
      { class: `banner-inner ${kind}` },
      h('div', { class: 'banner-body' }, h('strong', {}, title), detail ? h('pre', {}, detail) : null),
      h('button', { class: 'banner-close', type: 'button', 'aria-label': 'Dismiss', onclick: () => (banner.hidden = true) }, '×'),
    ),
  );
  banner.hidden = false;
  clearTimeout(showBanner.timer);
  if (kind === 'ok') showBanner.timer = setTimeout(() => (banner.hidden = true), 4000);
}

function showApplyResult(apply) {
  if (apply.ok) {
    showBanner('ok', 'Saved and applied. FreeRADIUS is running the new config.');
  } else {
    const [first, ...rest] = (apply.message || 'Apply failed.').split('\n');
    showBanner('err', `Saved, but not applied: ${first}`, rest.join('\n').trim() || null);
  }
  refreshStatus();
}

async function refreshStatus() {
  const pill = $('#status-pill');
  try {
    const s = await api('GET', '/api/status');
    $('#version').textContent = s.version ? `v${s.version}` : '';
    $('#footer').hidden = false;
    if (s.revision === s.appliedRevision) {
      pill.className = 'pill ok';
      pill.textContent = 'Live';
      pill.title = `FreeRADIUS is running the latest changes (applied ${new Date(s.appliedAt).toLocaleString()}).`;
    } else if (s.lastApply && !s.lastApply.ok) {
      pill.className = 'pill err';
      pill.textContent = 'Not applied';
      pill.title = 'The last apply failed. FreeRADIUS is still running the previous config.';
    } else {
      pill.className = 'pill pending';
      pill.textContent = 'Not applied';
      pill.title = 'There are saved changes that FreeRADIUS is not running yet. Click Apply.';
    }
  } catch {
    pill.className = 'pill err';
    pill.textContent = 'Unknown';
  }
}

async function applyNow() {
  const btn = $('#apply-btn');
  btn.disabled = true;
  btn.textContent = 'Applying…';
  try {
    await api('POST', '/api/apply', {});
  } catch (err) {
    showBanner('err', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Apply';
  }
}

// ---- dialog forms ------------------------------------------------------------

/**
 * Open a modal form. `fields` builds the inputs; `onSubmit(form)` saves and
 * may throw ApiError, whose message (and field highlight) is shown inline.
 */
function openForm({ title, fields, submitLabel = 'Save', onSubmit }) {
  const dialog = $('#dialog');
  const error = h('div', { class: 'form-error', hidden: true });
  const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, submitLabel);
  const form = h(
    'form',
    { method: 'dialog', novalidate: true },
    h('h2', {}, title),
    error,
    fields,
    h(
      'div',
      { class: 'form-actions' },
      h('button', { class: 'btn', type: 'button', onclick: () => dialog.close() }, 'Cancel'),
      submit,
    ),
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    form.querySelectorAll('.invalid').forEach((el) => el.classList.remove('invalid'));
    error.hidden = true;
    submit.disabled = true;
    submit.textContent = 'Saving…';
    try {
      await onSubmit(form);
      dialog.close();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      const input = err.field && form.elements[err.field];
      if (input) {
        input.classList.add('invalid');
        input.focus();
      }
    } finally {
      submit.disabled = false;
      submit.textContent = submitLabel;
    }
  });
  dialog.replaceChildren(form);
  dialog.showModal();
  form.querySelector('input, select')?.focus();
}

function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);
}

function confirmDelete(message, onConfirm) {
  openForm({
    title: 'Are you sure?',
    fields: h('p', {}, message),
    submitLabel: 'Delete',
    onSubmit: onConfirm,
  });
}

function emptyState(message, actionLabel, action) {
  return h(
    'div',
    { class: 'empty' },
    h('p', {}, message),
    actionLabel ? h('button', { class: 'btn btn-primary', type: 'button', onclick: action }, actionLabel) : null,
  );
}

function pageHead(title, actionLabel, action) {
  return h(
    'div',
    { class: 'page-head' },
    h('h1', {}, title),
    actionLabel ? h('button', { class: 'btn btn-primary', type: 'button', onclick: action }, actionLabel) : null,
  );
}

// ---- Devices ---------------------------------------------------------------

const isPrivateMac = (mac) => /^.[26ae]/i.test(mac ?? '');

/** A name from UniFi (can be anything) fitted to eezee-radius's name rules; '' if none. */
const cleanName = (value) =>
  (value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .trim()
    .slice(0, 64);

/**
 * Add/edit device dialog. `prefill` ({ mac, name, vlanId }) pre-fills a new
 * device, e.g. one picked from the Logs page. Re-renders the page when saved.
 */
function openDeviceForm({ device, vlans, prefill = {} }) {
  const firstNonGuest = vlans.find((v) => !v.isGuest);
  const selectedVlan = device?.vlanId ?? prefill.vlanId ?? firstNonGuest?.id ?? vlans[0]?.id;
  const macValue = device?.mac ?? prefill.mac ?? '';
  const mac = h('input', { type: 'text', name: 'mac', value: macValue, placeholder: 'aa:bb:cc:dd:ee:ff', autocomplete: 'off', spellcheck: 'false' });
  const name = h('input', { type: 'text', name: 'name', value: device?.name ?? prefill.name ?? '', placeholder: 'Living room TV', maxlength: '64' });
  const vlan = h(
    'select',
    { name: 'vlanId' },
    vlans.map((v) => h('option', { value: v.id, selected: v.id === selectedVlan }, `${v.id} · ${v.name}${v.isGuest ? ' (guest)' : ''}`)),
  );
  const privateWarning = h(
    'div',
    { class: 'notice warn small', hidden: !isPrivateMac(macValue) },
    h('strong', {}, 'This is a private MAC address. '),
    'It works as long as the device keeps it fixed for this network. If the device rotates it, it drops back to the guest VLAN. ',
    h('a', { href: '#', onclick: (e) => { e.preventDefault(); showPrivateMacHelp(); } }, 'How to keep it fixed'),
  );
  mac.addEventListener('input', () => (privateWarning.hidden = !isPrivateMac(mac.value.trim())));
  openForm({
    title: device ? 'Edit device' : prefill.mac ? 'Register device' : 'Add device',
    fields: [
      field('Name', name),
      field('MAC address', mac, 'Any format: aa:bb:cc:dd:ee:ff, AA-BB-CC-DD-EE-FF or aabb.ccdd.eeff. Turn off "private/random MAC" for this network on the device, or the address will change.'),
      privateWarning,
      field('VLAN', vlan, device || prefill.mac ? 'The device moves to this VLAN the next time it connects: toggle its Wi-Fi off and on.' : null),
    ],
    submitLabel: device ? 'Save' : 'Save and apply',
    onSubmit: async () => {
      const body = { name: name.value, mac: mac.value, vlanId: Number(vlan.value) };
      if (device) await api('PUT', `/api/devices/${device.id}`, body);
      else await api('POST', '/api/devices', body);
      render();
    },
  });
}

/** Where and when an unregistered device was last seen, for one line of text. */
function seenWhere(d) {
  return [
    d.ssid ? `on “${d.ssid}”` : null,
    d.apName ? `via ${d.apName}` : d.srcIp ? `via ${d.srcIp}` : null,
    `last seen ${timeAgo(d.lastSeen)}`,
    d.count > 1 ? `${d.count} connections` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "Seen on Wi-Fi, not registered" card for the Devices page. Updates itself. */
function unregisteredCard(vlans) {
  const box = h('div');
  let showAll = false;
  let latest = null;
  const LIMIT = 5;

  const paint = () => {
    const list = latest?.devices ?? [];
    if (!latest?.available || list.length === 0) return box.replaceChildren();
    const shown = showAll ? list : list.slice(0, LIMIT);
    box.replaceChildren(
      h(
        'div',
        { class: 'card unregistered' },
        h('div', { class: 'card-head' }, h('h2', {}, 'Seen on Wi-Fi, not registered'), h('span', { class: 'muted small' }, `${list.length} device${list.length === 1 ? '' : 's'} on the guest VLAN`)),
        h(
          'table',
          {},
          h(
            'tbody',
            {},
            shown.map((d) =>
              h(
                'tr',
                {},
                h('td', {}, h('span', { class: 'mono' }, d.mac), d.randomMac ? privateTag() : null, h('div', { class: 'muted small' }, seenWhere(d))),
                h('td', { class: 'actions' }, h('button', { class: 'btn btn-small btn-primary', type: 'button', onclick: () => openDeviceForm({ vlans, prefill: { mac: d.mac } }) }, 'Assign VLAN')),
              ),
            ),
          ),
        ),
        list.length > LIMIT
          ? h('div', { class: 'card-foot' }, h('button', { class: 'btn btn-small btn-quiet', type: 'button', onclick: () => { showAll = !showAll; paint(); } }, showAll ? 'Show fewer' : `Show all ${list.length}`))
          : null,
      ),
    );
  };

  const load = async () => {
    try {
      latest = await api('GET', '/api/devices/unregistered');
      paint();
    } catch {
      // Not worth interrupting the page for; the next poll tries again.
    }
  };
  load();
  // New devices show up within seconds of trying to join Wi-Fi.
  setPageTimer(load, 5000);
  return box;
}

async function devicesView() {
  const [devices, vlans] = await Promise.all([api('GET', '/api/devices'), api('GET', '/api/vlans')]);
  const vlanLabel = (id) => {
    const v = vlans.find((x) => x.id === id);
    return v ? `${v.id} · ${v.name}` : String(id);
  };
  const guest = vlans.find((v) => v.isGuest);

  const edit = (device) => openDeviceForm({ device, vlans });

  if (vlans.length === 0) {
    return [
      pageHead('Devices'),
      h('div', { class: 'card' }, emptyState('Before adding devices, create at least one VLAN. The first one you add becomes the guest VLAN for unknown devices.', 'Go to VLANs', () => (location.hash = '#/vlans'))),
    ];
  }

  return [
    pageHead('Devices', 'Add device', () => edit()),
    h('p', { class: 'lede' }, `Known devices get their VLAN. Anything not listed here goes to the guest VLAN (${guest ? vlanLabel(guest.id) : 'none set'}).`),
    unregisteredCard(vlans),
    (() => {
      const count = devices.filter((d) => isPrivateMac(d.mac)).length;
      if (!count) return null;
      return h(
        'div',
        { class: 'notice warn' },
        h('strong', {}, `${count} registered device${count === 1 ? ' uses a' : 's use'} private MAC address${count === 1 ? '' : 'es'}. `),
        `${count === 1 ? 'It stays' : 'They stay'} on the right VLAN only while the device keeps the address fixed for this network. `,
        h('a', { href: '#', onclick: (e) => { e.preventDefault(); showPrivateMacHelp(); } }, 'How to keep it fixed'),
      );
    })(),
    h(
      'div',
      { class: 'card' },
      devices.length === 0
        ? emptyState('No devices yet.', 'Add your first device', () => edit())
        : h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'MAC address'), h('th', {}, 'VLAN'), h('th', {}))),
            h(
              'tbody',
              {},
              devices.map((d) =>
                h(
                  'tr',
                  {},
                  h('td', {}, d.name),
                  h('td', {}, h('span', { class: 'mono' }, d.mac), isPrivateMac(d.mac) ? privateTag() : null),
                  h('td', {}, vlanLabel(d.vlanId)),
                  h(
                    'td',
                    { class: 'actions' },
                    h('button', { class: 'btn btn-small btn-quiet', type: 'button', onclick: () => edit(d) }, 'Edit'),
                    h('button', { class: 'btn btn-small btn-quiet btn-danger', type: 'button', onclick: () => confirmDelete(`Delete "${d.name}" (${d.mac})? It will be treated as a guest the next time it connects.`, async () => { await api('DELETE', `/api/devices/${d.id}`); render(); }) }, 'Delete'),
                  ),
                ),
              ),
            ),
          ),
    ),
  ];
}

// ---- VLANs -------------------------------------------------------------------

async function vlansView() {
  const vlans = await api('GET', '/api/vlans');

  const edit = (vlan) => {
    const id = h('input', { type: 'number', name: 'id', min: '1', max: '4094', value: vlan?.id ?? '', placeholder: '30' });
    const name = h('input', { type: 'text', name: 'name', value: vlan?.name ?? '', placeholder: 'IoT', maxlength: '64' });
    const guest = h('input', { type: 'checkbox', name: 'isGuest', checked: vlan ? vlan.isGuest : vlans.length === 0, disabled: vlan?.isGuest || vlans.length === 0 });
    openForm({
      title: vlan ? `Edit VLAN ${vlan.id}` : 'Add VLAN',
      fields: [
        field('VLAN ID', id, 'The 802.1Q VLAN number (1–4094), as configured on your router and switches.'),
        field('Name', name),
        h('label', { class: 'check field' }, guest, vlans.length === 0 ? 'Guest VLAN (your first VLAN is always the guest VLAN)' : 'Guest VLAN: unknown devices go here'),
      ],
      onSubmit: async () => {
        const body = { id: id.value === '' ? null : Number(id.value), name: name.value };
        if (guest.checked && !guest.disabled) body.isGuest = true;
        if (vlan) await api('PUT', `/api/vlans/${vlan.id}`, body);
        else await api('POST', '/api/vlans', body);
        render();
      },
    });
  };

  const makeGuest = async (vlan) => {
    try {
      await api('PUT', `/api/vlans/${vlan.id}`, { isGuest: true });
    } catch (err) {
      showBanner('err', err.message);
    }
    render();
  };

  return [
    pageHead('VLANs', 'Add VLAN', () => edit()),
    h('p', { class: 'lede' }, 'The VLANs your router and switches already have. Exactly one is the Guest VLAN: any device that isn’t on the Devices page is put there.'),
    h(
      'div',
      { class: 'card' },
      vlans.length === 0
        ? emptyState('No VLANs yet. Start with your guest VLAN.', 'Add guest VLAN', () => edit())
        : h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'ID'), h('th', {}, 'Name'), h('th', {}, 'Devices'), h('th', {}, 'Guest'), h('th', {}))),
            h(
              'tbody',
              {},
              vlans.map((v) =>
                h(
                  'tr',
                  {},
                  h('td', { class: 'mono' }, v.id),
                  h('td', {}, v.name),
                  h('td', { class: 'muted' }, v.deviceCount),
                  h(
                    'td',
                    {},
                    h('input', { type: 'radio', name: 'guest', checked: v.isGuest, 'aria-label': `Make VLAN ${v.id} the guest VLAN`, onchange: () => makeGuest(v) }),
                  ),
                  h(
                    'td',
                    { class: 'actions' },
                    h('button', { class: 'btn btn-small btn-quiet', type: 'button', onclick: () => edit(v) }, 'Edit'),
                    h(
                      'button',
                      {
                        class: 'btn btn-small btn-quiet btn-danger',
                        type: 'button',
                        disabled: v.isGuest || v.deviceCount > 0,
                        title: v.isGuest ? 'The guest VLAN can’t be deleted. Make another VLAN the guest first.' : v.deviceCount > 0 ? 'Move this VLAN’s devices first.' : null,
                        onclick: () => confirmDelete(`Delete VLAN ${v.id} (${v.name})?`, async () => { await api('DELETE', `/api/vlans/${v.id}`); render(); }),
                      },
                      'Delete',
                    ),
                  ),
                ),
              ),
            ),
          ),
    ),
  ];
}

// ---- Access points -----------------------------------------------------------

function generateSecret() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function secretCell(secret) {
  const text = h('span', { class: 'mono' }, '••••••••');
  let shown = false;
  const toggle = h('button', { class: 'btn btn-small btn-quiet', type: 'button' }, 'Show');
  toggle.addEventListener('click', () => {
    shown = !shown;
    text.textContent = shown ? secret : '••••••••';
    toggle.textContent = shown ? 'Hide' : 'Show';
  });
  return h('span', { class: 'secret' }, text, toggle);
}

async function apsView() {
  const clients = await api('GET', '/api/clients');

  const edit = (client) => {
    const name = h('input', { type: 'text', name: 'name', value: client?.name ?? '', placeholder: 'Living room AP', maxlength: '64' });
    const ipaddr = h('input', { type: 'text', name: 'ipaddr', value: client?.ipaddr ?? '', placeholder: '192.168.1.10 or 192.168.1.0/24', autocomplete: 'off', spellcheck: 'false' });
    const secret = h('input', { type: 'text', name: 'secret', value: client?.secret ?? generateSecret(), autocomplete: 'off', spellcheck: 'false' });
    openForm({
      title: client ? 'Edit access point' : 'Add access point',
      fields: [
        field('Name', name),
        field('IP address or subnet', ipaddr, 'The address the AP sends RADIUS requests from. Use a subnet to cover several APs that share a secret.'),
        field(
          'Shared secret',
          h('div', { class: 'row' }, secret, h('button', { class: 'btn', type: 'button', onclick: () => (secret.value = generateSecret()) }, 'Generate')),
          '8–64 characters, no spaces, quotes or backslashes. Enter the same secret on the AP.',
        ),
      ],
      onSubmit: async () => {
        const body = { name: name.value, ipaddr: ipaddr.value, secret: secret.value };
        if (client) await api('PUT', `/api/clients/${client.id}`, body);
        else await api('POST', '/api/clients', body);
        render();
      },
    });
  };

  // The address the browser used is usually also what the APs should use,
  // unless the UI was opened on the server itself.
  const host = location.hostname;
  const isLocal = host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');
  const server = isLocal ? 'the LAN IP address of the machine running eezee-radius' : host;

  return [
    pageHead('Access Points', 'Add access point', () => edit()),
    h('p', { class: 'lede' }, 'Access points and switches allowed to ask this server which VLAN a device belongs on. Requests from anywhere else are ignored.'),
    h(
      'div',
      { class: 'card' },
      clients.length === 0
        ? emptyState('No access points yet.', 'Add your first access point', () => edit())
        : h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'IP / subnet'), h('th', { class: 'hide-sm' }, 'Shared secret'), h('th', {}))),
            h(
              'tbody',
              {},
              clients.map((c) =>
                h(
                  'tr',
                  {},
                  h('td', {}, c.name),
                  h('td', { class: 'mono' }, c.ipaddr),
                  h('td', { class: 'hide-sm' }, secretCell(c.secret)),
                  h(
                    'td',
                    { class: 'actions' },
                    h('button', { class: 'btn btn-small btn-quiet', type: 'button', onclick: () => edit(c) }, 'Edit'),
                    h('button', { class: 'btn btn-small btn-quiet btn-danger', type: 'button', onclick: () => confirmDelete(`Delete "${c.name}"? FreeRADIUS will stop answering requests from ${c.ipaddr}.`, async () => { await api('DELETE', `/api/clients/${c.id}`); render(); }) }, 'Delete'),
                  ),
                ),
              ),
            ),
          ),
    ),
    h(
      'div',
      { class: 'card card-pad howto' },
      h('h2', {}, 'How to configure your access point'),
      h('p', { class: 'muted' }, 'On each AP or SSID, turn on RADIUS MAC authentication with dynamic VLAN assignment and point it at this server:'),
      h(
        'dl',
        {},
        h('dt', {}, 'RADIUS server'),
        h('dd', { class: isLocal ? null : 'mono' }, server),
        h('dt', {}, 'Auth port'),
        h('dd', { class: 'mono' }, '1812 (UDP)'),
        h('dt', {}, 'Shared secret'),
        h('dd', {}, 'the secret you set above for that AP'),
      ),
      h(
        'ol',
        {},
        h('li', {}, h('strong', {}, 'UniFi: '), 'add a RADIUS profile with this server, port 1812 and the secret, and enable RADIUS-assigned VLANs for wireless. Then turn on "RADIUS MAC Authentication" on the WiFi network and pick that profile. Any MAC format works.'),
        h('li', {}, h('strong', {}, 'OpenWrt / hostapd: '), 'set macaddr_acl=2, the auth_server_* settings and dynamic_vlan. See docs/ap-setup.md in the repo for an example.'),
        h('li', {}, 'Every VLAN you use must already exist on your router and be tagged on the switch port the AP is plugged into.'),
        h('li', {}, 'Devices pick up a VLAN change the next time they reconnect to Wi-Fi.'),
      ),
    ),
  ];
}

// ---- login / first-run setup ----------------------------------------------------

function authView(setupRequired) {
  const username = h('input', { type: 'text', name: 'username', autocomplete: 'username', value: setupRequired ? 'admin' : '' });
  const password = h('input', { type: 'password', name: 'password', autocomplete: setupRequired ? 'new-password' : 'current-password' });
  const confirm = setupRequired ? h('input', { type: 'password', name: 'confirm', autocomplete: 'new-password' }) : null;
  const error = h('div', { class: 'form-error', hidden: true });
  const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, setupRequired ? 'Create admin account' : 'Log in');

  const form = h(
    'form',
    { class: 'card auth-card', novalidate: true },
    h('h1', {}, setupRequired ? 'Welcome to eezee-radius' : 'Log in'),
    h('p', {}, setupRequired ? 'Create the admin account. You’ll use it to log in from now on.' : 'eezee-radius admin'),
    error,
    field('Username', username),
    field('Password', password, setupRequired ? 'At least 8 characters.' : null),
    confirm ? field('Confirm password', confirm) : null,
    h('div', { class: 'form-actions' }, submit),
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.hidden = true;
    if (confirm && confirm.value !== password.value) {
      error.textContent = 'Passwords don’t match.';
      error.hidden = false;
      return;
    }
    submit.disabled = true;
    try {
      await api('POST', setupRequired ? '/setup' : '/login', { username: username.value, password: password.value });
      if (!location.hash || location.hash === '#/login') location.hash = '#/devices';
      start();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      password.value = '';
      password.focus();
    } finally {
      submit.disabled = false;
    }
  });

  setTimeout(() => (setupRequired ? password : username).focus());
  return h('div', { class: 'auth-wrap' }, form);
}

async function showAuth() {
  const session = await fetch('/session', { credentials: 'same-origin' }).then((r) => r.json());
  clearInterval(pageTimer);
  $('#header').hidden = true;
  $('#banner').hidden = true;
  $('#footer').hidden = true;
  if ($('#dialog').open) $('#dialog').close();
  $('#main').replaceChildren(authView(session.setupRequired));
}

// ---- UniFi: connection settings ------------------------------------------------------

const CONTROLLER_LABEL = { unifios: 'UniFi OS console', classic: 'UniFi Network Application' };

/** The result of the last connection test, as a coloured status box. */
function unifiStatusBox(settings, save) {
  const t = settings.lastTest;
  if (!t) return null;
  if (t.ok) {
    const site = t.sites.find((s) => s.name === settings.site);
    return h(
      'div',
      { class: 'notice ok' },
      h('strong', {}, 'Connected. '),
      `${CONTROLLER_LABEL[t.controllerType] ?? 'UniFi controller'}, site “${site?.desc ?? settings.site}”.`,
      t.siteFound ? null : h('div', {}, `Site “${settings.site}” wasn’t found. Pick one of the sites below and save again.`),
    );
  }
  if (t.code === 'cert_untrusted' || t.code === 'cert_changed') {
    const c = t.cert;
    return h(
      'div',
      { class: `notice ${t.code === 'cert_changed' ? 'err' : 'warn'}` },
      h('strong', {}, t.code === 'cert_changed' ? 'The certificate has changed. ' : 'Trust this certificate? '),
      t.error,
      h(
        'dl',
        { class: 'cert' },
        h('dt', {}, 'SHA-256 fingerprint'),
        h('dd', { class: 'mono' }, c.fingerprint),
        h('dt', {}, 'Issued to'),
        h('dd', {}, c.subject ?? '—'),
        h('dt', {}, 'Issued by'),
        h('dd', {}, c.issuer ?? '—'),
        h('dt', {}, 'Expires'),
        h('dd', {}, c.validTo ?? '—'),
      ),
      h(
        'p',
        { class: 'small' },
        'To check it, open the controller in your browser, click the padlock or “Not secure” label, view the certificate, and compare its SHA-256 fingerprint with the one above.',
      ),
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => save({ fingerprint: c.fingerprint }) }, 'Trust this certificate'),
    );
  }
  return h('div', { class: 'notice err' }, h('strong', {}, 'Couldn’t connect. '), t.error);
}

async function unifiSettingsView() {
  const settings = await api('GET', '/api/unifi');
  const sites = settings.lastTest?.sites ?? [];

  const url = h('input', { type: 'text', name: 'url', value: settings.url ?? '', placeholder: 'https://192.168.1.1', autocomplete: 'off', spellcheck: 'false' });
  const username = h('input', { type: 'text', name: 'username', value: settings.username ?? '', autocomplete: 'off', spellcheck: 'false' });
  const password = h('input', {
    type: 'password',
    name: 'password',
    autocomplete: 'new-password',
    placeholder: settings.hasPassword ? 'Saved. Leave blank to keep it.' : '',
  });
  const site =
    sites.length > 0
      ? h('select', { name: 'site' }, sites.map((s) => h('option', { value: s.name, selected: s.name === settings.site }, `${s.desc} (${s.name})`)))
      : h('input', { type: 'text', name: 'site', value: settings.site ?? 'default', spellcheck: 'false' });

  const error = h('div', { class: 'form-error', hidden: true });
  const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save and test');

  const save = async (extra = {}) => {
    error.hidden = true;
    submit.disabled = true;
    submit.textContent = 'Connecting…';
    try {
      await api('PUT', '/api/unifi', {
        url: url.value,
        username: username.value,
        password: password.value || undefined,
        site: site.value,
        ...extra,
      });
      render();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      submit.disabled = false;
      submit.textContent = 'Save and test';
    }
  };

  const form = h(
    'form',
    { class: 'card card-pad', novalidate: true },
    h('h2', {}, 'Controller'),
    error,
    field('Controller address', url, 'Your UniFi console (UDM, UCG, Cloud Key…) or Network Application, e.g. https://192.168.1.1 or https://unifi.lan:8443'),
    field('Username', username, 'A local UniFi account. Ubiquiti cloud accounts with 2FA can’t sign in through the API. A “View Only” admin is enough.'),
    field('Password', password),
    field('Site', site, sites.length ? null : 'Leave as “default” unless your controller manages several sites. After a successful test you can pick from a list.'),
    h(
      'div',
      { class: 'form-actions' },
      settings.configured
        ? h('button', { class: 'btn btn-quiet btn-danger', type: 'button', onclick: () => confirmDelete('Disconnect from UniFi? The saved address and login are removed. Devices and VLANs are not affected.', async () => { await api('DELETE', '/api/unifi'); render(); }) }, 'Disconnect')
        : null,
      submit,
    ),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    save();
  });

  return [
    pageHead('UniFi'),
    unifiTabs('settings'),
    h('p', { class: 'lede' }, 'Connect eezee-radius to your UniFi controller. It only reads from UniFi and never changes its settings.'),
    settings.configured ? unifiStatusBox(settings, save) : null,
    form,
  ];
}

// ---- UniFi: shared bits ---------------------------------------------------------------

const UNIFI_TABS = [
  ['clients', 'Clients'],
  ['check', 'VLAN check'],
  ['settings', 'Settings'],
];

function unifiTabs(active) {
  return h(
    'nav',
    { class: 'tabs' },
    UNIFI_TABS.map(([key, label]) => h('a', { href: `#/unifi/${key}`, class: key === active ? 'active' : null }, label)),
  );
}

function timeAgo(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

const PRIVATE_MAC_HINT =
  'Private (randomized) MAC address. That’s fine if the device keeps the same address for this network, but if it rotates the address, the device drops back to the guest VLAN. Set it to “Fixed” or “Off” for this network on the device. Click for how.';

// Per-platform steps. Wording follows each OS's own settings labels.
const PRIVATE_MAC_STEPS = [
  ['iPhone / iPad (iOS 18+)', 'Settings → Wi-Fi → tap ⓘ next to the network → Rotate Wi-Fi Address: Off (or Private Wi-Fi Address: Fixed / Off). On iOS 17 and earlier, turn off “Private Wi-Fi Address”.'],
  ['Android', 'Settings → Network & internet → Internet → tap ⚙ next to the network → Privacy → Use device MAC. (“Use randomized MAC” also works on most phones, as long as it isn’t set to change every time it connects.)'],
  ['Mac (macOS 15+)', 'System Settings → Wi-Fi → Details next to the network → Private Wi-Fi address: Fixed or Off. Avoid “Rotating”.'],
  ['Windows 11', 'Settings → Network & internet → Wi-Fi → the network’s properties → Random hardware addresses: Off. Avoid “Change daily”.'],
  ['Game consoles, TVs, smart-home devices', 'These almost always use their real MAC, so there’s usually nothing to change.'],
];

/** Explain private MACs and how to stop them changing, in a dialog. */
function showPrivateMacHelp() {
  const dialog = $('#dialog');
  // Opened from inside another dialog (e.g. the device form): come back to it after.
  const previous = dialog.open ? [...dialog.childNodes] : null;
  const close = () => {
    if (previous) dialog.replaceChildren(...previous);
    else dialog.close();
  };
  dialog.replaceChildren(
    h(
      'div',
      { class: 'help' },
      h('h2', {}, 'Private MAC addresses'),
      h(
        'p',
        {},
        'Phones, tablets and laptops can show each Wi-Fi network a made-up (“private”) MAC address instead of their real one. You can tell because the second character is 2, 6, A or E.',
      ),
      h(
        'p',
        {},
        'eezee-radius recognises devices by MAC address. A private address that stays the same for your network works fine: register it like any other. But if the device ',
        h('strong', {}, 'rotates'),
        ' it (some do every few weeks, or each time they reconnect), it will look like a new device and end up on the guest VLAN again.',
      ),
      h('p', {}, 'To keep a device on its VLAN, set its private address to “Fixed” or turn it off for your network:'),
      h('dl', { class: 'help-steps' }, PRIVATE_MAC_STEPS.flatMap(([os, steps]) => [h('dt', {}, os), h('dd', {}, steps)])),
      h('p', { class: 'muted small' }, 'After changing it, the device reconnects with its new address. It appears under “Seen on Wi-Fi, not registered” on the Devices page, where you can register it.'),
      h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-primary', type: 'button', onclick: close }, previous ? 'Back' : 'Got it')),
    ),
  );
  if (!dialog.open) dialog.showModal();
}

/** The small “private” tag next to a MAC. Click it for the help dialog. */
function privateTag() {
  return h('button', { class: 'tag tag-button', type: 'button', title: PRIVATE_MAC_HINT, onclick: showPrivateMacHelp }, 'private');
}

/** The UniFi page shell when UniFi isn't connected or can't be reached. */
async function unifiGate(tab) {
  const settings = await api('GET', '/api/unifi');
  if (settings.configured) return null;
  return [
    pageHead('UniFi'),
    unifiTabs(tab),
    h('div', { class: 'card' }, emptyState('Connect eezee-radius to your UniFi controller to see the devices it knows about.', 'Connect to UniFi', () => (location.hash = '#/unifi/settings'))),
  ];
}

function unifiErrorView(tab, err) {
  if (err.status === 401) throw err;
  return [
    pageHead('UniFi'),
    unifiTabs(tab),
    h(
      'div',
      { class: 'notice err' },
      h('strong', {}, 'Couldn’t read from UniFi. '),
      err.message,
      h('div', {}, h('button', { class: 'btn', type: 'button', onclick: render }, 'Retry'), ' ', h('a', { href: '#/unifi/settings' }, 'Check the connection settings')),
    ),
  ];
}

// ---- UniFi: clients → assign VLANs ------------------------------------------------------

async function unifiClientsView() {
  const gate = await unifiGate('clients');
  if (gate) return gate;

  let data, vlans;
  try {
    [data, vlans] = await Promise.all([api('GET', '/api/unifi/clients'), api('GET', '/api/vlans')]);
  } catch (err) {
    return unifiErrorView('clients', err);
  }

  const pending = new Map(); // mac -> vlanId (number) or null (unregister)
  let query = '';
  let show = 'all';

  const displayName = (c) => c.registered?.name ?? c.name ?? c.hostname ?? c.vendor ?? c.mac;
  // Names from UniFi can be anything; fit them to eezee-radius's rules.
  const safeName = (c) => cleanName(displayName(c)) || c.mac;

  const tbody = h('tbody');
  const saveBar = h('div', { class: 'save-bar', hidden: true });
  const counts = h('span', { class: 'muted' });

  const matches = (c) => {
    if (show === 'online' && !c.online) return false;
    if (show === 'unregistered' && c.registered) return false;
    if (!query) return true;
    const q = query.toLowerCase();
    return [c.name, c.hostname, c.vendor, c.mac, c.ip, c.registered?.name].some((v) => v && v.toLowerCase().includes(q));
  };

  const vlanSelect = (c) => {
    const current = c.registered ? String(c.registered.vlanId) : '';
    const value = pending.has(c.mac) ? (pending.get(c.mac) === null ? '' : String(pending.get(c.mac))) : current;
    const select = h(
      'select',
      { 'aria-label': `VLAN for ${displayName(c)}`, disabled: vlans.length === 0 },
      h('option', { value: '', selected: value === '' }, 'Not registered (guest)'),
      vlans.map((v) => h('option', { value: String(v.id), selected: value === String(v.id) }, `${v.id} · ${v.name}${v.isGuest ? ' (guest)' : ''}`)),
    );
    select.addEventListener('change', () => {
      if (select.value === current) pending.delete(c.mac);
      else pending.set(c.mac, select.value === '' ? null : Number(select.value));
      renderRows();
    });
    return select;
  };

  const row = (c) =>
    h(
      'tr',
      { class: pending.has(c.mac) ? 'changed' : null },
      h(
        'td',
        {},
        h('div', {}, displayName(c)),
        h(
          'div',
          { class: 'muted small' },
          [c.vendor, c.hostname && c.hostname !== displayName(c) ? c.hostname : null, c.registered && c.registered.name !== (c.name ?? c.hostname) ? 'registered' : null]
            .filter(Boolean)
            .join(' · '),
        ),
      ),
      h('td', {}, h('span', { class: 'mono' }, c.mac), c.randomMac ? privateTag() : null),
      h(
        'td',
        { class: 'hide-sm' },
        c.online
          ? [h('span', { class: 'dot online', 'aria-hidden': 'true' }), c.wired ? 'Wired' : (c.ssid ?? 'Wi-Fi'), c.ip ? h('div', { class: 'muted small mono' }, c.ip) : null]
          : h('span', { class: 'muted' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), `Offline · ${timeAgo(c.lastSeen)}`),
      ),
      h('td', {}, vlanSelect(c)),
    );

  function renderRows() {
    const visible = data.clients.filter(matches);
    tbody.replaceChildren(
      ...(visible.length
        ? visible.map(row)
        : [h('tr', {}, h('td', { colspan: '4', class: 'empty' }, data.clients.length ? 'No clients match.' : 'UniFi doesn’t know any clients on this site yet.'))]),
    );
    const online = data.clients.filter((c) => c.online).length;
    const unregistered = data.clients.filter((c) => !c.registered).length;
    counts.textContent = `${data.clients.length} clients · ${online} online · ${unregistered} not registered · updated ${new Date(data.fetchedAt).toLocaleTimeString()}`;

    saveBar.hidden = pending.size === 0;
    saveBar.replaceChildren(
      h('span', {}, `${pending.size} unsaved change${pending.size === 1 ? '' : 's'}`),
      h(
        'span',
        { class: 'save-bar-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => { pending.clear(); renderRows(); } }, 'Discard'),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: save }, 'Save and apply'),
      ),
    );
  }

  async function save(e) {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Saving…';
    const byMac = new Map(data.clients.map((c) => [c.mac, c]));
    try {
      await api('POST', '/api/devices/bulk', {
        devices: [...pending].map(([mac, vlanId]) => ({ mac, vlanId, name: safeName(byMac.get(mac)) })),
      });
      render();
    } catch (err) {
      showBanner('err', err.message);
      btn.disabled = false;
      btn.textContent = 'Save and apply';
    }
  }

  const search = h('input', { type: 'text', placeholder: 'Search name, MAC, vendor, IP…', 'aria-label': 'Search clients' });
  search.addEventListener('input', () => {
    query = search.value.trim();
    renderRows();
  });
  const filter = h(
    'select',
    { 'aria-label': 'Filter clients' },
    h('option', { value: 'all' }, 'All clients'),
    h('option', { value: 'online' }, 'Online now'),
    h('option', { value: 'unregistered' }, 'Not registered'),
  );
  filter.addEventListener('change', () => {
    show = filter.value;
    renderRows();
  });

  renderRows();

  return [
    pageHead('UniFi'),
    unifiTabs('clients'),
    h('p', { class: 'lede' }, 'Every device your UniFi controller knows about. Pick a VLAN to register a device; leave it as “Not registered” and it goes to the guest VLAN.'),
    vlans.length === 0 ? h('div', { class: 'notice warn' }, 'Add your VLANs on the ', h('a', { href: '#/vlans' }, 'VLANs page'), ' before assigning devices.') : null,
    h(
      'div',
      { class: 'toolbar' },
      search,
      filter,
      h('button', { class: 'btn', type: 'button', onclick: () => (pending.size === 0 || confirm('Discard unsaved changes?')) && render() }, 'Refresh'),
    ),
    h('div', { class: 'toolbar-meta' }, counts),
    h(
      'div',
      { class: 'card' },
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Device'), h('th', {}, 'MAC address'), h('th', { class: 'hide-sm' }, 'Connection'), h('th', {}, 'VLAN'))), tbody),
    ),
    saveBar,
  ];
}

// ---- UniFi: VLAN check ----------------------------------------------------------------

const CHECK_STATUS = {
  ok: ['ok', 'Correct'],
  wrong: ['err', 'Wrong VLAN'],
  reconnect: ['pending', 'Needs reconnect'],
  unknown: ['muted', 'Unknown'],
};

async function unifiCheckView() {
  const gate = await unifiGate('check');
  if (gate) return gate;
  let data;
  try {
    data = await api('GET', '/api/unifi/vlan-check');
  } catch (err) {
    return unifiErrorView('check', err);
  }

  const vlans = await api('GET', '/api/vlans');
  const macAuth = data.wlans.filter((w) => w.macAuth);
  const vlanLabel = (v) => (v ? `${v.vlan}${v.name ? ` · ${v.name}` : ''}` : '—');
  const ACTUAL_SOURCE = { client: 'reported by UniFi', network: 'from the client’s network', subnet: 'from the client’s IP address' };

  const tile = (status, count) => {
    const [cls, label] = CHECK_STATUS[status];
    return h('div', { class: `tile ${count && status !== 'ok' ? cls : ''}` }, h('div', { class: 'tile-num' }, count), h('div', { class: 'tile-label' }, label));
  };

  const row = (c) => {
    const [cls, label] = CHECK_STATUS[c.status];
    return h(
      'tr',
      {},
      h(
        'td',
        {},
        h('div', {}, c.name ?? c.mac),
        h('div', { class: 'muted small' }, [c.registered ? null : 'not registered', c.vendor, c.ip].filter(Boolean).join(' · ')),
      ),
      h('td', { class: 'hide-sm' }, h('span', { class: 'mono' }, c.mac), c.randomMac ? privateTag() : null),
      h('td', {}, vlanLabel(c.expected), c.expected ? h('div', { class: 'muted small' }, c.expected.source === 'guest' ? 'guest (not registered)' : 'registered') : null),
      h('td', {}, vlanLabel(c.actual), c.actual.source ? h('div', { class: 'muted small' }, ACTUAL_SOURCE[c.actual.source]) : null),
      h(
        'td',
        {},
        h('span', { class: `pill ${cls}` }, label),
        c.reason ? h('div', { class: 'muted small reason' }, c.reason) : null,
        !c.registered && vlans.length
          ? h('div', {}, h('button', { class: 'btn btn-small', type: 'button', onclick: () => openDeviceForm({ vlans, prefill: { mac: c.mac, name: cleanName(c.name) } }) }, 'Assign VLAN'))
          : null,
      ),
    );
  };

  return [
    pageHead('UniFi'),
    unifiTabs('check'),
    h(
      'p',
      { class: 'lede' },
      'Devices connected right now to Wi-Fi networks that use eezee-radius, and whether they’re on the VLAN eezee-radius gives them. Unregistered devices should be on the guest VLAN.',
    ),
    data.configLive
      ? null
      : h('div', { class: 'notice warn' }, h('strong', {}, 'You have saved changes that aren’t live yet. '), 'FreeRADIUS is still running the previous config, so some devices may show as wrong. Press Apply in the header.'),
    macAuth.length === 0
      ? h(
          'div',
          { class: 'notice warn' },
          h('strong', {}, 'No Wi-Fi network in UniFi uses RADIUS MAC authentication yet. '),
          'Turn on “RADIUS MAC Authentication” for your network in UniFi and point it at eezee-radius (see docs/ap-setup.md in the repo).',
        )
      : h('p', { class: 'muted small' }, `Checking Wi-Fi networks: ${macAuth.map((w) => w.name).join(', ')}. ${data.skipped} other online client${data.skipped === 1 ? '' : 's'} (wired, or on other networks) aren’t affected by eezee-radius.`),
    h('div', { class: 'tiles' }, tile('ok', data.summary.ok), tile('wrong', data.summary.wrong), tile('reconnect', data.summary.reconnect), tile('unknown', data.summary.unknown)),
    h(
      'div',
      { class: 'toolbar-meta' },
      h('span', { class: 'muted' }, `Updated ${new Date(data.fetchedAt).toLocaleTimeString()}${data.appliedAt ? ` · config applied ${timeAgo(data.appliedAt)}` : ''} · `),
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); render(); } }, 'Refresh'),
    ),
    h(
      'div',
      { class: 'card' },
      data.clients.length === 0
        ? emptyState(macAuth.length ? 'No devices are connected to those networks right now.' : 'Nothing to check yet.')
        : h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Device'), h('th', { class: 'hide-sm' }, 'MAC address'), h('th', {}, 'Should be on'), h('th', {}, 'Is on'), h('th', {}, 'Status'))),
            h('tbody', {}, data.clients.map(row)),
          ),
    ),
    data.summary.reconnect
      ? h('p', { class: 'muted small' }, 'Devices pick up a VLAN change when they reconnect: toggle Wi-Fi on the device, or use “Reconnect” on the client in the UniFi app.')
      : null,
  ];
}

// ---- Logs ---------------------------------------------------------------------------

const LOG_LEVEL = { ok: ['ok', 'OK'], info: ['muted', 'Info'], warn: ['pending', 'Check'], error: ['err', 'Problem'] };

function logTime(iso) {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString() : d.toLocaleString();
}

async function logsView() {
  let [data, vlans, devices] = await Promise.all([api('GET', '/api/logs'), api('GET', '/api/vlans'), api('GET', '/api/devices')]);
  let filter = 'all';
  const macKey = (mac) => (mac ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  let query = '';

  const hintsBox = h('div');
  const tbody = h('tbody');
  const meta = h('span', { class: 'muted' });

  const matches = (e) => {
    if (filter === 'problems' && !(e.level === 'warn' || e.level === 'error')) return false;
    if (filter === 'radius' && e.source !== 'radius') return false;
    if (filter === 'app' && e.source !== 'app') return false;
    if (!query) return true;
    const q = query.toLowerCase();
    return [e.title, e.hint, e.mac, e.srcIp, e.apName, e.deviceName, e.ssid, e.nasId, e.userName].some((v) => v && String(v).toLowerCase().includes(q));
  };

  const details = (e) => {
    if (e.source !== 'radius') return null;
    const parts = [];
    if (e.mac) parts.push(`MAC ${e.mac}`);
    else if (e.callingStationId) parts.push(`Calling-Station-Id “${e.callingStationId}”`);
    if (e.srcIp) parts.push(`from ${e.apName ? `${e.apName} (${e.srcIp})` : e.srcIp}`);
    if (e.ssid) parts.push(`SSID “${e.ssid}”`);
    if (e.nasId) parts.push(`AP ${e.nasId}`);
    if (!parts.length) return null;
    return h('div', { class: 'muted small mono-ish' }, parts.join(' · '), e.mac && isPrivateMac(e.mac) ? privateTag() : null);
  };

  // Wi-Fi requests carrying a MAC get a button: register it, or change its VLAN.
  const deviceAction = (e) => {
    if (e.source !== 'radius' || !e.mac || e.eap || !['accept', 'reject'].includes(e.kind) || vlans.length === 0) return null;
    const device = devices.find((d) => macKey(d.mac) === macKey(e.mac));
    return device
      ? h('button', { class: 'btn btn-small btn-quiet', type: 'button', onclick: () => openDeviceForm({ device, vlans }) }, 'Change VLAN')
      : h('button', { class: 'btn btn-small', type: 'button', onclick: () => openDeviceForm({ vlans, prefill: { mac: e.mac } }) }, 'Assign VLAN');
  };

  const row = (e) => {
    const [cls, label] = LOG_LEVEL[e.level] ?? LOG_LEVEL.info;
    return h(
      'tr',
      {},
      h('td', { class: 'nowrap muted small' }, logTime(e.time)),
      h('td', {}, h('span', { class: `pill ${cls}` }, label)),
      h('td', { class: 'hide-sm muted small' }, e.source === 'radius' ? 'RADIUS' : 'App'),
      h('td', {}, h('div', {}, e.title ?? e.kind), details(e), e.hint ? h('div', { class: 'muted small reason-wide' }, e.hint) : null),
      h('td', { class: 'actions' }, deviceAction(e)),
    );
  };

  function paint() {
    hintsBox.replaceChildren(
      ...(data.radiusAvailable
        ? data.hints.map((hint) => h('div', { class: `notice ${hint.level === 'error' ? 'err' : 'warn'}` }, hint.text))
        : [h('div', { class: 'notice warn' }, 'RADIUS logs aren’t available: the app is running without FreeRADIUS (dry-run mode). Only app events are shown.')]),
    );
    const visible = data.events.filter(matches);
    tbody.replaceChildren(
      ...(visible.length ? visible.map(row) : [h('tr', {}, h('td', { colspan: '5', class: 'empty' }, data.events.length ? 'Nothing matches.' : 'No events yet.'))]),
    );
    meta.textContent = `${data.lastRequestAt ? `Last Wi-Fi request ${timeAgo(data.lastRequestAt)}` : 'No Wi-Fi requests yet'} · updated ${new Date(data.fetchedAt).toLocaleTimeString()}`;
  }

  async function refresh() {
    try {
      [data, devices] = await Promise.all([api('GET', '/api/logs'), api('GET', '/api/devices')]);
      paint();
    } catch (err) {
      if (err.status !== 401) meta.textContent = `Couldn’t refresh: ${err.message}`;
    }
  }

  const search = h('input', { type: 'text', placeholder: 'Search MAC, IP, device, AP…', 'aria-label': 'Search logs' });
  search.addEventListener('input', () => {
    query = search.value.trim();
    paint();
  });
  const select = h(
    'select',
    { 'aria-label': 'Filter logs' },
    h('option', { value: 'all' }, 'Everything'),
    h('option', { value: 'problems' }, 'Problems only'),
    h('option', { value: 'radius' }, 'Wi-Fi requests (RADIUS)'),
    h('option', { value: 'app' }, 'App events'),
  );
  select.addEventListener('change', () => {
    filter = select.value;
    paint();
  });
  const auto = h('input', { type: 'checkbox', checked: true });
  setPageTimer(() => auto.checked && refresh(), 5000);

  paint();
  return [
    pageHead('Logs'),
    h(
      'p',
      { class: 'lede' },
      'What FreeRADIUS saw when devices tried to join Wi-Fi, and what eezee-radius did. Try connecting a device and watch for its line here; each entry explains what it means.',
    ),
    hintsBox,
    h('div', { class: 'toolbar' }, search, select, h('label', { class: 'check' }, auto, 'Auto-refresh'), h('button', { class: 'btn', type: 'button', onclick: refresh }, 'Refresh')),
    h('div', { class: 'toolbar-meta' }, meta),
    h(
      'div',
      { class: 'card' },
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Time'), h('th', {}, ''), h('th', { class: 'hide-sm' }, 'Source'), h('th', {}, 'Event'), h('th', {}))), tbody),
    ),
  ];
}

// A page can run one repeating timer (e.g. auto-refresh); it stops when you
// navigate away.
let pageTimer = null;
function setPageTimer(fn, ms) {
  clearInterval(pageTimer);
  pageTimer = setInterval(fn, ms);
}

// ---- router ------------------------------------------------------------------

const routes = {
  devices: devicesView,
  vlans: vlansView,
  aps: apsView,
  logs: logsView,
  unifi: unifiClientsView,
  'unifi/clients': unifiClientsView,
  'unifi/check': unifiCheckView,
  'unifi/settings': unifiSettingsView,
};

async function render() {
  const route = location.hash.replace(/^#\//, '') || 'devices';
  const view = routes[route] ?? devicesView;
  const section = route.split('/')[0];
  clearInterval(pageTimer);
  document.querySelectorAll('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === section));
  try {
    const content = await view();
    $('#main').replaceChildren(...content.flat().filter((c) => c !== null && c !== undefined && c !== false));
  } catch (err) {
    if (err.status === 401) return; // showAuth() already took over
    $('#main').replaceChildren(h('div', { class: 'card' }, emptyState(`Couldn’t load this page: ${err.message}`, 'Retry', render)));
  }
}

async function start() {
  const session = await fetch('/session', { credentials: 'same-origin' }).then((r) => r.json());
  if (!session.authenticated) return showAuth();
  $('#header').hidden = false;
  await render();
  refreshStatus();
}

$('#apply-btn').addEventListener('click', applyNow);
$('#logout-btn').addEventListener('click', async () => {
  await api('POST', '/logout', {});
  showAuth();
});
window.addEventListener('hashchange', () => {
  if (!$('#header').hidden) render();
});

start();
