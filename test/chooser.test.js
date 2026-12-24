'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createBluetoothChooser } = require('../chooser.js');

function fakeEvent() {
    return { prevented: false, preventDefault() { this.prevented = true; } };
}

function setup(extra = {}) {
    const deviceUpdates = [];
    let done = 0;
    const chooser = createBluetoothChooser(Object.assign({
        onDevices: (devices) => deviceUpdates.push(devices),
        onDone: () => done++,
        timeoutMs: 50
    }, extra));
    return { chooser, deviceUpdates, getDone: () => done };
}

test('扫描更新多次触发事件时不取消旧 callback，选择后调用最新 callback', () => {
    const { chooser, deviceUpdates, getDone } = setup();
    const calls1 = [];
    const calls2 = [];
    const calls3 = [];
    const e1 = fakeEvent();
    chooser.handle(e1, [{ deviceId: 'a', deviceName: '教师平板' }], (id) => calls1.push(id));
    chooser.handle(fakeEvent(), [{ deviceId: 'a', deviceName: '教师平板' }, { deviceId: 'b', deviceName: '教师手机' }], (id) => calls2.push(id));
    chooser.handle(fakeEvent(), [{ deviceId: 'a' }, { deviceId: 'b' }, { deviceId: 'c', deviceName: '备用机' }], (id) => calls3.push(id));

    assert.equal(e1.prevented, true, '必须 preventDefault 接管选择');
    assert.equal(chooser.isActive(), true);
    assert.equal(deviceUpdates.length, 3);
    assert.equal(deviceUpdates[2].length, 3);
    assert.deepEqual(deviceUpdates[1][0], { deviceId: 'a', deviceName: '教师平板' });
    assert.equal(deviceUpdates[2][0].deviceName, '教师平板', '后续事件缺名字时沿用已有名称');

    assert.equal(chooser.finish('b'), true);
    assert.deepEqual(calls1, [], '旧 callback 绝不能被取消（空字符串）');
    assert.deepEqual(calls2, [], '旧 callback 也不能被选中');
    assert.deepEqual(calls3, ['b'], '只调用最新事件的 callback，且带所选 deviceId');
    assert.equal(chooser.isActive(), false);
    assert.equal(getDone(), 1);
});

test('用户取消与超时都只回调一次空字符串，之后事件可开启新会话', () => {
    const { chooser, getDone } = setup();
    const calls = [];
    chooser.handle(fakeEvent(), [], (id) => calls.push(id));
    assert.equal(chooser.cancel(), true);
    assert.equal(chooser.cancel(), false, '会话已结束时 cancel 幂等返回 false，不重复回调');
    assert.deepEqual(calls, ['']);

    const calls2 = [];
    chooser.handle(fakeEvent(), [{ deviceId: 'x' }], (id) => calls2.push(id));
    chooser.finish(null);
    assert.deepEqual(calls2, ['']);
    assert.equal(getDone(), 2);
});

test('超时自动以空字符串结束会话', async () => {
    const { chooser } = setup({ timeoutMs: 15 });
    const calls = [];
    chooser.handle(fakeEvent(), [{ deviceId: 'a' }], (id) => calls.push(id));
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(calls, ['']);
    assert.equal(chooser.isActive(), false);
});

test('会话结束后迟到的 finish 调用无副作用', () => {
    const { chooser, getDone } = setup();
    const calls = [];
    chooser.handle(fakeEvent(), [{ deviceId: 'a' }], (id) => calls.push(id));
    chooser.finish('a');
    assert.equal(chooser.finish('b'), false);
    assert.deepEqual(calls, ['a']);
    assert.equal(getDone(), 1);
});