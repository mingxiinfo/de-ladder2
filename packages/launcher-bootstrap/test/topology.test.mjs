import test from 'node:test';
import assert from 'node:assert/strict';
import { topologyModel, renderTopology } from '../ui/topology.js';

const profile = { internal: { id: 'internal-1', name: '工作电脑' }, domestic: { ssh: { host: '203.0.113.8', port: 22 } },
  access: { publicBaseUrl: 'https://entry.example.test' }, network: { internalAddress: '10.203.0.2' } };
const service = { id: 'web', name: '网页', protocol: 'http', access: 'public', enabled: true,
  domesticPort: 13001, internalPort: 65200, upstream: { host: '127.0.0.1', port: 3000, scheme: 'http' } };
const snapshot = () => ({ services: [structuredClone(service)], appliedServices: [structuredClone(service)], readState: { source: 'live', readOnly: false } });

test('topology keeps all three port layers distinct and does not claim connectivity', () => {
  const model = topologyModel(profile, snapshot());
  assert.equal(model.rows.length, 1);
  assert.equal(model.rows[0].public, 'entry.example.test:13001');
  assert.equal(model.rows[0].tunnel, '10.203.0.2:65200');
  assert.equal(model.rows[0].target, '127.0.0.1:3000');
  assert.equal(model.rows[0].state, '已应用配置');
  assert.match(model.source, /不代表公网已连通/);
  assert.equal(model.ssh, '203.0.113.8:22');
});

test('pending edits and removals retain the last applied path separately', () => {
  const value = snapshot(); value.services[0].domesticPort = 13002;
  let rows = topologyModel(profile, value).rows;
  assert.deepEqual(rows.map(row => row.state), ['已应用配置', '待应用']);
  assert.deepEqual(rows.map(row => row.public), ['entry.example.test:13001', 'entry.example.test:13002']);
  value.services = [];
  rows = topologyModel(profile, value).rows;
  assert.equal(rows[0].state, '已应用配置 · 待移除');
});

test('cached, disconnected and failed reads never present historical configuration as current', () => {
  for (const source of ['cache', 'local-record']) {
    const value = snapshot(); value.readState.source = source; value.readState.readOnly = true;
    const model = topologyModel(profile, value);
    assert.equal(model.rows[0].state, '上次应用记录');
    assert.match(model.source, /当前状态待核对/);
  }
  for (const options of [{ connected: false }, { error: '读取失败' }]) {
    assert.equal(topologyModel(profile, snapshot(), options).rows[0].state, '上次应用记录');
  }
  const value = snapshot(); value.readState.source = 'unavailable'; value.readState.message = '需要授权读取';
  assert.equal(topologyModel(profile, value).rows.length, 0);
  assert.equal(topologyModel(profile, value).source, '需要授权读取');
});

test('private services have no public endpoint, and unconfigured topology stays a template', () => {
  const value = snapshot(); value.services[0].access = value.appliedServices[0].access = 'h2i';
  assert.equal(topologyModel(profile, value).rows[0].public, '仅设备连接');
  assert.equal(topologyModel(null, null).source, '尚未配置公网入口');
  assert.equal(topologyModel(null, null).rows.length, 0);
});

test('failed and uncertain operations are not displayed as waiting, and historical disabled rules stay historical', () => {
  const value = snapshot(); value.services[0].domesticPort = 13002;
  value.task = { status: 'failed' };
  assert.equal(topologyModel(profile, value).rows[1].state, '应用失败');
  value.services = [];
  assert.equal(topologyModel(profile, value).rows[0].state, '已应用配置 · 移除失败');
  value.task.status = 'unknown';
  assert.equal(topologyModel(profile, value).rows[0].state, '已应用配置 · 移除结果待核对');
  value.appliedServices[0].enabled = false; value.services = structuredClone(value.appliedServices);
  value.readState = { source: 'cache', readOnly: true };
  assert.equal(topologyModel(profile, value).rows[0].state, '上次记录 · 停用');
});

test('topology treats remote names as text and replaces previous deployment rows', () => {
  const elements = new Map();
  const create = () => ({ children: [], textContent: '', append(child) { this.children.push(child); }, replaceChildren(...children) { this.children = children; } });
  const root = { querySelector(selector) { if (!elements.has(selector)) elements.set(selector, create()); return elements.get(selector); } };
  const previous = globalThis.document; globalThis.document = { createElement: create };
  try {
    const value = snapshot(); value.appliedServices[0].name = value.services[0].name = '<img src=x onerror=alert(1)>';
    renderTopology(root, profile, value);
    assert.equal(elements.get('tbody').children[0].children[0].textContent, value.services[0].name);
    renderTopology(root, null, null);
    assert.equal(elements.get('tbody').children.length, 0);
    assert.equal(elements.get('.topology-table-scroll').hidden, true);
    assert.equal(elements.get('[data-topology="empty"]').hidden, false);
  } finally { globalThis.document = previous; }
});
