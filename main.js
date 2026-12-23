'use strict';

/*
 * student-checkin-electron 主进程
 * 职责：
 *   1. 在 127.0.0.1 随机端口起静态服务（复用原版 index.html / style.css / app.js 的 localhost 判定，
 *      页面按原有逻辑进入路线 A 蓝牙模式）；
 *   2. 把 checkin-ble-core 与原 bluetooth.js 适配层拼成 /bluetooth.js 下发，页面文件零改动；
 *   3. 接管 Web Bluetooth 的 select-bluetooth-device 事件，把设备列表交给 preload 绘制选择器；
 *   4. 支持 --smoke 自检（页面加载 → 模式/能力探测 → 点击连接按钮 → 验证选择器弹出与取消恢复）。
 */

const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('fs');
const http = require('http');
const path = require('path');

const RENDERER_DIR = path.join(__dirname, 'renderer');
const VENDOR_CORE = path.join(RENDERER_DIR, 'vendor', 'checkin-ble-core.js');
const SHIM_FILE = path.join(RENDERER_DIR, 'bluetooth.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8'
};

const SMOKE = process.argv.includes('--smoke');
const smokeOutArg = process.argv.find((a) => a.startsWith('--smoke-out='));
const SMOKE_OUT = smokeOutArg ? smokeOutArg.slice('--smoke-out='.length) : '';

let mainWindow = null;
let chooser = null;

