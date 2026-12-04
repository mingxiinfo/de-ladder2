import { createHash } from 'node:crypto';

const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

/** The public certificate can renew independently of the immutable tunnel release. */
export function publicCertificatePaths(profile, root) {
  return profile.access.tls.mode === 'letsencrypt'
    ? { certificateFile: `${root}/acme/config/live/qp-tunnel/fullchain.pem`, privateKeyFile: `${root}/acme/config/live/qp-tunnel/privkey.pem` }
    : { certificateFile: `${root}/current/server.crt`, privateKeyFile: `${root}/current/server.key` };
}

export function domesticCertificatePlan(profile) {
  if (profile.access.tls.mode !== 'letsencrypt') return null;
  const suffix = createHash('sha256').update(profile.deploymentId).digest('hex').slice(0, 10);
  const root = `/opt/qpjoy-launcher/${suffix}`, hostname = new URL(profile.access.publicBaseUrl).hostname;
  const webroot = `/var/lib/qpjoy-acme/${suffix}`, unit = `qpjoy-${suffix}-certificate`;
  const args = ['--config-dir', `${root}/acme/config`, '--work-dir', `${root}/acme/work`, '--logs-dir', `${root}/acme/logs`];
  const challenge = ['server {', '    listen 80;', `    server_name ${hostname};`,
    '    location ^~ /.well-known/acme-challenge/ {', `        root "${webroot}";`, '        default_type text/plain;', '        try_files $uri =404;', '    }'];
  const renew = `#!/bin/sh\nset -eu\numask 077\nexec 9>${quote(`${root}/deploy.lock`)}\n/usr/bin/flock -n 9\n/usr/bin/certbot renew ${args.map(quote).join(' ')} --cert-name qp-tunnel --non-interactive --no-directory-hooks --deploy-hook ${quote('/usr/sbin/nginx -t && /usr/bin/systemctl reload nginx.service')}\n`;
  return { hostname, email: profile.access.tls.email, root, webroot, unit, args, ...publicCertificatePaths(profile, root),
    nginx: [...challenge, `    location / { return 308 ${profile.access.publicBaseUrl}$request_uri; }`, '}', ''].join('\n'),
    bootstrapNginx: [...challenge, '    location / { return 404; }', '}', ''].join('\n'),
    files: [
      { name: 'certificate-renew.sh', content: renew, mode: '0700' },
      { name: 'certificate-renew.service', content: `[Unit]\nDescription=QP Tunnel ${suffix} certificate renewal\nAfter=network-online.target nginx.service\nWants=network-online.target\n[Service]\nType=oneshot\nExecStart=/bin/sh ${root}/current/certificate-renew.sh\nTimeoutStartSec=10min\n`, mode: '0600' },
      { name: 'certificate-renew.timer', content: `[Unit]\nDescription=QP Tunnel ${suffix} certificate renewal schedule\n[Timer]\nOnCalendar=*-*-* 00,12:00:00\nRandomizedDelaySec=3600\nPersistent=true\nUnit=${unit}.service\n[Install]\nWantedBy=timers.target\n`, mode: '0600' },
    ] };
}

