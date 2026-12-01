// Security: automatic check, firewall (ufw), fail2ban, SSH attacks and open ports.

import { h, icon } from '../dom.js';
import { kpi, card, dataTable, badge, tabs, toast, banner, emptyState, segmented, tiles } from '../widgets.js';
import { BarList, columns } from '../charts.js';
import { num, tShort, tFull, rel, B } from '../fmt.js';
import { readOp, actionDialog, modal, trigger, menu } from '../interact.js';

const DB_PORTS = new Set([3306, 5432, 6379, 27017, 11211, 9200]);
const isLocal = (a) => /^(127\.|::1$|localhost)/.test(a);

export default {
  id: 'security', title: 'Sicherheit', group: 'Zugriff', icon: 'shield', range: false, desc: 'Sicherheits-Check, Firewall, fail2ban, SSH-Angriffe und offene Ports', keywords: 'firewall ufw fail2ban ports ssh angriffe brute force sperren',
  mount(root, ctx) {
    let fw = null; let audit = null; let socks = null; let sshD = null; let pk = null; let certs = null; let hours = 24; let busy = false;
    const K = {};
    const mk = (id, label, color, ic) => { K[id] = kpi({ label, color, span: 3, icon: ic }); return K[id].el; };
    const panes = { check: h('div'), att: h('div'), f2b: h('div'), fw: h('div'), ssh: h('div'), ports: h('div') };
    const t = tabs([{ id: 'check', label: 'Sicherheits-Check' }, { id: 'att', label: 'Angreifer' }, { id: 'f2b', label: 'Sperren' }, { id: 'fw', label: 'Firewall' }, { id: 'ssh', label: 'SSH' }, { id: 'ports', label: 'Offene Ports' }], 'check', (id) => { for (const [k, el] of Object.entries(panes)) el.hidden = k !== id; if (id === 'ssh' && !sshD) loadSsh(); if (id === 'att') loadAtt(); });
    for (const k of ['att', 'fw', 'f2b', 'ssh', 'ports']) panes[k].hidden = true;

    // ------------------------------------------------------------ check
    const checkBox = h('div');
    panes.check.append(card({ title: 'Sicherheits-Check', sub: 'Automatisch aus den echten Einstellungen des Servers abgeleitet. Nichts davon wird verändert.', span: 12 }, checkBox));
    function checks() {
      const out = [];
      const add = (level, title, text) => out.push({ level, title, text });
      if (audit) {
        const s = audit.sshd;
        const rl = s.permitrootlogin;
        const onlyUsers = (s.allowusers || '').split(/\s+/).filter(Boolean);
        const rootNameBlocked = onlyUsers.length && !onlyUsers.some((u) => u === 'root' || u.startsWith('root@'));
        if (rl === 'yes' && rootNameBlocked) add('ok', 'SSH: Benutzer „root“ gesperrt', `Nur ${onlyUsers.join(', ')} darf sich anmelden. Jeder Versuch mit einem anderen Namen sperrt die Adresse sofort.`);
        else if (rl === 'yes') add('warn', 'SSH: Root-Anmeldung erlaubt', 'Root darf sich direkt per SSH anmelden. Besser: nur bestimmte Benutzer erlauben (AllowUsers).');
        else if (rl) add('ok', 'SSH: Root-Anmeldung eingeschränkt', `PermitRootLogin ist „${rl}“.`);
        if (s.passwordauthentication === 'yes') add('warn', 'SSH: Anmeldung mit Passwort möglich', 'Passwörter lassen sich per Brute-Force erraten. Nur Schlüssel (PasswordAuthentication no) ist sicherer. fail2ban mildert das Risiko.');
        else if (s.passwordauthentication) add('ok', s.kbdinteractiveauthentication === 'yes' ? 'SSH: von außen nur Schlüssel oder Einmal-Code' : 'SSH: nur Schlüssel-Anmeldung', s.kbdinteractiveauthentication === 'yes' ? 'Das Passwort gilt nur lokal. Ohne Schlüssel geht es mit einem Einmal-Code aus dem Tab „SSH“.' : 'Passwörter werden für SSH nicht akzeptiert.');
        if (s.permitemptypasswords === 'yes') add('crit', 'SSH: leere Passwörter erlaubt', 'Konten ohne Passwort könnten sich anmelden.');
        add('info', `SSH lauscht auf Port ${s.port || '22'}`, s.allowusers ? `Erlaubte Benutzer: ${s.allowusers}` : 'Keine Benutzerbeschränkung (AllowUsers) gesetzt.');
        if (audit.emptyPasswords.length) add('crit', 'Konten ohne Passwort', audit.emptyPasswords.join(', '));
        if (audit.uid0.length > 1) add('info', 'Mehrere Konten mit Administrator-ID 0', `${audit.uid0.join(', ')} haben die Rechte von root.${rootNameBlocked ? ' Per SSH kommt nur ' + onlyUsers.join(', ') + ' herein.' : ' Prüfe, ob das gewollt ist.'}`);
        add(audit.unattended ? 'ok' : 'warn', audit.unattended ? 'Automatische Sicherheits-Updates sind installiert' : 'Keine automatischen Sicherheits-Updates', audit.unattended ? 'Das Paket unattended-upgrades ist installiert.' : 'Updates werden nur eingespielt, wenn du sie unter „Updates & Pakete“ startest.');
      }
      if (fw) {
        add(fw.ufw.active ? 'ok' : 'crit', fw.ufw.active ? `Firewall aktiv (${fw.ufw.rules.length} Regeln)` : 'Firewall ist ausgeschaltet', fw.ufw.active ? fw.ufw.defaults : 'Ohne Firewall sind alle Ports offen, die ein Dienst öffnet.');
        add(fw.f2b.available ? 'ok' : 'warn', fw.f2b.available ? `fail2ban läuft (${fw.f2b.jails.length} Jails)` : 'fail2ban ist nicht aktiv', fw.f2b.available ? `${fw.f2b.jails.reduce((a, j) => a + j.currentBanned, 0)} Adressen aktuell gesperrt.` : (fw.f2b.error || ''));
      }
      if (socks) {
        const pub = socks.filter((x) => !isLocal(x.local));
        const db = pub.filter((x) => DB_PORTS.has(x.port));
        const allowed = (port) => fw && fw.ufw.active && fw.ufw.rules.some((r) => r.action === 'ALLOW' && new RegExp(`(^|[^0-9])${port}(/|$| )`).test(r.to));
        const open = db.filter((x) => !fw || !fw.ufw.active || allowed(x.port));
        const shielded = db.filter((x) => !open.includes(x));
        const desc = (l) => l.map((x) => `${x.port}/${x.proto} (${(x.procs[0] || {}).name || '?'})`).join(', ');
        if (open.length) add('crit', 'Datenbank-Port öffentlich erreichbar', desc(open));
        if (shielded.length) add('warn', 'Datenbank lauscht auf allen Adressen, die Firewall blockt sie', `${desc(shielded)}: Es gibt keine ufw-Erlaubnis dafür, von außen kommt niemand durch. Sicherer ist, den Dienst nur an 127.0.0.1 zu binden. Das kannst du in den Einstellungen der Datenbank oder der systemd-Socket-Datei ändern.`);
        if (!db.length) add('ok', 'Keine Datenbank-Ports im Internet', 'MariaDB, Redis und PostgreSQL lauschen nur lokal.');
        add('info', `${pub.length} Ports lauschen öffentlich`, 'Siehe Tab „Offene Ports“. Ob sie von außen erreichbar sind, hängt zusätzlich von der Firewall ab.');
      }
      if (pk) {
        const sec = pk.upgradable.filter((p) => p.security).length;
        add(sec ? 'crit' : 'ok', sec ? `${sec} Sicherheits-Updates offen` : 'Keine offenen Sicherheits-Updates', sec ? pk.upgradable.filter((p) => p.security).slice(0, 6).map((p) => p.name).join(', ') : `${pk.upgradable.length} normale Updates verfügbar.`);
        if (pk.reboot) add('warn', 'Neustart nötig', `Für: ${pk.rebootPkgs.join(', ') || 'Kernel-Update'}`);
      }
      if (certs) {
        const soon = certs.certs.filter((c) => c.expires && c.expires - Date.now() < 14 * 86400_000);
        if (soon.length) add('warn', 'Zertifikate laufen bald ab', soon.map((c) => `${c.name} (${c.status})`).join(', '));
        else add('ok', 'Alle Zertifikate sind noch lange gültig', `${certs.certs.length} Zertifikate geprüft.`);
      }
      return out;
    }
    function renderChecks() {
      const list = checks();
      const bad = list.filter((c) => c.level === 'crit').length; const warn = list.filter((c) => c.level === 'warn').length;
      K.c.set({ value: bad ? String(bad) : warn ? String(warn) : 'OK', unit: bad ? 'kritisch' : warn ? 'Hinweise' : '', sub: `${list.filter((c) => c.level === 'ok').length} von ${list.filter((c) => c.level !== 'info').length} Prüfungen bestanden`, level: bad ? 'crit' : warn ? 'warn' : 'ok', color: 'c1' });
      const order = { crit: 0, warn: 1, info: 2, ok: 3 };
      checkBox.replaceChildren(h('div', { class: 'tl' }, ...list.sort((a, b) => order[a.level] - order[b.level]).map((c) => h('div', { class: `ev lv-${c.level === 'info' ? 'info' : c.level}` }, h('span', { class: 'ev-i' }), h('div', null, h('div', { class: 'ev-t' }, c.title), h('div', { class: 'ev-d' }, c.text)), h('div', { class: 'ev-when' }, badge({ ok: 'in Ordnung', warn: 'Hinweis', crit: 'kritisch', info: 'Info' }[c.level], c.level === 'info' ? 'info' : c.level))))));
    }

    // ------------------------------------------------------------ firewall
    const fwBox = h('div', { class: 'grid' });
    panes.fw.append(fwBox);
    function addRule() {
      return actionDialog({
        op: 'fw.ufw-add', args: (v) => ({ action: v.action, port: v.port.trim(), proto: v.proto, from: v.from.trim() || 'any', comment: v.comment.trim() || undefined }), title: 'Firewall-Regel hinzufügen', lead: 'ufw',
        text: 'Regeln wirken sofort. Du kannst SSH (22), HTTP (80) und HTTPS (443) nicht für alle sperren, damit du dich nicht aussperrst.',
        fields: [{ name: 'action', label: 'Aktion', type: 'select', value: 'allow', options: [['allow', 'Erlauben'], ['deny', 'Verwerfen (still)'], ['reject', 'Ablehnen (mit Antwort)'], ['limit', 'Begrenzen (gegen Brute-Force)']] },
          { name: 'port', label: 'Port', type: 'text', placeholder: '8080 oder 6000:6010' }, { name: 'proto', label: 'Protokoll', type: 'select', value: 'tcp', options: [['tcp', 'TCP'], ['udp', 'UDP'], ['any', 'beide']] },
          { name: 'from', label: 'Von Adresse', type: 'text', placeholder: 'leer = von überall, oder IP / Netz wie 203.0.113.0/24' }, { name: 'comment', label: 'Notiz (optional)', type: 'text' }],
        validate: (v) => (/^\d{1,5}(:\d{1,5})?$/.test(v.port.trim()) ? null : 'Bitte einen Port angeben (z. B. 8080).'), okLabel: 'Hinzufügen', success: 'Regel hinzugefügt', after: () => setTimeout(load, 500),
      });
    }
    function renderFw() {
      const u = fw.ufw;
      const rules = dataTable({
        columns: [
          { key: 'n', label: '#', align: 'r' }, { key: 'to', label: 'Ziel (Port/Dienst)', cls: 'tbl-title' },
          { key: 'action', label: 'Aktion', fmt: (v, r) => badge(`${{ ALLOW: 'erlauben', DENY: 'verwerfen', REJECT: 'ablehnen', LIMIT: 'begrenzen' }[v] || v}${r.dir === 'IN' ? '' : ` (${r.dir})`}`, v === 'ALLOW' ? 'ok' : v === 'LIMIT' ? 'info' : 'crit') },
          { key: 'from', label: 'Von' }, { key: 'comment', label: 'Notiz', cls: 'dim wrap' },
          { key: 'act', label: '', sortable: false, cls: 'acts', fmt: (v, r) => h('button', { type: 'button', class: 'btn sm danger', onClick: () => actionDialog({ op: 'fw.ufw-delete', args: { number: r.n, expect: r.raw }, title: 'Firewall-Regel löschen', lead: `${r.to} · ${r.action} · von ${r.from}`, text: 'Die Regel wird sofort entfernt. Löschst du eine Erlaubnis, ist der Dienst dahinter nicht mehr erreichbar.', danger: true, okLabel: 'Löschen', success: 'Regel gelöscht', after: () => setTimeout(load, 500) }) }, 'Löschen') },
        ],
        dense: true, sort: { key: 'n', dir: 'asc' }, pageSize: 100, empty: u.active ? 'Keine Regeln.' : 'Die Firewall ist ausgeschaltet.',
        tools: h('button', { type: 'button', class: 'btn sm primary', onClick: addRule }, icon('plus', 14), 'Regel hinzufügen'),
      });
      rules.setRows(u.rules);
      fwBox.replaceChildren(
        card({ title: 'Firewall (ufw)', sub: u.defaults || '', span: 12, actions: [badge(u.active ? 'aktiv' : 'aus', u.active ? 'ok' : 'crit'), h('button', { type: 'button', class: `btn sm ${u.active ? 'danger' : 'primary'}`, onClick: () => actionDialog({ op: 'fw.ufw-enable', args: { on: !u.active }, title: u.active ? 'Firewall ausschalten' : 'Firewall einschalten', lead: 'ufw', text: u.active ? 'Ohne Firewall ist jeder Port erreichbar, den ein Dienst öffnet. Das sollte nur kurz und mit gutem Grund passieren.' : 'Die Regeln werden aktiv. Stelle sicher, dass SSH (22) und deine Websites (80/443) erlaubt sind.', danger: u.active, okLabel: u.active ? 'Ausschalten' : 'Einschalten', success: u.active ? 'Firewall ausgeschaltet' : 'Firewall eingeschaltet', after: () => setTimeout(load, 600) }) }, u.active ? 'Ausschalten' : 'Einschalten'), h('button', { type: 'button', class: 'btn sm', onClick: showIpt }, 'iptables anzeigen')] }, rules.el),
        card({ title: 'Hinweise', span: 12 }, h('p', { class: 'muted' }, `Protokollierung: ${u.logging || '–'}. iptables: ${fw.iptables.rules} Regeln, Richtlinien ${fw.iptables.policies.join(' · ') || '–'}. Docker trägt seine Port-Freigaben selbst in iptables ein und umgeht dabei ufw: Container-Ports, die mit „-p“ veröffentlicht sind, sind trotz ufw erreichbar, außer sie sind an 127.0.0.1 gebunden.`)));
    }
    async function showIpt() { try { const r = await readOp('fw.iptables'); modal({ title: 'iptables-Regeln', lead: 'iptables -S', wide: true, body: h('pre', { class: 'out tall' }, r.text), buttons: [{ label: 'Schließen' }] }); } catch (e) { toast(e.message, 'crit'); } }

    // ------------------------------------------------------------ fail2ban
    // jails: what triggers a ban and how long it lasts; one table of every banned address with multi-select unban
    const JAIL_TEXT = {
      'sshd-not-benj': 'SSH mit einem anderen Benutzer als benj', sshd: 'SSH: falscher Schlüssel oder Code für benj', 'web-login': 'Falsches Passwort auf console, ssh, keel, skills oder git',
      'web-scanner': 'Suche nach Sicherheitslücken (.env, .git, WordPress, PHP)', recidive: 'Wiederholt gesperrte Adressen', manuell: 'Von Hand hier in der Console gesperrt',
    };
    const MANUAL_JAIL = 'manuell';
    const f2bBox = h('div', { class: 'grid' });
    const jailBox = h('div', { class: 'grid s-12' });
    const unbanBar = h('div', { class: 'bulkbar', 'data-empty': 'true' });
    let banFilterJails = '';
    const banTable = dataTable({
      columns: [
        { key: 'ip', label: 'Adresse', cls: 'tbl-title mono' },
        { key: 'jail', label: 'Gesperrt von', fmt: (v) => h('span', { title: JAIL_TEXT[v] || '' }, v) },
        { key: 'why', label: 'Grund', cls: 'dim wrap', fmt: (v, r) => JAIL_TEXT[r.jail] || '' },
        { key: 'act', label: '', sortable: false, cls: 'acts', fmt: (v, r) => h('button', { type: 'button', class: 'btn sm', onClick: () => unbanMany([r]) }, 'Entsperren') },
      ],
      select: { id: (r) => `${r.jail}|${r.ip}`, onChange: (rows) => renderUnbanBar(rows) },
      search: true, searchPlaceholder: 'Adresse suchen …', dense: true, sort: { key: 'ip', dir: 'asc' }, pageSize: 100, empty: 'Momentan ist keine Adresse gesperrt.',
    });
    function renderUnbanBar(rows) {
      unbanBar.dataset.empty = String(!rows.length);
      unbanBar.replaceChildren(...[
        rows.length ? h('span', null, h('b', null, num(rows.length)), ' ausgewählt') : h('span', { class: 'muted' }, 'Adressen auswählen, um mehrere auf einmal zu entsperren.'),
        h('span', { class: 'grow' }),
        rows.length ? h('button', { type: 'button', class: 'btn sm ghost', onClick: () => banTable.clearSelection() }, 'Auswahl aufheben') : null,
        h('button', { type: 'button', class: 'btn sm primary', disabled: rows.length ? null : '', onClick: () => unbanMany(banTable.selected()) }, `Auswahl entsperren${rows.length ? ` (${num(rows.length)})` : ''}`),
        h('button', { type: 'button', class: 'btn sm', onClick: () => banDialog() }, icon('ban', 14), 'Adresse sperren')].filter(Boolean));
    }
    renderUnbanBar([]);
    panes.f2b.append(f2bBox);
    f2bBox.append(jailBox, card({ title: 'Gesperrte Adressen', sub: 'Gesperrte Adressen erreichen keinen Port und keine Website dieses Servers, auch nicht über Cloudflare.', span: 12 }, unbanBar, banTable.el));
    const dur = (s) => (s >= 604800 && s % 604800 === 0 ? `${s / 604800} ${s === 604800 ? 'Woche' : 'Wochen'}` : s >= 86400 ? `${Math.round(s / 86400)} ${s < 172800 ? 'Tag' : 'Tage'}` : s >= 3600 ? `${Math.round(s / 3600)} Std` : `${Math.round(s / 60)} Min`);
    function renderF2b() {
      const f = fw.f2b;
      if (!f.available) { jailBox.replaceChildren(h('div', { class: 's-12' }, banner('warn', 'fail2ban ist nicht erreichbar', f.error || 'Der Dienst läuft nicht.'))); banTable.setRows([]); return; }
      // one rule list instead of a card per jail: what triggers a ban, how long, how many right now
      const order = ['sshd-not-benj', 'sshd', 'web-login', 'web-scanner', 'recidive', MANUAL_JAIL];
      const js = f.jails.slice().sort((a, b) => (order.indexOf(a.name) + 99) % 99 - (order.indexOf(b.name) + 99) % 99);
      jailBox.replaceChildren(card({ title: 'Regeln', sub: 'Wann eine Adresse gesperrt wird. Eine Sperre gilt für alle Ports und Websites, Angreifer bekommen keine Antwort.', span: 12 },
        h('div', { class: 'rules' }, ...js.map((j) => h('div', { class: 'rule' },
          h('div', { class: 'rule-t' }, h('b', null, JAIL_TEXT[j.name] || j.name), h('small', null, j.name === MANUAL_JAIL ? `Sperre für ${dur(j.bantime)}` : `Ab ${j.maxretry} ${j.maxretry === 1 ? 'Versuch' : 'Versuchen'} in ${dur(j.findtime)} gesperrt für ${dur(j.bantime)}, Wiederholer länger`)),
          badge(`${num(j.currentBanned)} gesperrt`, j.currentBanned ? 'warn' : 'ok'))))));
      const key = f.jails.map((j) => j.name).join(',');
      if (key !== banFilterJails) banFilterJails = key;
      banTable.setRows(f.jails.flatMap((j) => j.banned.map((ip) => ({ ip, jail: j.name }))));
    }
    async function unbanMany(rows) {
      if (!rows.length) return;
      const r = await actionDialog({ op: 'f2b.unban-many', args: { items: rows.map((x) => ({ jail: x.jail, ip: x.ip })) }, title: rows.length === 1 ? `${rows[0].ip} entsperren?` : `${num(rows.length)} Adressen entsperren?`, text: 'Sie können den Server danach sofort wieder erreichen. Greifen sie weiter an, sperrt fail2ban sie erneut.', okLabel: 'Entsperren', success: (x) => `${num(x.unbanned)} entsperrt` });
      if (r) { banTable.clearSelection(); setTimeout(load, 400); }
    }
    function banDialog(ip0 = '') {
      return actionDialog({ op: 'f2b.ban-many', args: (v) => ({ jail: MANUAL_JAIL, ips: v.ip.split(/[\s,;]+/).filter(Boolean) }), title: 'Adressen sperren', text: 'Eine oder mehrere Adressen, getrennt durch Leerzeichen oder Zeilen. Gesperrt für 4 Wochen auf allen Ports und Websites.', fields: [{ name: 'ip', label: 'IP-Adressen', type: 'textarea', value: ip0, placeholder: '203.0.113.7' }], validate: (v) => (v.ip.trim() ? null : 'Bitte mindestens eine Adresse eingeben.'), okLabel: 'Sperren', danger: true, success: banSuccess, after: () => setTimeout(() => { load(); if (attD) loadAtt(); }, 400) });
    }
    const banSuccess = (x) => `${num(x.banned)} gesperrt${x.skipped && x.skipped.length ? `, ${num(x.skipped.length)} übersprungen (eigene oder geschützte Adresse)` : ''}`;

    // ------------------------------------------------------------ attackers: every failing address from SSH and the websites
    let attD = null; let attHours = 24;
    const attBox = h('div');
    const banBar = h('div', { class: 'bulkbar', 'data-empty': 'true' });
    const banable = (r) => !r.banned.length && !r.own && !r.protected;
    const KIND = [['ssh', 'SSH', 'c8'], ['login', 'Web-Login', 'c4'], ['scan', 'Scanner', 'c9']];
    const attTable = dataTable({
      columns: [
        { key: 'ip', label: 'Adresse', cls: 'tbl-title mono' },
        { key: 'count', label: 'Versuche', align: 'r', fmt: (v) => num(v) },
        { key: 'kind', label: 'Art', sortable: false, fmt: (v, r) => h('span', { class: 'kindchips' }, ...KIND.filter(([k]) => r[k]).map(([k, l]) => badge(`${l} ${num(r[k])}`, k === 'ssh' ? 'crit' : k === 'login' ? 'warn' : 'info'))) },
        { key: 'users', label: 'Probierte Benutzer', cls: 'wrap dim', fmt: (v) => v.join(', ') },
        { key: 'last', label: 'Zuletzt', align: 'r', fmt: (v) => rel(v) },
        { key: 'state', label: 'Status', sort: (r) => (r.own ? 0 : r.protected ? 1 : r.banned.length ? 3 : 2), fmt: (v, r) => (r.own ? badge('deine Adresse', 'ok') : r.protected ? badge('geschützt', 'info') : r.banned.length ? badge(`gesperrt (${r.banned.join(', ')})`, 'warn') : badge('offen', 'crit')) },
        { key: 'act', label: '', sortable: false, cls: 'acts', fmt: (v, r) => (banable(r) ? h('button', { type: 'button', class: 'btn sm', onClick: () => banMany([r.ip]) }, icon('ban', 13), 'Sperren') : null) },
      ],
      select: { id: (r) => r.ip, disabled: (r) => !banable(r), onChange: (rows) => renderBanBar(rows) },
      search: true, searchPlaceholder: 'Adresse oder Benutzer suchen …', dense: true, sort: { key: 'last', dir: 'desc' }, pageSize: 50, empty: 'Keine Fehlversuche in diesem Zeitraum.',
      filters: [{ label: 'Nicht gesperrt', fn: (r) => !r.banned.length }, { label: 'Alle', fn: () => true }, { label: 'Gesperrt', fn: (r) => r.banned.length > 0 }],
    });
    function renderBanBar(rows) {
      const open = attD ? attD.list.filter(banable) : [];
      banBar.dataset.empty = String(!rows.length);
      banBar.replaceChildren(...[
        rows.length ? h('span', null, h('b', null, num(rows.length)), ' ausgewählt') : h('span', { class: 'muted' }, open.length ? `${num(open.length)} Adressen mit Fehlversuchen sind noch nicht gesperrt.` : 'Alle angreifenden Adressen sind gesperrt.'),
        h('span', { class: 'grow' }),
        rows.length ? h('button', { type: 'button', class: 'btn sm ghost', onClick: () => attTable.clearSelection() }, 'Auswahl aufheben') : null,
        rows.length ? h('button', { type: 'button', class: 'btn sm danger solid', onClick: () => banMany(attTable.selected().map((r) => r.ip)) }, icon('ban', 14), `Auswahl sperren (${num(rows.length)})`) : null,
        h('button', { type: 'button', class: `btn sm ${rows.length ? '' : 'danger solid'}`, disabled: open.length ? null : '', onClick: () => banMany(open.map((r) => r.ip)) }, `Alle offenen sperren${open.length ? ` (${num(open.length)})` : ''}`)].filter(Boolean));
    }
    async function banMany(ips) {
      if (!ips.length) return;
      const r = await actionDialog({ op: 'f2b.ban-many', args: { jail: MANUAL_JAIL, ips }, title: ips.length === 1 ? `${ips[0]} sperren?` : `${num(ips.length)} Adressen sperren?`, text: 'Gesperrt für 4 Wochen auf allen Ports und Websites, ohne Antwort. Deine eigenen Adressen werden nie gesperrt.', danger: true, okLabel: ips.length === 1 ? 'Sperren' : `${num(ips.length)} sperren`, success: banSuccess });
      if (r) { attTable.clearSelection(); setTimeout(() => { loadAtt(); load(); }, 400); }
    }
    async function loadAtt() {
      if (!attD) attBox.replaceChildren(h('p', { class: 'muted loading' }, 'Lade …'));
      try {
        attD = await readOp('sec.failed', { hours: attHours });
        if (!attBox.contains(attTable.el)) {
          attBox.replaceChildren(card({ title: 'Angreifende Adressen', sub: 'Fehlgeschlagene SSH-Anmeldungen, falsche Passwörter auf den Websites und Suche nach Sicherheitslücken.', span: 12, actions: segmented([[24, '24 Std'], [168, '7 Tage'], [720, '30 Tage']], attHours, (v) => { attHours = v; loadAtt(); }).el }, banBar, attTable.el));
        }
        attTable.setRows(attD.list);
        renderBanBar(attTable.selected());
      } catch (e) { attBox.replaceChildren(h('p', { class: 'err' }, e.message)); }
    }
    panes.att.append(attBox);

    // ------------------------------------------------------------ SSH attacks
    const sshBox = h('div');
    // single-use login code for a laptop without the SSH key
    const codeOut = h('div');
    let codeMin = 10; let codeTimer = 0;
    const codeCard = card({ title: 'Anmelden ohne SSH-Schlüssel', sub: 'Ein Code für genau eine Anmeldung als benj, z. B. von einem fremden Laptop. 3 falsche Eingaben sperren die Adresse.', span: 12,
      actions: [segmented([[10, '10 Min'], [30, '30 Min'], [60, '60 Min']], codeMin, (v) => { codeMin = v; }).el, h('button', { type: 'button', class: 'btn sm primary', onClick: makeCode }, icon('key', 14), 'Code erstellen')] }, codeOut);
    async function makeCode() {
      const r = await actionDialog({ op: 'ssh.code', args: { minutes: codeMin }, title: 'Einmal-Code erstellen?', text: `Der Code gilt ${codeMin} Minuten für eine einzige SSH-Anmeldung als benj. Ein älterer Code wird dadurch ungültig.`, okLabel: 'Erstellen', success: 'Code erstellt' });
      if (!r) return;
      const copy = (txt, b) => navigator.clipboard.writeText(txt).then(() => { b.textContent = 'Kopiert'; setTimeout(() => { b.textContent = 'Kopieren'; }, 1400); }, () => toast('Kopieren ging nicht. Bitte markieren und kopieren.', 'warn'));
      const left = h('span', { class: 'muted' });
      const tick = () => { const s = Math.max(0, Math.round((r.until - Date.now()) / 1000)); left.textContent = s ? `noch ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} gültig` : 'abgelaufen'; if (!s) clearInterval(codeTimer); };
      clearInterval(codeTimer); tick(); codeTimer = setInterval(tick, 1000);
      const b1 = h('button', { type: 'button', class: 'btn sm', onClick: (e) => copy(r.code, e.currentTarget) }, 'Kopieren');
      const b2 = h('button', { type: 'button', class: 'btn sm', onClick: (e) => copy(r.command, e.currentTarget) }, 'Kopieren');
      codeOut.replaceChildren(h('div', { class: 'codebox' }, h('span', { class: 'big', 'aria-label': `Code ${r.code.split('').join(' ')}` }, r.code), b1, left, h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'btn sm ghost', onClick: async () => { const x = await actionDialog({ op: 'ssh.code-off', args: {}, title: 'Code löschen?', text: 'Der Code funktioniert danach nicht mehr.', okLabel: 'Löschen', danger: true, success: 'Code gelöscht' }); if (x) { clearInterval(codeTimer); codeOut.replaceChildren(); } } }, 'Code löschen')),
        h('p', { class: 'muted', style: { marginTop: '10px' } }, 'Auf dem Laptop eingeben und bei „Password:“ den Code eintippen:'), h('div', { class: 'row' }, h('pre', { class: 'out', style: { margin: 0, flex: '1' } }, r.command), b2));
    }
    ctx.own({ destroy: () => clearInterval(codeTimer) });
    panes.ssh.append(h('div', { class: 'grid', style: { marginBottom: '16px' } }, codeCard), sshBox);
    async function loadSsh() {
      sshBox.replaceChildren(h('p', { class: 'muted loading' }, 'Lade …'));
      try { sshD = await readOp('auth.ssh', { hours }); renderSsh(); } catch (e) { sshBox.replaceChildren(h('p', { class: 'err' }, e.message)); }
    }
    function renderSsh() {
      const d = sshD;
      const hourly = new Map(d.hourly.map((x) => [x.t, x.count]));
      const end = Math.floor(Date.now() / 3_600_000) * 3_600_000; const nb = Math.min(d.hours, 72);
      const data = Array.from({ length: nb }, (_, i) => { const tt = end - (nb - 1 - i) * 3_600_000; const dt = new Date(tt); return { label: nb <= 48 ? `${String(dt.getHours()).padStart(2, '0')}:00` : `${dt.getDate()}.${dt.getMonth() + 1}.`, value: hourly.get(tt) || 0, tip: `${tShort(tt)}: ${hourly.get(tt) || 0} Fehlversuche` }; });
      const ipTable = dataTable({
        columns: [{ key: 'ip', label: 'Adresse', cls: 'tbl-title mono' }, { key: 'count', label: 'Fehlversuche', align: 'r', fmt: (v) => num(v) }, { key: 'users', label: 'Probierte Benutzer', cls: 'wrap dim', fmt: (v) => v.join(', ') }, { key: 'last', label: 'Zuletzt', align: 'r', fmt: (v) => rel(v) },
          { key: 'act', label: '', sortable: false, cls: 'acts', fmt: (v, r) => h('button', { type: 'button', class: 'btn sm', onClick: () => banDialog(r.ip) }, icon('ban', 13), 'Sperren') }],
        dense: true, sort: { key: 'count', dir: 'desc' }, pageSize: 20, empty: 'Keine Fehlversuche im Zeitraum.', search: true, searchPlaceholder: 'Adresse suchen …',
      });
      ipTable.setRows(d.ips);
      const ul = h('div'); const bl = new BarList(ul, { fmt: (v) => num(v) });
      bl.update(d.users.slice(0, 10).map((u, i) => ({ id: u.user, label: u.user || '(leer)', value: u.count, color: 'c8' })));
      sshBox.replaceChildren(h('div', { class: 'grid' },
        card({ title: 'Fehlgeschlagene SSH-Anmeldungen', sub: 'Pro Stunde. Aus dem Journal des SSH-Dienstes.', span: 12, actions: segmented([[24, '24 Std'], [168, '7 Tage'], [720, '30 Tage']], hours, (v) => { hours = v; loadSsh(); }).el },
          tiles([{ label: 'Fehlversuche', value: num(d.failed), tone: d.failed > 200 ? 'warn' : '' }, { label: 'Verschiedene Adressen', value: num(d.ips.length) }, { label: 'Erfolgreiche Anmeldungen', value: num(d.accepted.length), tone: 'ok' }]), h('div', { style: { height: '14px' } }), columns(data, { height: 120, color: 'c8', fmt: (v) => num(v) }).el),
        card({ title: 'Häufigste Adressen', span: 8 }, ipTable.el), card({ title: 'Meistprobierte Benutzer', span: 4 }, d.users.length ? ul : h('p', { class: 'muted' }, 'Keine.'))));
    }

    // ------------------------------------------------------------ ports
    const portTable = dataTable({
      columns: [
        { key: 'port', label: 'Port', align: 'r', fmt: (v) => String(v) }, { key: 'proto', label: 'Protokoll', fmt: (v) => v.toUpperCase() }, { key: 'local', label: 'Adresse', cls: 'mono' },
        { key: 'scope', label: 'Erreichbarkeit', sort: (r) => (isLocal(r.local) ? 1 : 0), fmt: (v, r) => (isLocal(r.local) ? badge('nur lokal', 'ok') : DB_PORTS.has(r.port) ? badge('öffentlich · Datenbank!', 'crit') : badge('öffentlich', 'warn')) },
        { key: 'procs', label: 'Programm', cls: 'wrap', sort: (r) => (r.procs[0] ? r.procs[0].name : ''), fmt: (v) => (v.length ? v.map((p) => `${p.name} (${p.pid})`).join(', ') : '–') },
      ],
      search: true, searchPlaceholder: 'Port oder Programm suchen …', dense: true, sort: { key: 'port', dir: 'asc' }, pageSize: 100,
      filters: [{ label: 'Öffentlich', fn: (r) => !isLocal(r.local) }, { label: 'Alle', fn: () => true }, { label: 'Nur lokal', fn: (r) => isLocal(r.local) }],
    });
    panes.ports.append(card({ title: 'Lauschende Ports', sub: '„Öffentlich“ heißt: das Programm nimmt Verbindungen von außen an. Ob sie die Firewall passieren, siehst du unter „Firewall“.', span: 12 }, portTable.el));

    root.append(h('div', { class: 'grid' }, mk('c', 'Sicherheits-Check', 'c1', 'shieldok'), mk('f', 'Firewall', 'c2', 'shield'), mk('b', 'Gesperrte Adressen', 'c4', 'ban'), mk('p', 'Öffentliche Ports', 'c9', 'network'), h('div', { class: 's-12' }, t.el, panes.check, panes.att, panes.f2b, panes.fw, panes.ssh, panes.ports)));
    for (const k of ['check', 'fw', 'f2b']) panes[k].append(h('p', { class: 'muted loading' }, 'Lade …'));

    function render() {
      if (fw) {
        const u = fw.ufw;
        K.f.set({ value: u.active ? 'Aktiv' : 'Aus', sub: u.active ? `${u.rules.length} Regeln · ${u.defaults.split(',')[0] || ''}` : 'keine Filterung durch ufw', level: u.active ? 'ok' : 'crit', color: 'c2' });
        const banned = fw.f2b.available ? fw.f2b.jails.reduce((a, j) => a + j.currentBanned, 0) : 0;
        K.b.set({ value: fw.f2b.available ? String(banned) : '–', unit: fw.f2b.available ? 'gesperrt' : '', sub: fw.f2b.available ? `${fw.f2b.jails.length} Jails · ${fw.f2b.jails.reduce((a, j) => a + j.totalBanned, 0)} Sperren insgesamt` : 'nicht aktiv', level: fw.f2b.available ? 'ok' : 'warn', color: 'c4' });
        for (const p of [panes.fw, panes.f2b]) for (const l of [...p.querySelectorAll(':scope > .loading')]) l.remove();
        renderFw(); renderF2b();
      }
      if (socks) { const pub = socks.filter((x) => !isLocal(x.local)); K.p.set({ value: String(new Set(pub.map((x) => `${x.proto}${x.port}`)).size), sub: `${socks.length} lauschende Sockets insgesamt`, color: 'c9' }); portTable.setRows(socks.map((x) => ({ ...x }))); }
      for (const l of [...panes.check.querySelectorAll(':scope > .loading')]) l.remove();
      renderChecks();
    }
    async function load() {
      if (busy) return; busy = true;
      const res = await Promise.allSettled([readOp('fw.overview'), readOp('sec.audit'), readOp('net.sockets'), readOp('pkg.status'), readOp('certs.list')]);
      if (res[0].status === 'fulfilled') fw = res[0].value;
      if (res[1].status === 'fulfilled') audit = res[1].value;
      if (res[2].status === 'fulfilled') socks = res[2].value.list;
      if (res[3].status === 'fulfilled') pk = res[3].value;
      if (res[4].status === 'fulfilled') certs = res[4].value;
      const bad = res.find((r) => r.status === 'rejected');
      if (bad && !fw) toast(bad.reason.message, 'crit');
      render();
      busy = false;
    }
    ctx.every(() => { if (!document.hidden) load(); }, 60_000);
    load();
    void emptyState; void tFull; void B; void trigger; void menu; void tiles;
  },
};
