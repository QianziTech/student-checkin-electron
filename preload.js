'use strict';

/*
 * preload：绘制 Electron 里缺失的蓝牙设备选择器（Web Bluetooth 选择列表由主进程通过 IPC 下发）。
 * 页面本身（index.html / app.js）不做任何修改。
 */
const { ipcRenderer } = require('electron');

const OVERLAY_ID = '__electron_ble_chooser__';

function removeOverlay() {
  const el = document.getElementById(OVERLAY_ID);
  if (el && el.parentNode) {
    el.parentNode.removeChild(el);
  }
}

function esc(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function renderChooser(devices) {
  if (!document.documentElement) {
    return;
  }
  let overlay = document.getElementById(OVERLAY_ID);
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.setAttribute('style',
      'position:fixed;inset:0;z-index:2147483647;background:rgba(15,23,42,.55);'
      + 'display:flex;align-items:center;justify-content:center;font-family:"Microsoft YaHei",system-ui,sans-serif;');
    document.documentElement.appendChild(overlay);
  }
  const rows = devices.length
    ? devices.map((d) => '<button type="button" data-device-id="' + esc(d.deviceId) + '" '
      + 'style="display:block;width:100%;margin:6px 0;padding:10px 12px;border-radius:8px;border:1px solid #cbd5e1;'
      + 'background:#fff;text-align:left;font-size:14px;cursor:pointer;">' + esc(d.deviceName)
      + '<span style="color:#64748b;font-size:12px;margin-left:8px;">' + esc(String(d.deviceId).slice(0, 12))
      + '…</span></button>').join('')
    : '<p style="color:#64748b;font-size:13px;margin:10px 0;">正在扫描附近蓝牙设备…</p>';

  overlay.innerHTML = '<div style="width:320px;max-width:90vw;background:#f8fafc;border-radius:14px;padding:18px 18px 14px;'
    + 'box-shadow:0 18px 50px rgba(0,0,0,.28);">'
    + '<div style="font-size:15px;font-weight:600;color:#0f172a;margin-bottom:4px;">选择教师蓝牙设备</div>'
    + '<div style="font-size:12px;color:#64748b;margin-bottom:10px;">列表随扫描自动更新，只显示播报签到服务的设备</div>'
    + '<div data-role="list">' + rows + '</div>'
    + '<button type="button" data-role="cancel" style="width:100%;margin-top:10px;padding:9px 12px;border-radius:8px;'
    + 'border:1px solid #cbd5e1;background:#e2e8f0;font-size:14px;cursor:pointer;">取消</button>'
    + '</div>';

  overlay.querySelectorAll('[data-device-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ipcRenderer.send('ble:select', btn.getAttribute('data-device-id'));
    });
  });
  const cancel = overlay.querySelector('[data-role="cancel"]');
  if (cancel) {
    cancel.addEventListener('click', () => ipcRenderer.send('ble:cancel'));
  }
}

ipcRenderer.on('ble:choose', (event, payload) => {
  renderChooser((payload && payload.devices) || []);
});
ipcRenderer.on('ble:choose-done', () => removeOverlay());