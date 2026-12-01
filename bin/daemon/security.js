'use strict';
// Firewall (ufw), fail2ban, SSH login activity.

const fs = require('fs');
const { run, clip, fail, isIp, isCidr, int } = require('./core');

const PROTECTED_PORTS = new Set([22, 80, 443]);

async function ufwStatus() {
  const r = await run('ufw', ['status', 'numbered'], { timeout: 15_000 });
  const v = await run('ufw', ['status', 'verbose'], { timeout: 15_000 });
  const text = r.out;
  const active = /Status:\s+active/i.test(text);
  const rules = [];
  for (const l of text.split('\n')) {
    const m = /^\[\s*(\d+)\]\s+(.+?)\s{2,}(ALLOW|DENY|REJECT|LIMIT)(?: (IN|OUT|FWD))?\s+(.+?)\s*$/.exec(l);
    if (m) rules.push({ n: +m[1], to: m[2].trim(), action: m[3], dir: m[4] || 'IN', from: m[5].replace(/\s+#.*$/, '').trim(), comment: (/#\s*(.*)$/.exec(l) || [])[1] || '', raw: l.trim() });
  }
  const defaults = (/Default:\s*(.*)/.exec(v.out) || [])[1] || '';
  const logging = (/Logging:\s*(.*)/.exec(v.out) || [])[1] || '';
  return { active, rules, defaults, logging, error: r.code !== 0 ? (r.err || r.out).trim().slice(0, 200) : '' };
}

async function f2b() {
  const st = await run('fail2ban-client', ['status'], { timeout: 15_000 });
  if (st.code !== 0) return { available: false, error: (st.err || st.out).trim().slice(0, 200), jails: [] };
  const names = ((/Jail list:\s*(.*)/.exec(st.out) || [])[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const jails = [];
  for (const n of names) {
    const r = await run('fail2ban-client', ['status', n], { timeout: 15_000 });
    const g = (re) => (re.exec(r.out) || [])[1];
    const cfg = await Promise.all(['maxretry', 'findtime', 'bantime'].map((k) => run('fail2ban-client', ['get', n, k], { timeout: 10_000 }).then((x) => +x.out.trim() || 0)));
    jails.push({
      maxretry: cfg[0], findtime: cfg[1], bantime: cfg[2],
      name: n, currentFailed: +g(/Currently failed:\s*(\d+)/) || 0, totalFailed: +g(/Total failed:\s*(\d+)/) || 0, currentBanned: +g(/Currently banned:\s*(\d+)/) || 0, totalBanned: +g(/Total banned:\s*(\d+)/) || 0,
      banned: (g(/Banned IP list:\s*(.*)/) || '').split(/\s+/).filter(Boolean), file: (g(/File list:\s*(.*)/) || '').trim(),
    });
  }
  return { available: true, jails };
}

const JAIL_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_BULK = 2000;

/** addresses fail2ban never bans (its ignoreip list): loopback, this server, Cloudflare edges */
async function ignoredNets() {
  const r = await run('fail2ban-client', ['get', 'sshd', 'ignoreip'], { timeout: 10_000 });
  return r.out.split('\n').map((l) => l.replace(/^[\s|`-]+/, '').trim()).filter((x) => x && (isIp(x) || isCidr(x)));
}
function inNet(ip, cidr) {
  if (!cidr.includes('/')) return ip === cidr;
  const [base, bits] = cidr.split('/');
  const v6 = base.includes(':');
  if (v6 !== ip.includes(':')) return false;
  const toBig = (a) => {
    if (!v6) return a.split('.').reduce((n, o) => (n << 8n) + BigInt(+o), 0n);
    const [l, r = ''] = a.split('::'); const L = l ? l.split(':') : []; const R = r ? r.split(':') : [];
    const all = a.includes('::') ? [...L, ...Array(8 - L.length - R.length).fill('0'), ...R] : L;
    return all.reduce((n, h) => (n << 16n) + BigInt(parseInt(h || '0', 16)), 0n);
  };
  const size = v6 ? 128n : 32n; const b = BigInt(+bits);
  if (b === 0n) return true;
  const mask = ((1n << b) - 1n) << (size - b);
  try { return (toBig(ip) & mask) === (toBig(base) & mask); } catch { return false; }
}
/** IPs that logged in successfully over SSH in the last 30 days: the owner's own addresses */
async function ownIps() {
  const r = await run('journalctl', ['-u', 'ssh', '--since', '-30d', '--no-pager', '-o', 'cat', '-g', 'Accepted '], { timeout: 30_000, max: 16 << 20 });
  const s = new Set();
  for (const l of r.out.split('\n')) { const m = /Accepted \S+ for \S+ from (\S+)/.exec(l); if (m && isIp(m[1])) s.add(m[1]); }
  return s;
}

// Web failures, same rules as the fail2ban filters web-login and web-scanner (/var/log/nginx/f2b.log)
const WEB_LOGIN = [
  /^"POST console\.benjaminberger\.at \/auth\/(?:login|setup)\S*" (?:401|429)$/, /^"POST ssh\.benjaminberger\.at \/api\/(?:login|setup)\S*" (?:401|429)$/,
  /^"POST keel\.benjaminberger\.at \/api\/login\S*" (?:401|429)$/, /^"POST skills\.benjaminberger\.at \/api\/login\S*" (?:401|429)$/,
  /^"POST git\.benjaminberger\.at \/user\/(?:login|two_factor)(?:\?\S*)?" (?:200|429)$/,
];
const WEB_SCAN = [
  /^"(?:GET|POST|HEAD|PUT) \S+ \/+(?:\.env[^/ "]*|\.git\/|\.aws\/|\.ssh\/|\.DS_Store|wp-(?:admin|login|content|includes|config)\S*|xmlrpc\.php|phpmyadmin\S*|pma\/|cgi-bin\/|php-cgi\S*|vendor\/phpunit|boaform|HNAP1|actuator\/|config\.php\S*|_profiler|server-status|\.vscode\/|backup\.(?:zip|sql|tar\S*)|dump\.sql)/,
  /^"(?:GET|POST|HEAD|PUT) (?!mail\.|autodiscover\.|autoconfig\.|git\.)\S+ \/+[^/ "?]+\.php(?:\?\S*)?" /,
];
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
function webTime(s) { // 01/Dec/2026:11:00:00 +0100
  const m = /^(\d+)\/(\w{3})\/(\d{4}):(\d+):(\d+):(\d+) ([+-])(\d\d)(\d\d)$/.exec(s);
  if (!m) return 0;
  const off = (m[7] === '-' ? -1 : 1) * (+m[8] * 60 + +m[9]) * 60_000;
  return Date.UTC(+m[3], MONTHS[m[2]], +m[1], +m[4], +m[5], +m[6]) - off;
}

const ops = {
  async 'fw.overview'() {
    const ufw = await ufwStatus();
    const [ipt, nft] = await Promise.all([run('iptables', ['-S'], { timeout: 10_000 }), run('nft', ['list', 'tables'], { timeout: 10_000 })]);
    const policies = ipt.out.split('\n').filter((l) => l.startsWith('-P ')).map((l) => l.slice(3));
    return { ufw, iptables: { rules: ipt.out.split('\n').filter((l) => l.startsWith('-A ')).length, policies }, nft: nft.out.split('\n').filter(Boolean), f2b: await f2b() };
  },

  async 'fw.iptables'() {
    const r = await run('iptables', ['-S'], { timeout: 10_000 });
    return { text: clip(r.out + r.err, 200_000) };
  },

  async 'fw.ufw-add'({ action, port, proto, from, comment }) {
    if (!['allow', 'deny', 'reject', 'limit'].includes(action)) throw fail('Ungültige Aktion.');
    const prt = String(port || '');
    if (!/^\d{1,5}(:\d{1,5})?$/.test(prt)) throw fail('Ungültiger Port (z. B. 8080 oder 6000:6010).');
    const [a, b] = prt.split(':').map(Number);
    int(a, 1, 65535, 'Der Port'); if (b !== undefined) int(b, a, 65535, 'Der Port');
    if (b !== undefined && b - a > 5000) throw fail('Der Portbereich ist zu groß.');
    if (!['tcp', 'udp', 'any'].includes(proto || 'any')) throw fail('Ungültiges Protokoll.');
    if (from && from !== 'any' && !isCidr(from)) throw fail('Ungültige Quelladresse (IP oder CIDR).');
    const closing = action !== 'allow';
    if (closing && (!from || from === 'any') && [...PROTECTED_PORTS].some((p) => p >= a && p <= (b ?? a))) throw fail('Zugriffe auf SSH (22), HTTP (80) und HTTPS (443) lassen sich hier nicht für alle sperren. Das würde dich aussperren.');
    const args = [action];
    args.push('from', from && from !== 'any' ? from : 'any', 'to', 'any', 'port', prt);
    if (proto && proto !== 'any') args.push('proto', proto);
    if (comment) { if (typeof comment !== 'string' || comment.length > 60 || /[^\w .,:@äöüÄÖÜß-]/.test(comment)) throw fail('Ungültiger Kommentar.'); args.push('comment', comment); }
    const r = await run('ufw', args, { timeout: 30_000 });
    if (r.code !== 0) throw fail(`ufw: ${(r.err || r.out).trim().slice(0, 300)}`);
    return { text: r.out.trim() };
  },

  async 'fw.ufw-delete'({ number, expect }) {
    int(number, 1, 2000, 'Die Regelnummer');
    const cur = (await ufwStatus()).rules.find((r) => r.n === number);
    if (!cur) throw fail('Diese Regel existiert nicht mehr. Liste neu laden.');
    if (typeof expect === 'string' && expect && expect !== cur.raw) throw fail('Die Regelnummern haben sich geändert. Liste neu laden.');
    const r = await run('ufw', ['--force', 'delete', String(number)], { timeout: 30_000 });
    if (r.code !== 0) throw fail(`ufw: ${(r.err || r.out).trim().slice(0, 300)}`);
    return { text: r.out.trim() };
  },

  async 'fw.ufw-enable'({ on }) {
    const r = await run('ufw', ['--force', on ? 'enable' : 'disable'], { timeout: 30_000 });
    if (r.code !== 0) throw fail(`ufw: ${(r.err || r.out).trim().slice(0, 300)}`);
    return { on: !!on };
  },

  async 'f2b.ban'({ jail, ip }) {
    if (typeof jail !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(jail)) throw fail('Ungültiger Jail-Name.');
    if (!isIp(ip)) throw fail('Ungültige IP-Adresse.');
    const r = await run('fail2ban-client', ['set', jail, 'banip', ip], { timeout: 20_000 });
    if (r.code !== 0) throw fail(`fail2ban: ${(r.err || r.out).trim().slice(0, 300)}`);
    return { jail, ip };
  },
  async 'f2b.unban'({ jail, ip }) {
    if (typeof jail !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(jail)) throw fail('Ungültiger Jail-Name.');
    if (!isIp(ip)) throw fail('Ungültige IP-Adresse.');
    const r = await run('fail2ban-client', ['set', jail, 'unbanip', ip], { timeout: 20_000 });
    if (r.code !== 0) throw fail(`fail2ban: ${(r.err || r.out).trim().slice(0, 300)}`);
    return { jail, ip };
  },

  /** every address with failed logins or exploit scans (SSH + websites), with ban state; the owner's own addresses are marked */
  async 'sec.failed'({ hours }) {
    const h = int(hours || 24, 1, 720, 'Der Zeitraum');
    const since = Date.now() - h * 3_600_000;
    const by = new Map();
    const hit = (ip, kind, ts, user) => {
      if (!isIp(ip)) return;
      const e = by.get(ip) || { ip, ssh: 0, login: 0, scan: 0, users: new Set(), last: 0 };
      e[kind]++; e.last = Math.max(e.last, ts); if (user !== undefined) e.users.add(user); by.set(ip, e);
    };
    const [j, own, ign, f] = await Promise.all([
      run('journalctl', ['-u', 'ssh', '--since', `-${h}h`, '--no-pager', '-o', 'short-unix', '-g', 'Failed|Invalid user|not allowed because'], { timeout: 40_000, max: 64 << 20 }),
      ownIps(), ignoredNets(), f2b(),
    ]);
    for (const line of j.out.split('\n')) {
      const t = /^(\d+)\.\d+\s/.exec(line); if (!t) continue;
      const m = /Failed (?:password|publickey|keyboard-interactive\/pam) for (?!invalid user )(\S+) from (\S+)/.exec(line) || /Invalid user (\S*) from (\S+)/.exec(line) || /User (\S+) from (\S+) not allowed because/.exec(line);
      if (m) hit(m[2], 'ssh', +t[1] * 1000, m[1]);
    }
    for (const file of ['/var/log/nginx/f2b.log.1', '/var/log/nginx/f2b.log']) {
      let txt = ''; try { txt = fs.readFileSync(file, 'utf8'); } catch { continue; }
      for (const line of txt.split('\n')) {
        const m = /^(\S+) \[([^\]]+)\] (".*)$/.exec(line); if (!m) continue;
        const ts = webTime(m[2]); if (ts < since) continue;
        if (WEB_LOGIN.some((re) => re.test(m[3]))) hit(m[1], 'login', ts);
        else if (WEB_SCAN.some((re) => re.test(m[3]))) hit(m[1], 'scan', ts);
      }
    }
    const bannedIn = new Map();
    for (const jl of f.jails || []) for (const ip of jl.banned) bannedIn.set(ip, [...(bannedIn.get(ip) || []), jl.name]);
    const list = [...by.values()].map((e) => ({
      ip: e.ip, ssh: e.ssh, login: e.login, scan: e.scan, count: e.ssh + e.login + e.scan, last: e.last, users: [...e.users].slice(0, 8),
      banned: bannedIn.get(e.ip) || [], own: own.has(e.ip), protected: ign.some((n) => inNet(e.ip, n)),
    })).sort((a, b) => b.last - a.last).slice(0, 3000);
    return { hours: h, list, jails: (f.jails || []).map((x) => x.name) };
  },

  async 'f2b.ban-many'({ jail, ips }) {
    if (typeof jail !== 'string' || !JAIL_RE.test(jail)) throw fail('Ungültiger Jail-Name.');
    if (!Array.isArray(ips) || !ips.length || ips.length > MAX_BULK) throw fail(`Bitte 1 bis ${MAX_BULK} Adressen angeben.`);
    if (!ips.every(isIp)) throw fail('Mindestens eine Adresse ist ungültig.');
    const [own, ign] = await Promise.all([ownIps(), ignoredNets()]);
    const skipped = ips.filter((ip) => own.has(ip) || ign.some((n) => inNet(ip, n)));
    const todo = [...new Set(ips.filter((ip) => !skipped.includes(ip)))];
    for (let i = 0; i < todo.length; i += 200) {
      const r = await run('fail2ban-client', ['set', jail, 'banip', ...todo.slice(i, i + 200)], { timeout: 60_000 });
      if (r.code !== 0) throw fail(`fail2ban: ${(r.err || r.out).trim().slice(0, 300)}`);
    }
    return { jail, banned: todo.length, skipped };
  },

  async 'f2b.unban-many'({ items }) {
    if (!Array.isArray(items) || !items.length || items.length > MAX_BULK) throw fail(`Bitte 1 bis ${MAX_BULK} Einträge angeben.`);
    const byJail = new Map();
    for (const it of items) {
      if (!it || typeof it.jail !== 'string' || !JAIL_RE.test(it.jail) || !isIp(it.ip)) throw fail('Mindestens ein Eintrag ist ungültig.');
      byJail.set(it.jail, [...(byJail.get(it.jail) || []), it.ip]);
    }
    for (const [jl, list] of byJail) for (let i = 0; i < list.length; i += 200) {
      const r = await run('fail2ban-client', ['set', jl, 'unbanip', ...list.slice(i, i + 200)], { timeout: 60_000 });
      if (r.code !== 0) throw fail(`fail2ban: ${(r.err || r.out).trim().slice(0, 300)}`);
    }
    return { unbanned: items.length };
  },

  /** single-use SSH login code for benj (see /usr/local/bin/ssh-code) */
  async 'ssh.code'({ minutes }) {
    const m = int(minutes || 10, 1, 60, 'Die Gültigkeit');
    const r = await run('/usr/local/bin/ssh-code', [String(m)], { timeout: 10_000 });
    const code = (/\b([A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(r.out) || [])[1];
    if (r.code !== 0 || !code) throw fail('Der Code konnte nicht erstellt werden.');
    return { code, minutes: m, until: Date.now() + m * 60_000, command: 'ssh -o PubkeyAuthentication=no benj@45.141.116.154' };
  },
  async 'ssh.code-off'() {
    const r = await run('/usr/local/bin/ssh-code', ['off'], { timeout: 10_000 });
    if (r.code !== 0) throw fail('Der Code konnte nicht gelöscht werden.');
    return { off: true };
  },

  /** SSH activity from the journal: failed attempts per IP / user, hourly histogram, recent successes */
  async 'auth.ssh'({ hours }) {
    const h = int(hours || 24, 1, 720, 'Der Zeitraum');
    const r = await run('journalctl', ['-u', 'ssh', '-u', 'sshd', '--since', `-${h}h`, '--no-pager', '-o', 'short-unix', '-g', 'Failed|Invalid user|Accepted'], { timeout: 40_000, max: 64 << 20 });
    const byIp = new Map(); const byUser = new Map(); const hourly = new Map(); const ok = [];
    let failed = 0;
    for (const line of r.out.split('\n')) {
      const t = /^(\d+)\.\d+\s/.exec(line);
      if (!t) continue;
      const ts = +t[1] * 1000;
      // "Failed ... for invalid user" duplicates the "Invalid user" line sshd logs just before it: count only one of them
      let m = /Failed (?:password|publickey|keyboard-interactive\/pam) for (?!invalid user )(\S+) from (\S+)/.exec(line) || /Invalid user (\S*) from (\S+)/.exec(line);
      if (m) {
        failed++;
        const [, user, ip] = m;
        const e = byIp.get(ip) || { ip, count: 0, users: new Set(), last: 0 };
        e.count++; e.users.add(user); e.last = Math.max(e.last, ts); byIp.set(ip, e);
        byUser.set(user, (byUser.get(user) || 0) + 1);
        const hk = Math.floor(ts / 3_600_000) * 3_600_000; hourly.set(hk, (hourly.get(hk) || 0) + 1);
        continue;
      }
      m = /Accepted (\S+) for (\S+) from (\S+)/.exec(line);
      if (m) ok.push({ t: ts, method: m[1], user: m[2], ip: m[3] });
    }
    return {
      hours: h, failed,
      ips: [...byIp.values()].sort((a, b) => b.count - a.count).slice(0, 60).map((e) => ({ ip: e.ip, count: e.count, last: e.last, users: [...e.users].slice(0, 6) })),
      users: [...byUser.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([user, count]) => ({ user, count })),
      hourly: [...hourly.entries()].sort((a, b) => a[0] - b[0]).map(([t, count]) => ({ t, count })),
      accepted: ok.sort((a, b) => b.t - a.t).slice(0, 60),
    };
  },


  /** facts for the security check: effective sshd settings, risky accounts, automatic updates */
  async 'sec.audit'() {
    const sshd = await run('sshd', ['-T'], { timeout: 15_000 });
    const cfg = {};
    for (const l of sshd.out.split('\n')) { const i = l.indexOf(' '); if (i > 0) cfg[l.slice(0, i)] = l.slice(i + 1); }
    const pick = ['port', 'permitrootlogin', 'passwordauthentication', 'pubkeyauthentication', 'permitemptypasswords', 'x11forwarding', 'maxauthtries', 'logingracetime', 'allowusers', 'allowgroups', 'kbdinteractiveauthentication', 'usepam', 'clientaliveinterval'];
    const emptyPw = []; const uid0 = [];
    try { for (const l of fs.readFileSync('/etc/shadow', 'utf8').split('\n')) { const p = l.split(':'); if (p[0] && p[1] === '') emptyPw.push(p[0]); } } catch {}
    try { for (const l of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) { const p = l.split(':'); if (p[2] === '0') uid0.push(p[0]); } } catch {}
    const uu = await run('dpkg-query', ['-W', '-f', '${Status}', 'unattended-upgrades'], { timeout: 8000 });
    const timer = await run('systemctl', ['is-enabled', 'apt-daily-upgrade.timer'], { timeout: 8000 });
    return {
      sshd: Object.fromEntries(pick.filter((k) => cfg[k] !== undefined).map((k) => [k, cfg[k]])), sshdError: sshd.code !== 0 ? (sshd.err || '').trim().slice(0, 200) : '',
      emptyPasswords: emptyPw, uid0, unattended: /install ok installed/.test(uu.out), upgradeTimer: timer.out.trim(),
    };
  },

  async 'auth.last'() {
    const r = await run('last', ['-n', '80', '-F', '-w'], { timeout: 15_000, env: { TZ: 'UTC' } });
    const list = [];
    for (const l of r.out.split('\n')) {
      const m = /^(\S+)\s+(\S+)\s+(\S+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(?:-\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})|still logged in|-\s+crash|-\s+down)?/.exec(l);
      if (!m || /^(reboot|wtmp|btmp)/.test(m[1]) && m[1] !== 'reboot') continue;
      const parse = (s) => (s ? Date.parse(`${s} UTC`) : null);
      list.push({ user: m[1], tty: m[2], from: m[3], start: parse(m[4]), end: parse(m[5]), active: /still logged in/.test(l), raw: l.trim() });
    }
    let btmp = null;
    try { btmp = fs.statSync('/var/log/btmp').size; } catch {}
    return { list, btmp };
  },
};

module.exports = { ops };