function buildBluetoothBundle() {
  return fs.readFileSync(VENDOR_CORE, 'utf8') + '\n;\n' + fs.readFileSync(SHIM_FILE, 'utf8');
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      if (urlPath === '/bluetooth.js') {
        const body = buildBluetoothBundle();
        res.writeHead(200, {
          'Content-Type': MIME['.js'],
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(body)
        });
        res.end(body);
        return;
      }
      const files = {
        '/': 'index.html',
        '/index.html': 'index.html',
        '/style.css': 'style.css',
        '/app.js': 'app.js'
      };
      const name = files[urlPath];
      if (!name) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const file = path.join(RENDERER_DIR, name);
      fs.readFile(file, (err, data) => {
        if (err) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
          'Cache-Control': 'no-store',
          'Content-Length': data.length
        });
        res.end(data);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/* ==================== Web Bluetooth 设备选择 ==================== */

function sendToWindow(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function finishChooser(deviceId) {
  if (!chooser) {
    return;
  }
  const current = chooser;
  chooser = null;
  clearTimeout(current.timer);
  try {
    current.callback(deviceId || '');
  } catch (e) {
    /* 渲染进程已取消请求时忽略 */
  }
  sendToWindow('ble:choose-done');
}

function attachBluetoothChooser(wc) {
  /* Electron 45 起该事件在 webContents 上（旧文档在 session 上）；Chromium 只负责扫描并按过滤器上报设备，
     选择器由宿主绘制（Electron 不弹原生选择框） */
  wc.on('select-bluetooth-device', (event, deviceList, callback) => {
    event.preventDefault();
    if (chooser && chooser.callback !== callback) {
      /* 上一次请求被新请求替换，先取消旧的 */
      clearTimeout(chooser.timer);
      try {
        chooser.callback('');
      } catch (e) {
        /* 忽略 */
      }
      chooser = null;
    }
    if (!chooser) {
      chooser = { callback, devices: new Map(), timer: null };
    }
    (deviceList || []).forEach((device) => {
      if (device && device.deviceId) {
        chooser.devices.set(device.deviceId, {
          deviceId: device.deviceId,
          deviceName: device.deviceName || '未命名设备'
        });
      }
    });
    sendToWindow('ble:choose', { devices: Array.from(chooser.devices.values()) });
    clearTimeout(chooser.timer);
    chooser.timer = setTimeout(() => finishChooser(''), 30000);
  });

  ipcMain.on('ble:select', (event, deviceId) => finishChooser(typeof deviceId === 'string' ? deviceId : ''));
  ipcMain.on('ble:cancel', () => finishChooser(''));
}

/* ==================== 窗口与自检 ==================== */

function createWindow(port) {
  mainWindow = new BrowserWindow({
    width: 520,
    height: 760,
    title: '课堂签到（路线 A · Electron）',
    backgroundColor: '#f4f6fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  attachBluetoothChooser(mainWindow.webContents);
  mainWindow.loadURL('http://127.0.0.1:' + port + '/');
  mainWindow.on('closed', () => {
    finishChooser('');
    mainWindow = null;
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runSmoke(win) {
  await new Promise((resolve, reject) => {
    win.webContents.once('did-finish-load', resolve);
    win.webContents.once('did-fail-load', (event, code, desc) => reject(new Error('load failed: ' + code + ' ' + desc)));
  });
  await wait(700);

  const phase1 = await win.webContents.executeJavaScript(`(async function () {
    var status = document.getElementById('bleStatus');
    var panel = document.getElementById('blePanel');
    var client = window.BleCheckIn;
    return {
      href: location.href,
      isSecureContext: window.isSecureContext,
      hasWebBluetooth: !!(navigator.bluetooth && navigator.bluetooth.requestDevice),
      bleMode: !!(panel && !panel.hidden),
      bleSupported: !!(client && client.supported()),
      bluetoothAvailability: (client && client.supported()) ? await client.availability() : null,
      statusText: status ? status.textContent : '',
      submitDisabled: document.getElementById('submitBtn').disabled
    };
  })()`, true);

  /* 用真实鼠标事件点击「连接教师蓝牙」，确保 Chromium 认可用户手势并走 select-bluetooth-device */
  win.focus();
  const rect = await win.webContents.executeJavaScript(`(function () {
    var b = document.getElementById('bleConnectBtn');
    b.scrollIntoView({ block: 'center' });
    var r = b.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`, false);
  await wait(200);
  win.webContents.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y });
  win.webContents.sendInputEvent({ type: 'mouseDown', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await wait(60);
  win.webContents.sendInputEvent({ type: 'mouseUp', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  const phase2 = { chooserShown: false, chooserDevices: 0, cancelled: false, buttonReenabled: false, statusAfterCancel: '' };
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await wait(250);
    const probe = await win.webContents.executeJavaScript(`(function () {
      var el = document.getElementById('__electron_ble_chooser__');
      return el ? { shown: true, devices: el.querySelectorAll('[data-device-id]').length } : { shown: false, devices: 0 };
    })()`, false);
    if (probe.shown) {
      phase2.chooserShown = true;
      phase2.chooserDevices = probe.devices;
      break;
    }
  }
  if (phase2.chooserShown) {
    await win.webContents.executeJavaScript(`(function () {
      var btn = document.querySelector('#__electron_ble_chooser__ [data-role=cancel]');
      if (btn) { btn.click(); }
      return true;
    })()`, true);
    await wait(900);
    phase2.cancelled = await win.webContents.executeJavaScript(`!document.getElementById('__electron_ble_chooser__')`, false);
  }
  phase2.buttonReenabled = await win.webContents.executeJavaScript(`!document.getElementById('bleConnectBtn').disabled`, false);
  phase2.statusAfterCancel = await win.webContents.executeJavaScript(`document.getElementById('bleStatus').textContent`, false);

  const summary = {
    ok: !!(phase1.bleMode && phase1.hasWebBluetooth && phase1.bleSupported),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    phase1,
    phase2
  };
  const text = JSON.stringify(summary, null, 2);
  console.log('SMOKE_RESULT ' + text);
  if (SMOKE_OUT) {
    fs.writeFileSync(SMOKE_OUT, text, 'utf8');
  }
  return summary;
}

app.whenReady().then(async () => {
  try {
    const { port } = await startStaticServer();
    session.defaultSession.setPermissionCheckHandler((webContents, permission) => permission === 'bluetooth');
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => callback(permission === 'bluetooth'));
    createWindow(port);
    if (SMOKE) {
      const summary = await runSmoke(mainWindow);
      app.exit(summary.ok ? 0 : 2);
    }
  } catch (error) {
    console.error('ELECTRON_PROTOTYPE_ERROR', error);
    app.exit(1);
  }
});

app.on('window-all-closed', () => {
  app.quit();
});