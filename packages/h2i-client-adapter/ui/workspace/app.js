const api = window.qpWorkspace;
let current = 'connect';
const names = { connect: '连接设备', setup: '部署公网入口', device: '本机设备', services: '发布服务', topology: '设备拓扑', settings: '设置' };
for (const button of document.querySelectorAll('[data-route]')) button.addEventListener('click', () => { void api.navigate(button.dataset.route).catch(showError); });
document.getElementById('workspace-retry').addEventListener('click', () => { void api.navigate(current).catch(showError); });
function showError(error) { document.getElementById('workspace-message').textContent = error.message || '暂时无法打开，请重试。'; }
api.onStatus(state => {
  current = state.route;
  for (const button of document.querySelectorAll('[data-route]')) {
    if (button.dataset.route === current) {
      button.setAttribute('aria-current', 'page');
      const group = button.closest('details');
      if (group) group.open = true;
    } else button.removeAttribute('aria-current');
  }
  document.getElementById('workspace-title').textContent = names[current];
  document.getElementById('workspace-message').textContent = state.message || '';
  document.getElementById('workspace-retry').hidden = state.phase !== 'failed';
});
