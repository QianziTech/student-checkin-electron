# student-checkin-electron

路线 A 学生签到 Electron 原型。复用原版 `student-checkin` 的 `index.html` / `style.css` / `app.js`（未改一行），只替换 `/bluetooth.js` 为 `checkin-ble-core` + 渲染进程适配层，验证「Electron exe 能否保住 Web Bluetooth + localhost」。

## 运行

```powershell
npm install
npm start        # 开发模式启动
npm test         # 选择器会话状态机单测（node --test）
npm run smoke    # 自检：页面加载 → 模式探测 → 真实鼠标点击连接按钮 → 验证选择器与取消恢复
npm run package  # 生成 dist/student-checkin-win32-x64/student-checkin.exe
```

说明：`npm install` 需要下载 Electron 二进制，国内网络可先设置 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`。

## 结构

| 文件 | 说明 |
|---|---|
| `main.js` | 主进程：127.0.0.1 静态服务、权限放行、`webContents.on('select-bluetooth-device')` 设备选择流程、`--smoke` 自检 |
| `chooser.js` | 选择会话状态机（可脱离 Electron 单测）：合并多轮扫描列表、只调用最新 callback、超时/取消 |
| `test/chooser.test.js` | 选择器单测：重复触发不取消旧 callback、选择调用最新 callback、取消/超时幂等、迟到回调无副作用 |
| `preload.js` | 接收主进程下发的设备列表，在页面里绘制选择器浮层（Electron 不自带选择框），通过 IPC 回传所选 deviceId |
| `renderer/index.html` `style.css` `app.js` | 原版学生页，原样拷自 `Final-Group/student-checkin` |
| `renderer/bluetooth.js` | 适配层：`window.BleCheckIn = CheckInBle.createWebBluetoothCheckIn(navigator.bluetooth)` |
| `renderer/vendor/checkin-ble-core.js` | `D:\AndroidApps\checkin-ble-core` 的副本（同步来源见下） |

主进程把 `/bluetooth.js` 响应拼接为「`checkin-ble-core.js` + 适配层」，因此页面无需新增 `<script>`，原 `app.js` 的 `window.isSecureContext` / `isLocalhost` 判定也原样成立（`http://127.0.0.1:随机端口`）。

## 关键实现点

1. **localhost 保留**：主进程用 Node `http` 绑定 `127.0.0.1` 随机端口，`window.isSecureContext === true`，页面按原逻辑进入路线 A。
2. **蓝牙选择器**：Electron 不再弹 Chrome 那种原生选择框，必须在 **`webContents`** 上监听 `select-bluetooth-device`（Electron 45 实测挂在 `session` 上不会触发），`event.preventDefault()` 后自定义 UI，再回调 `callback(deviceId)`；空字符串表示取消。
   - **坑**：一次 `requestDevice()` 期间，扫描结果每次更新都会再次触发该事件，且每次带的是新的 `callback` 包装。不能把“callback 变了”当成新请求去取消旧的（`callback('')` 会让 `requestDevice` 立刻以 `User cancelled the requestDevice() chooser.` 拒绝，表现为“选了设备却提示已取消”）。正确做法是复用同一会话，只把 callback 更新为最新一次事件的，用户点选后调用最新 callback。
3. **权限**：`session.setPermissionCheckHandler` / `setPermissionRequestHandler` 放行 `bluetooth`。
4. **无原生依赖**：`checkin-ble-core` 的 Web Bluetooth 传输层直接运行在渲染进程，协议代码零重写。
5. 选择器 30 秒无操作自动取消。

## 实测结果（本机 Windows 11，Electron 45.8.2 / Chrome 156）

- `npm test`：4/4 通过（覆盖“扫描更新重复触发事件 → 选择设备 → 调用最新 callback”的回归场景）；
- `npm run smoke`：`bleMode=true`、`isSecureContext=true`、`hasWebBluetooth=true`、`BleCheckIn.supported()=true`、`availability=true`；
- 真实鼠标事件点击「连接教师蓝牙」后：主进程收到 `select-bluetooth-device`，preload 浮层出现，取消后浮层移除、按钮恢复、状态提示「连接失败：User cancelled the requestDevice() chooser.」；
- 本机附近没有播报签到 Service UUID 的教师设备，选择器列表为空（`chooserDevices=0`），真实连接与 GATT 读写待真机教师端验证；
- `npm run package` 产物 `dist/student-checkin-win32-x64`：**357.67 MB**（73 个文件，`student-checkin.exe` 单文件 239.3 MB）；修复选择器“选了却提示已取消”后重新打包在 `dist-fixed/student-checkin-win32-x64`（357.68 MB）。若旧 `dist` 下的 exe 正在运行会占用目录，关闭后重新 `npm run package` 即可覆盖。
- 打包后的 exe 未在本机再次执行（系统对新建 exe 有执行确认），开发模式自检已通过。

## 与核心库同步

`renderer/vendor/checkin-ble-core.js` 是 `D:\AndroidApps\checkin-ble-core\src\checkin-ble-core.js` 的手工副本；核心库更新后重新复制即可（本仓库独立 git，不通过相对路径依赖）。

```powershell
Copy-Item "D:\AndroidApps\checkin-ble-core\src\checkin-ble-core.js" "renderer\vendor\checkin-ble-core.js"
```