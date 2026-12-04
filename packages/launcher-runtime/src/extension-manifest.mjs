const invalid = message => Object.assign(new Error(message), { code: 'EXTENSION_MANIFEST_INVALID', status: 422 });
const object = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const platforms = new Set(['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64']);
const permissions = new Set(['diagnostics:read', 'network:capture', 'network:shape', 'desktop:assist']);
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Review-only package contract. Validation does not install, trust or execute a plugin. */
export function validateExtensionManifest(input) {
  if (!object(input, ['schemaVersion', 'apiVersion', 'id', 'name', 'description', 'packageName', 'version', 'sha256', 'platforms', 'permissions'])
      || input.schemaVersion !== 1 || input.apiVersion !== 1) throw invalid('扩展清单或宿主 API 版本不受支持。');
  if (typeof input.id !== 'string' || !/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/.test(input.id) || input.id.length > 80) throw invalid('扩展标识无效。');
  if (!text(input.name, 80) || !text(input.description, 400)) throw invalid('扩展名称或说明无效。');
  if (typeof input.packageName !== 'string' || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(input.packageName) || input.packageName.length > 214) throw invalid('需填写固定 npm 包名，不接受 URL 或本机路径。');
  if (typeof input.version !== 'string' || input.version.length > 80 || !version.test(input.version)) throw invalid('扩展版本需固定，不接受 latest 或版本范围。');
  if (typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.sha256)) throw invalid('需提供已审核 npm 压缩包的 SHA-256。');
  if (!Array.isArray(input.platforms) || input.platforms.length === 0 || input.platforms.length > platforms.size || new Set(input.platforms).size !== input.platforms.length || input.platforms.some(value => !platforms.has(value))) throw invalid('扩展平台列表无效。');
  if (!Array.isArray(input.permissions) || input.permissions.length > permissions.size || new Set(input.permissions).size !== input.permissions.length || input.permissions.some(value => !permissions.has(value))) throw invalid('扩展权限无效，不接受通配符或任意命令权限。');
  return { schemaVersion: 1, apiVersion: 1, id: input.id, name: input.name.trim(), description: input.description.trim(),
    packageName: input.packageName, version: input.version, sha256: input.sha256,
    platforms: [...input.platforms].sort(), permissions: [...input.permissions].sort() };
}

/** Proposed tools only; no package names or versions are invented for unpublished plugins. */
export function extensionCatalog() {
  return [
    { id: 'qpjoy.packet-capture', name: '网络抓包', description: '按需安装 tshark 等诊断工具，查看选定接口的通信。', status: 'planned', available: false, permissions: ['network:capture'] },
    { id: 'qpjoy.traffic-control', name: '带宽与限速', description: '按平台接入限速工具，对选定服务设置带宽。', status: 'planned', available: false, permissions: ['network:shape'] },
    { id: 'qpjoy.remote-assistance', name: '远程协助', description: '经设备端授权后提供桌面协助。', status: 'planned', available: false, permissions: ['desktop:assist'] }
  ];
}
