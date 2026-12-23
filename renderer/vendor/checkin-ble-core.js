/*!
 * checkin-ble-core v0.1.0
 * 教师考勤路线 A：蓝牙签到核心库（帧协议 + 签到客户端 + Web Bluetooth 传输适配）。
 *
 * 从 Final-Group/student-checkin/bluetooth.js 抽取而来，协议常量与行为与原实现保持一致：
 *   - Service / SESSION / CHECKIN / RESULT UUID 不变
 *   - 4 字节帧头 [version][seq][total][len] + 每帧最多 16 字节负载，重组上限 256 字节
 *   - RESULT 固定 6 字节，state=2 为终态；轮询间隔 300ms，超时 20s
 *
 * 用法：
 *   浏览器（<script> 引入后 window.CheckInBle）或 Node（require）：
 *     var client = CheckInBle.createWebBluetoothCheckIn(navigator.bluetooth);
 *     client.connect().then(function (info) { ... client.submit({stuNo:'..', code:'123456'}) ... });
 *   其它宿主（如 WebView2 + 原生蓝牙桥）实现 transport 接口后：
 *     var client = new CheckInBle.BleCheckInClient(myTransport, options);
 *
 * transport 接口（由宿主适配）：
 *   supported(): boolean
 *   availability(): Promise<boolean>
 *   connect(options): Promise<connection>
 *     options = {serviceUuid, sessionUuid, checkinUuid, resultUuid}
 *     connection = {
 *       readSession(): Promise<DataView>,          // 16 字节原始令牌
 *       writeCheckin(frame: Uint8Array): Promise,  // Write With Response 语义
 *       readResult(): Promise<DataView>,           // 固定 6 字节结果帧
 *       disconnect(): void,
 *       onDisconnected(cb: function): void         // 可选
 *     }
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.CheckInBle = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    /* ==================== 协议常量 ==================== */
    var SERVICE_UUID = '7c5a3b20-6d8e-4f41-9b7a-2f6d1c8e5a01';
    var SESSION_UUID = '7c5a3b21-6d8e-4f41-9b7a-2f6d1c8e5a01';
    var CHECKIN_UUID = '7c5a3b22-6d8e-4f41-9b7a-2f6d1c8e5a01';
    var RESULT_UUID = '7c5a3b23-6d8e-4f41-9b7a-2f6d1c8e5a01';

    var PROTOCOL_VERSION = 1;
    var HEADER_SIZE = 4;
    var MAX_FRAME_PAYLOAD = 16;
    var MAX_TOTAL_PAYLOAD = 256;
    var SESSION_TOKEN_BYTES = 16;
    var RESULT_FRAME_SIZE = 6;
    var RESULT_POLL_INTERVAL_MS = 300;
    var RESULT_TIMEOUT_MS = 20000;

    var STATE_IDLE = 0;
    var STATE_PROCESSING = 1;
    var STATE_FINAL = 2;

    var RESULT_OK_PRESENT = 1;
    var RESULT_OK_LATE = 2;
    var RESULT_ALREADY = 3;
    var RESULT_NEEDS_TEACHER = 4;
    var RESULT_INVALID_CREDENTIALS = 5;
    var RESULT_ENTRY_CLOSED = 6;
    var RESULT_RATE_LIMITED = 7;
    var RESULT_BAD_REQUEST = 8;
    var RESULT_BUSY = 9;
    var RESULT_DB_ERROR = 10;

    var RESULT_MESSAGES = {};
    RESULT_MESSAGES[RESULT_OK_PRESENT] = '签到成功';
    RESULT_MESSAGES[RESULT_OK_LATE] = '签到成功（迟到）';
    RESULT_MESSAGES[RESULT_ALREADY] = '您已完成签到，无需重复提交';
    RESULT_MESSAGES[RESULT_NEEDS_TEACHER] = '该学生状态需由教师处理，请联系教师';
    RESULT_MESSAGES[RESULT_INVALID_CREDENTIALS] = '签到码或学号不匹配，请核对后重试';
    RESULT_MESSAGES[RESULT_ENTRY_CLOSED] = '当前签到入口已关闭或已过期';
    RESULT_MESSAGES[RESULT_RATE_LIMITED] = '提交过于频繁，请稍后重试';
    RESULT_MESSAGES[RESULT_BAD_REQUEST] = '请求格式不正确';
    RESULT_MESSAGES[RESULT_BUSY] = '上一条请求尚未完成，请稍后重试';
    RESULT_MESSAGES[RESULT_DB_ERROR] = '签到服务暂时不可用，请稍后重试';
    var RESULT_MESSAGE_DEFAULT = '签到服务暂时不可用，请稍后重试';

    /* ==================== 基础工具 ==================== */

    /* 接受 Uint8Array 或 DataView，返回小写十六进制字符串 */
    function toHex(bytesOrView) {
        var out = '';
        if (bytesOrView instanceof DataView) {
            for (var i = 0; i < bytesOrView.byteLength; i++) {
                var b = bytesOrView.getUint8(i);
                out += (b < 16 ? '0' : '') + b.toString(16);
            }
            return out;
        }
        for (var j = 0; j < bytesOrView.length; j++) {
            var v = bytesOrView[j];
            out += (v < 16 ? '0' : '') + v.toString(16);
        }
        return out;
    }

    function hexToBytes(hex) {
        if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
            throw new Error('非法十六进制字符串');
        }
        var bytes = new Uint8Array(hex.length / 2);
        for (var i = 0; i < bytes.length; i++) {
            bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
        }
        return bytes;
    }

    function utf8Encode(str) {
        if (typeof TextEncoder !== 'undefined') {
            return new TextEncoder().encode(str);
        }
        var out = [];
        for (var i = 0; i < str.length; i++) {
            var c = str.charCodeAt(i);
            if (c < 0x80) {
                out.push(c);
            } else if (c < 0x800) {
                out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
            } else {
                out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
            }
        }
        return new Uint8Array(out);
    }

    var BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

    function base64Encode(bytes) {
        var out = '';
        var i = 0;
        while (i < bytes.length) {
            var b0 = bytes[i++];
            var has1 = i < bytes.length;
            var b1 = has1 ? bytes[i++] : 0;
            var has2 = i < bytes.length;
            var b2 = has2 ? bytes[i++] : 0;
            out += BASE64_CHARS.charAt(b0 >> 2);
            out += BASE64_CHARS.charAt(((b0 & 3) << 4) | (b1 >> 4));
            out += has1 ? BASE64_CHARS.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '=';
            out += has2 ? BASE64_CHARS.charAt(b2 & 63) : '=';
        }
        return out;
    }

    function base64Decode(str) {
        if (typeof str !== 'string') {
            throw new Error('base64 解码需要字符串');
        }
        var clean = str.replace(/[^A-Za-z0-9+/]/g, '');
        var pad = str.indexOf('=') >= 0 ? str.length - str.indexOf('=') : 0;
        var out = [];
        for (var i = 0; i < clean.length; i += 4) {
            var c0 = BASE64_CHARS.indexOf(clean.charAt(i));
            var c1 = BASE64_CHARS.indexOf(clean.charAt(i + 1));
            var c2 = clean.charAt(i + 2) ? BASE64_CHARS.indexOf(clean.charAt(i + 2)) : 0;
            var c3 = clean.charAt(i + 3) ? BASE64_CHARS.indexOf(clean.charAt(i + 3)) : 0;
            if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
                throw new Error('非法 base64 内容');
            }
            out.push((c0 << 2) | (c1 >> 4));
            if (i + 2 < clean.length) {
                out.push(((c1 & 15) << 4) | (c2 >> 2));
            }
            if (i + 3 < clean.length) {
                out.push(((c2 & 3) << 6) | c3);
            }
        }
        if (pad) {
            /* 填充只影响末字节的省略，上面已按 clean 长度处理 */
        }
        return new Uint8Array(out);
    }

    function bytesToDataView(bytes) {
        if (bytes instanceof DataView) {
            return bytes;
        }
        if (bytes instanceof ArrayBuffer) {
            return new DataView(bytes);
        }
        return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }

    /* 16 字节随机 requestId 的 32 位十六进制；优先使用传入的 crypto（或全局 crypto） */
    function newRequestId(cryptoObj) {
        var c = cryptoObj || (typeof crypto !== 'undefined' ? crypto : null);
        var bytes = new Uint8Array(16);
        if (c && typeof c.getRandomValues === 'function') {
            c.getRandomValues(bytes);
        } else {
            for (var i = 0; i < bytes.length; i++) {
                bytes[i] = Math.floor(Math.random() * 256);
            }
        }
        return toHex(bytes);
    }

    /* ==================== 帧协议 ==================== */

    /* 把 UTF-8 负载字节切成若干帧，每帧：4 字节帧头 + 最多 16 字节负载 */
    function splitFrames(bytes) {
        var data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        var total = Math.ceil(data.length / MAX_FRAME_PAYLOAD);
        var frames = [];
        for (var seq = 0; seq < total; seq++) {
            var offset = seq * MAX_FRAME_PAYLOAD;
            var len = Math.min(MAX_FRAME_PAYLOAD, data.length - offset);
            var frame = new Uint8Array(HEADER_SIZE + len);
            frame[0] = PROTOCOL_VERSION;
            frame[1] = seq;
            frame[2] = total;
            frame[3] = len;
            frame.set(data.subarray(offset, offset + len), HEADER_SIZE);
            frames.push(frame);
        }
        return frames;
    }

    /* CHECKIN JSON 字段顺序固定：token、stuNo、code、requestId */
    function buildCheckInJson(payload) {
        return JSON.stringify({
            token: payload.token,
            stuNo: payload.stuNo,
            code: payload.code,
            requestId: payload.requestId
        });
    }

    /* 解析固定 6 字节 RESULT 帧：[version][requestSeq][state][resultCode][status][reserved] */
    function parseResultFrame(value) {
        var view = bytesToDataView(value);
        if (!view || view.byteLength !== RESULT_FRAME_SIZE) {
            return {valid: false, isFinal: false, reason: 'BAD_LENGTH'};
        }
        if (view.getUint8(0) !== PROTOCOL_VERSION) {
            return {valid: false, isFinal: false, reason: 'BAD_VERSION'};
        }
        var state = view.getUint8(2);
        return {
            valid: true,
            version: view.getUint8(0),
            requestSeq: view.getUint8(1),
            state: state,
            isFinal: state === STATE_FINAL,
            resultCode: view.getUint8(3),
            status: view.getUint8(4),
            reserved: view.getUint8(5)
        };
    }

    function describeResult(resultCode) {
        return RESULT_MESSAGES[resultCode] || RESULT_MESSAGE_DEFAULT;
    }

    function isOkResultCode(code) {
        return code === RESULT_OK_PRESENT || code === RESULT_OK_LATE || code === RESULT_ALREADY;
    }

    /* ==================== 签到客户端 ==================== */

    function BleCheckInClient(transport, options) {
        if (!transport) {
            throw new Error('BleCheckInClient 需要提供 transport');
        }
        options = options || {};
        this._transport = transport;
        this._pollIntervalMs = options.pollIntervalMs != null ? options.pollIntervalMs : RESULT_POLL_INTERVAL_MS;
        this._timeoutMs = options.timeoutMs != null ? options.timeoutMs : RESULT_TIMEOUT_MS;
        this._sleep = options.sleep || function (ms) {
            return new Promise(function (resolve) {
                setTimeout(resolve, ms);
            });
        };
        this._crypto = options.crypto || null;
        this._connection = null;
        this._token = '';
        this._busy = false;
        this._disconnectedListeners = [];
        this._now = options.now || function () { return Date.now(); };
    }

    BleCheckInClient.prototype.supported = function () {
        try {
            return !!(this._transport && typeof this._transport.supported === 'function'
                && this._transport.supported());
        } catch (e) {
            return false;
        }
    };

    BleCheckInClient.prototype.availability = function () {
        if (!this._transport || typeof this._transport.availability !== 'function') {
            return Promise.resolve(this.supported());
        }
        try {
            return Promise.resolve(this._transport.availability()).catch(function () {
                return true;
            });
        } catch (e) {
            return Promise.resolve(false);
        }
    };

    BleCheckInClient.prototype.isConnected = function () {
        return !!(this._connection && this._token);
    };

    BleCheckInClient.prototype._reset = function () {
        this._connection = null;
        this._token = '';
        this._busy = false;
    };

    BleCheckInClient.prototype._handleDisconnected = function (connection) {
        if (this._connection !== connection) {
            return;
        }
        this._reset();
        for (var i = 0; i < this._disconnectedListeners.length; i++) {
            try {
                this._disconnectedListeners[i]();
            } catch (e) {
                /* 单个监听器异常不影响其余回调 */
            }
        }
    };

    BleCheckInClient.prototype.connect = function () {
        var self = this;
        if (!this.supported()) {
            return Promise.reject(new Error('当前运行环境不支持蓝牙连接'));
        }
        if (this.isConnected()) {
            return Promise.resolve({token: this._token, reused: true});
        }
        return Promise.resolve().then(function () {
            return self._transport.connect({
                serviceUuid: SERVICE_UUID,
                sessionUuid: SESSION_UUID,
                checkinUuid: CHECKIN_UUID,
                resultUuid: RESULT_UUID
            });
        }).then(function (connection) {
            if (!connection) {
                throw new Error('蓝牙连接未返回会话');
            }
            self._connection = connection;
            if (typeof connection.onDisconnected === 'function') {
                connection.onDisconnected(function () {
                    self._handleDisconnected(connection);
                });
            }
            return connection.readSession();
        }).then(function (value) {
            if (!value || value.byteLength !== SESSION_TOKEN_BYTES) {
                throw new Error('教师端蓝牙入口未开启或已关闭');
            }
            self._token = toHex(bytesToDataView(value));
            return {token: self._token, reused: false};
        }).catch(function (error) {
            self.disconnect();
            throw error;
        });
    };

    BleCheckInClient.prototype._pollResult = function (connection) {
        var self = this;
        var deadline = this._now() + this._timeoutMs;
        function readOnce() {
            return connection.readResult().then(function (value) {
                var frame = parseResultFrame(value);
                if (frame.valid && frame.isFinal) {
                    return {
                        done: true,
                        resultCode: frame.resultCode,
                        status: frame.status,
                        requestSeq: frame.requestSeq,
                        message: describeResult(frame.resultCode),
                        ok: isOkResultCode(frame.resultCode)
                    };
                }
                if (self._now() >= deadline) {
                    return {
                        done: true,
                        resultCode: 0,
                        status: 0,
                        requestSeq: 0,
                        message: '等待教师端结果超时，请重新连接后重试',
                        ok: false,
                        timeout: true
                    };
                }
                return self._sleep(self._pollIntervalMs).then(readOnce);
            });
        }
        return readOnce();
    };

    BleCheckInClient.prototype.submit = function (payload) {
        var self = this;
        if (!this.isConnected()) {
            return Promise.reject(new Error('尚未连接教师蓝牙'));
        }
        if (this._busy) {
            return Promise.reject(new Error('上一条请求尚未完成'));
        }
        var connection = this._connection;
        var token = this._token;
        var json = buildCheckInJson({
            token: token,
            stuNo: payload.stuNo,
            code: payload.code,
            requestId: newRequestId(this._crypto)
        });
        var bytes = utf8Encode(json);
        if (bytes.length === 0 || bytes.length > MAX_TOTAL_PAYLOAD) {
            return Promise.reject(new Error('请求内容超过 256 字节上限'));
        }
        var frames = splitFrames(bytes);
        this._busy = true;
        var chain = Promise.resolve();
        frames.forEach(function (frame) {
            chain = chain.then(function () {
                return connection.writeCheckin(frame);
            });
        });
        var finishBusy = function () {
            self._busy = false;
        };
        return chain
            .then(function () {
                return self._pollResult(connection);
            })
            .then(function (result) {
                result.frameCount = frames.length;
                finishBusy();
                return result;
            }, function (error) {
                finishBusy();
                throw error;
            });
    };

    BleCheckInClient.prototype.disconnect = function () {
        var connection = this._connection;
        this._reset();
        if (connection && typeof connection.disconnect === 'function') {
            try {
                connection.disconnect();
            } catch (e) {
                /* 断开失败不影响后续状态 */
            }
        }
    };

    BleCheckInClient.prototype.onDisconnected = function (listener) {
        if (typeof listener === 'function') {
            this._disconnectedListeners.push(listener);
        }
    };

    BleCheckInClient.prototype.describe = describeResult;

    /* ==================== Web Bluetooth 传输适配（Chrome / Edge / Electron 渲染进程） ==================== */

    function createWebBluetoothTransport(bluetoothObj) {
        var bt = bluetoothObj;
        if (bt === undefined) {
            bt = (typeof navigator !== 'undefined' && navigator.bluetooth) ? navigator.bluetooth : null;
        }
        return {
            supported: function () {
                if (typeof isSecureContext !== 'undefined' && !isSecureContext) {
                    return false;
                }
                return !!(bt && typeof bt.requestDevice === 'function');
            },
            availability: function () {
                if (!bt) {
                    return Promise.resolve(false);
                }
                if (typeof bt.getAvailability === 'function') {
                    return bt.getAvailability().catch(function () {
                        return true;
                    });
                }
                return Promise.resolve(true);
            },
            connect: function (options) {
                if (!bt || typeof bt.requestDevice !== 'function') {
                    return Promise.reject(new Error('当前运行环境不支持 Web Bluetooth'));
                }
                var device = null;
                var gatt = null;
                return bt.requestDevice({filters: [{services: [options.serviceUuid]}]})
                    .then(function (selected) {
                        device = selected;
                        return device.gatt.connect();
                    })
                    .then(function (server) {
                        gatt = server;
                        return server.getPrimaryService(options.serviceUuid);
                    })
                    .then(function (service) {
                        return Promise.all([
                            service.getCharacteristic(options.sessionUuid),
                            service.getCharacteristic(options.checkinUuid),
                            service.getCharacteristic(options.resultUuid)
                        ]);
                    })
                    .then(function (chars) {
                        var sessionChar = chars[0];
                        var checkinChar = chars[1];
                        var resultChar = chars[2];
                        return {
                            readSession: function () {
                                return sessionChar.readValue();
                            },
                            writeCheckin: function (frame) {
                                return checkinChar.writeValueWithResponse(frame);
                            },
                            readResult: function () {
                                return resultChar.readValue();
                            },
                            disconnect: function () {
                                try {
                                    if (device && device.gatt && device.gatt.connected) {
                                        device.gatt.disconnect();
                                    }
                                } catch (e) {
                                    /* 忽略断开异常 */
                                }
                            },
                            onDisconnected: function (cb) {
                                if (device && typeof device.addEventListener === 'function') {
                                    device.addEventListener('gattserverdisconnected', function () {
                                        cb();
                                    });
                                }
                            }
                        };
                    })
                    .catch(function (error) {
                        try {
                            if (device && device.gatt && device.gatt.connected) {
                                device.gatt.disconnect();
                            }
                        } catch (e) {
                            /* 忽略清理异常 */
                        }
                        throw error;
                    });
            }
        };
    }

    function createWebBluetoothCheckIn(bluetoothObj, options) {
        return new BleCheckInClient(createWebBluetoothTransport(bluetoothObj), options);
    }

    /* ==================== 导出 ==================== */
    return {
        // 常量
        SERVICE_UUID: SERVICE_UUID,
        SESSION_UUID: SESSION_UUID,
        CHECKIN_UUID: CHECKIN_UUID,
        RESULT_UUID: RESULT_UUID,
        PROTOCOL_VERSION: PROTOCOL_VERSION,
        HEADER_SIZE: HEADER_SIZE,
        MAX_FRAME_PAYLOAD: MAX_FRAME_PAYLOAD,
        MAX_TOTAL_PAYLOAD: MAX_TOTAL_PAYLOAD,
        SESSION_TOKEN_BYTES: SESSION_TOKEN_BYTES,
        RESULT_FRAME_SIZE: RESULT_FRAME_SIZE,
        RESULT_POLL_INTERVAL_MS: RESULT_POLL_INTERVAL_MS,
        RESULT_TIMEOUT_MS: RESULT_TIMEOUT_MS,
        STATE_IDLE: STATE_IDLE,
        STATE_PROCESSING: STATE_PROCESSING,
        STATE_FINAL: STATE_FINAL,
        RESULT_OK_PRESENT: RESULT_OK_PRESENT,
        RESULT_OK_LATE: RESULT_OK_LATE,
        RESULT_ALREADY: RESULT_ALREADY,
        RESULT_NEEDS_TEACHER: RESULT_NEEDS_TEACHER,
        RESULT_INVALID_CREDENTIALS: RESULT_INVALID_CREDENTIALS,
        RESULT_ENTRY_CLOSED: RESULT_ENTRY_CLOSED,
        RESULT_RATE_LIMITED: RESULT_RATE_LIMITED,
        RESULT_BAD_REQUEST: RESULT_BAD_REQUEST,
        RESULT_BUSY: RESULT_BUSY,
        RESULT_DB_ERROR: RESULT_DB_ERROR,
        // 纯函数
        toHex: toHex,
        hexToBytes: hexToBytes,
        utf8Encode: utf8Encode,
        base64Encode: base64Encode,
        base64Decode: base64Decode,
        newRequestId: newRequestId,
        splitFrames: splitFrames,
        buildCheckInJson: buildCheckInJson,
        parseResultFrame: parseResultFrame,
        describeResult: describeResult,
        isOkResultCode: isOkResultCode,
        // 客户端与传输
        BleCheckInClient: BleCheckInClient,
        createWebBluetoothTransport: createWebBluetoothTransport,
        createWebBluetoothCheckIn: createWebBluetoothCheckIn
    };
});