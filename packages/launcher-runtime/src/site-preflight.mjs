import { join } from 'node:path';
import { listenerSnapshot, runProcess, expectedPorts, listenerConflicts, conflictDescription } from '../../launcher-bootstrap/src/preflight.mjs';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';

/** Fresh read-only guard before any Domestic or Windows network mutation. */
export async function assertSitePortsAvailable(input, { run = runProcess, platform = process.platform } = {}) {
  const checked=validateProfile(input);
  if(!checked.valid||platform!=='win32')throw new Error('当前站点端口检查仅支持有效的 Windows 部署。');
  const profile=checked.profile;
  const result=await run({command:join(process.env.SystemRoot||'C:\\Windows','System32','netstat.exe'),args:['-ano'],
    timeoutMs:15000,maxOutputBytes:1024*1024,shell:false});
  const rows=listenerSnapshot(result,'windows',{details:true});
  if(!rows)throw Object.assign(new Error('无法完整读取本机监听端口；未开始远端安装。'),{code:'SITE_NETWORK_PUBLIC'});
  const required=expectedPorts(profile,'internal');
  const conflicts=rows.filter(row=>required.some(port=>listenerConflicts(row,port)));
  if(conflicts.length)throw Object.assign(new Error(`本机端口已占用：${conflicts.map(conflictDescription).join('、')}。请先正常停止已确认归属的部署，或为新部署选择其他端口；未开始远端安装，不会自动结束已有进程。${profile.internal.ports.dns===53&&conflicts.some(row=>row.port===53)?' 本机 DNS 可改为 15353，由 Domestic 转发客户端的 53 端口。':''}`),{code:'SITE_NETWORK_PUBLIC'});
  return {status:'passed',scope:'site-local-ports',checkedAt:new Date().toISOString()};
}
