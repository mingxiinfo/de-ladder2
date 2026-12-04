import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';

const hostName = value => value.toLowerCase().replace(/\.$/, '');

export function domainGuidance(profile) {
  const origin = new URL(profile.access.publicBaseUrl);
  const domain = hostName(origin.hostname.replace(/^\[|\]$/g, ''));
  const endpoint = hostName(profile.network.endpoint.host), ssh = hostName(profile.domestic.ssh.host);
  // Comparing a domain to itself cannot confirm the server, and a self-CNAME is invalid.
  const target = endpoint === domain ? ssh : endpoint, independentTarget = target !== domain;
  return { domain, isDomain: !isIP(domain), target, independentTarget,
    recordType: !independentTarget ? null : isIP(target) === 4 ? 'A' : isIP(target) === 6 ? 'AAAA' : 'CNAME',
    automaticCertificate: profile.access.tls.mode === 'letsencrypt',
    requiredPorts: [...new Set([Number(origin.port || 443), ...(profile.access.tls.mode === 'letsencrypt' ? [80] : [])])],
    message: isIP(domain) ? '当前使用 IP 和部署专属证书；自动证书请设置公网域名。'
      : !independentTarget ? '公网入口与服务器地址使用同一域名，无法独立确认解析目标。请核对云服务器的公网 IP，不要设置指向域名自身的 CNAME。'
        : `请将 ${domain} 解析到公网入口 ${target}。这是配置提示，实际公网地址仍需与云服务器核对。` };
}

export async function checkDomain(profile, { resolver = new Resolver({ timeout: 2000, tries: 1 }) } = {}) {
  const guidance = domainGuidance(profile);
  if (!guidance.isDomain) return { ...guidance, status: 'not-applicable', addresses: [] };
  const lookup = async host => {
    if (isIP(host)) return { addresses: [host], complete: true };
    const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    return { addresses: answers.flatMap(answer => answer.status === 'fulfilled' ? answer.value : []),
      complete: answers.every(answer => answer.status === 'fulfilled' || ['ENODATA', 'ENOTFOUND'].includes(answer.reason?.code)) };
  };
  const [answer, target] = await Promise.all([lookup(guidance.domain), guidance.independentTarget ? lookup(guidance.target) : Promise.resolve({ addresses: [], complete: true })]);
  const addresses = answer.addresses, targets = target.addresses, complete = answer.complete && target.complete;
  const status = !guidance.independentTarget || !complete || !addresses.length || !targets.length ? 'unknown' : addresses.every(address => targets.includes(address)) ? 'matched' : 'mismatch';
  return { ...guidance, status, addresses, targetAddresses: targets,
    message: !guidance.independentTarget ? guidance.message
      : !complete ? '部分 A/AAAA 查询未完成，暂不能确认 DNS 解析；请稍后重试，不能据此判断 IPv6 记录不存在。'
      : status === 'matched' ? `本机 DNS 查询与配置的公网入口一致；仍需确认公网 DNS、云安全组和 ${guidance.requiredPorts.map(port => `TCP ${port}`).join('、')} 可达。`
      : status === 'mismatch' ? '域名存在与公网入口不一致的 A/AAAA 记录，请核对；错误的 IPv6 记录也会影响证书签发。'
        : '未能确认 DNS 解析，请在 DNS 服务商完成解析后重试。' };
}
