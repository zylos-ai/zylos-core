import { resolveLocale } from './locale.js';

// Startup messages must still work before either translation pack has loaded.
const startupCopy = {
  en: {
    message: step => `Dashboard couldn’t finish opening while ${step}.`,
    reload: 'Reload',
    load: 'loading the Dashboard',
    theme: 'setting up the appearance',
    prepare: 'loading the language and machine status',
    settings: 'setting up Settings',
    tabs: 'setting up the page tabs',
    mobile: 'setting up phone navigation',
    data: 'starting live updates and loading machine data',
    pages: 'opening the Dashboard pages',
  },
  zh: {
    message: step => `控制台启动在${step}时中断。`,
    reload: '重新加载',
    load: '加载控制台',
    theme: '设置页面外观',
    prepare: '加载语言和机器状态',
    settings: '准备设置页',
    tabs: '准备页面标签',
    mobile: '准备手机导航',
    data: '启动实时更新并加载机器数据',
    pages: '打开控制台各页面',
  },
};

const root = document.documentElement;
try {
  // A rejected import also covers failures while loading or evaluating app.js dependencies.
  await import('./app.js');
} catch (error) {
  root.classList.add('wb-mobile-ready');
  const locale = resolveLocale();
  const copy = startupCopy[locale];
  const alert = document.getElementById('dashboard-startup-error');
  alert.lang = locale;
  const reload = alert.querySelector('button');
  reload.textContent = copy.reload;
  reload.addEventListener('click', () => location.reload());
  alert.hidden = false;
  alert.querySelector('[role="alert"]').textContent = copy.message(copy[root.dataset.startupStep] ?? copy.load);
  console.error('Dashboard startup failed', root.dataset.startupStep ?? 'load', error);
} finally {
  delete root.dataset.startupStep;
}