/** Runs before current/tunnel activation. An ACME failure only removes its temporary vhost. */
export function certificateInstallScript(plan) {
  if (!plan) return '';
  const { hostname, root, webroot, args } = plan;
  return `reason=certificate-http-port-conflict
# Port 80 may be shared with other nginx names, never another process.
ss -H -lntp 'sport = :80' > "$stage/acme-listeners"
if [ -s "$stage/acme-listeners" ]; then ! grep -v '"nginx"' "$stage/acme-listeners" >/dev/null; fi
nginx -T > "$stage/acme-nginx-before" 2>&1
python3 -I -B - "$stage/acme-nginx-before" "$vhost" "$root/current/nginx.conf" ${quote(hostname)} <<'QPJOY_ACME_CONFLICT'
import pathlib,shlex,sys
text=pathlib.Path(sys.argv[1]).read_text();section='';pending='';own=set(sys.argv[2:4]);host=sys.argv[4].lower().rstrip('.')
def conflicts(name):
    name=name.lower().rstrip('.')
    # Nginx PCRE and dynamic names cannot be safely interpreted by this small guard.
    if name.startswith('~') or '$' in name: return True
    if name.startswith('*.') and name.count('*')==1: return host.endswith(name[1:])
    if name.endswith('.*') and name.count('*')==1: return host.startswith(name[:-1])
    if name.startswith('.'): return host==name[1:] or host.endswith(name)
    return '*' in name or name==host
for line in text.splitlines():
    if line.startswith('# configuration file '): section=line[21:-1];pending='';continue
    if section in own: continue
    pending+=' '+line.split('#',1)[0]
    while ';' in pending:
        item,pending=pending.split(';',1);tokens=item.replace('{',' ').replace('}',' ').split()
        if 'server_name' in tokens:
            names=shlex.split(item.split('server_name',1)[1])
            if any(conflicts(name) for name in names): raise SystemExit('conflicting-nginx-server-name')
QPJOY_ACME_CONFLICT
reason=certificate-directory-conflict
for directory in /var /var/lib; do safe_dir "$directory"; done
if [ ! -e /var/lib/qpjoy-acme ]; then mkdir -m 755 /var/lib/qpjoy-acme; fi
safe_dir /var/lib/qpjoy-acme
if [ ! -e ${quote(webroot)} ]; then mkdir -m 755 ${quote(webroot)}; printf '%s\\n' "$deployment" > ${quote(`${webroot}/owner`)}; fi
safe_dir ${quote(webroot)} && safe_file ${quote(`${webroot}/owner`)} && [ "$(cat ${quote(`${webroot}/owner`)})" = "$deployment" ]
for directory in ${quote(`${root}/acme`)} ${quote(`${root}/acme/config`)} ${quote(`${root}/acme/work`)} ${quote(`${root}/acme/logs`)}; do
  if [ ! -e "$directory" ]; then mkdir -m 700 "$directory"; fi
  safe_dir "$directory"
done
reason=certificate-bootstrap-conflict
[ ! -e "$acme_vhost" ] && [ ! -L "$acme_vhost" ]
base64 -d > "$stage/acme-bootstrap.conf" <<'QPJOY_ACME_NGINX'
${Buffer.from(plan.bootstrapNginx).toString('base64')}
QPJOY_ACME_NGINX
chmod 600 "$stage/acme-bootstrap.conf"
ln -s "$stage/acme-bootstrap.conf" "$acme_vhost"
acme_temporary=1
nginx -t
if systemctl is-active --quiet nginx.service; then systemctl reload nginx.service; else acme_started_nginx=1; systemctl start nginx.service; fi
reason=certificate-issuance-failed
# Only this challenge path is served; cloud security groups must allow TCP 80.
iptables -w 5 -I INPUT 1 -p tcp --dport 80 -m comment --comment "qpjoy-acme:$deployment" -j ACCEPT
acme_firewall=1
certbot certonly ${args.map(quote).join(' ')} --webroot --webroot-path ${quote(webroot)} --cert-name qp-tunnel --domain ${quote(hostname)} --email ${quote(plan.email)} --agree-tos --non-interactive --keep-until-expiring --no-directory-hooks > "$stage/acme-certbot.log" 2>&1
openssl x509 -in ${quote(plan.certificateFile)} -noout -checkhost ${quote(hostname)} -checkend 86400 >/dev/null
openssl pkey -in ${quote(plan.privateKeyFile)} -pubout > "$stage/acme-key.pub"
openssl x509 -in ${quote(plan.certificateFile)} -pubkey -noout > "$stage/acme-cert.pub"
cmp "$stage/acme-key.pub" "$stage/acme-cert.pub"
remove_acme_bootstrap
rm -f "$stage/acme-listeners" "$stage/acme-nginx-before" "$stage/acme-bootstrap.conf" "$stage/acme-certbot.log" "$stage/acme-key.pub" "$stage/acme-cert.pub"
`;
}
