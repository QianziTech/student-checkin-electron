(function () {
    'use strict';
    /* Electron 渲染进程适配：复用 checkin-ble-core 的 Web Bluetooth 传输，协议逻辑零改动 */
    window.BleCheckIn = CheckInBle.createWebBluetoothCheckIn(navigator.bluetooth || null);
})();