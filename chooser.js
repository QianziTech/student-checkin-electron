'use strict';

/*
 * Electron select-bluetooth-device 选择会话状态机。
 *
 * 关键事实：一次 navigator.bluetooth.requestDevice() 调用期间，Chromium 会随着扫描结果更新
 * 多次触发 select-bluetooth-device，且每次触发都带有一个新的 callback 包装。
 * 因此必须始终复用同一个会话、只把 callback 更新为最新一次事件提供的那个；
 * 绝不能在事件再次触发时调用旧 callback('') 取消请求——那会让 requestDevice 立刻以
 * "User cancelled the requestDevice() chooser." 拒绝，表现为“选了设备却提示已取消”。
 */
function createBluetoothChooser(options) {
    const opts = options || {};
    const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : 30000;
    const onDevices = typeof opts.onDevices === 'function' ? opts.onDevices : function () {};
    const onDone = typeof opts.onDone === 'function' ? opts.onDone : function () {};
    const setTimer = opts.setTimeout || setTimeout;
    const clearTimer = opts.clearTimeout || clearTimeout;

    let current = null;

    function finish(deviceId) {
        if (!current) {
            return false;
        }
        const session = current;
        current = null;
        clearTimer(session.timer);
        try {
            session.callback(typeof deviceId === 'string' ? deviceId : '');
        } catch (e) {
            /* 请求可能已由渲染进程放弃 */
        }
        onDone();
        return true;
    }

    function handle(event, deviceList, callback) {
        if (event && typeof event.preventDefault === 'function') {
            event.preventDefault();
        }
        if (!current) {
            current = { devices: new Map(), timer: null, callback: callback };
        }
        /* 事件重复触发：只更新 callback 与设备列表，不取消会话 */
        current.callback = callback;
        (deviceList || []).forEach((device) => {
            if (device && device.deviceId) {
                const existing = current.devices.get(device.deviceId);
                current.devices.set(device.deviceId, {
                    deviceId: device.deviceId,
                    deviceName: device.deviceName || (existing && existing.deviceName) || '未命名设备'
                });
            }
        });
        onDevices(Array.from(current.devices.values()));
        clearTimer(current.timer);
        current.timer = setTimer(() => finish(''), timeoutMs);
    }

    return {
        handle: handle,
        finish: finish,
        cancel: function () {
            return finish('');
        },
        isActive: function () {
            return !!current;
        },
        deviceCount: function () {
            return current ? current.devices.size : 0;
        }
    };
}

module.exports = { createBluetoothChooser: createBluetoothChooser };