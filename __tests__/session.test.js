/**
 * A session across a lost connection and across time in the background, driven through the
 * BLE mock.
 */
import {Buffer} from 'buffer';
import React from 'react';
import {Alert, Text} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {BleManager} from 'react-native-ble-plx';
import renderer, {act} from 'react-test-renderer';
import App from '../App';

jest.setTimeout(300000);

const manager = BleManager.mock.results[0].value;

// What the two command sequences look like on the wire at the given strength
const STOP = ['+', '-', '-'];
const start = strength => ['+', '-', '0', '5', '0', String(strength), 'D', 'E'];

const fakeDevice = (id = 'device-1') => {
  const device = {
    id,
    name: 'Pulsetto_1',
    sent: [],
    gone: false,
    latency: 0, // ms until a write is confirmed
    // Everything but the status queries
    commands: () => device.sent.filter(c => !['v', 'i', 'u', 'Q'].includes(c)),
    discoverAllServicesAndCharacteristics: jest.fn(async () => {}),
    monitorCharacteristicForService: jest.fn(),
  };
  const write = async (service, characteristic, data) => {
    if (device.gone) throw new Error(`Device ${id} is not connected`);
    device.sent.push(Buffer.from(data, 'base64').toString().trim());
    if (device.latency) await new Promise(resolve => setTimeout(resolve, device.latency));
  };
  device.writeCharacteristicWithResponseForService = write;
  device.writeCharacteristicWithoutResponseForService = write;
  return device;
};

const advance = ms => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

describe('a running session', () => {
  let tree, device;

  const find = label =>
    tree.root.findAllByType(Text).find(t => [].concat(t.props.children).join('') === label);

  const press = async (label, nth = 0) => {
    const text = tree.root.findAllByType(Text).filter(t => [].concat(t.props.children).join('') === label)[nth];
    let node = text;
    while (!node.props.onPress) node = node.parent;
    await act(async () => { node.props.onPress(); });
  };

  // The device goes out of reach: writes fail, scans find nothing
  const drop = async () => {
    device.gone = true;
    manager.startDeviceScan.mockImplementation(() => {});
    const onGone = manager.onDeviceDisconnected.mock.calls.at(-1)[1];
    await act(async () => { onGone(null, device); });
  };

  // The scan that is running finds these devices, or the next one does
  const scanFinds = async (...found) => {
    const report = callback => found.forEach(d => callback(null, d));
    manager.startDeviceScan.mockImplementation((uuids, options, callback) => report(callback));
    const running = manager.startDeviceScan.mock.calls.at(-1)[2];
    await act(async () => { report(running); });
  };

  // Out of reach for this long, then found again
  const dropFor = async ms => {
    await drop();
    await advance(ms);
    await scanFinds(device);
  };

  const strengthButton = label => press(label, 1); // the first one belongs to the timer

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await AsyncStorage.clear(); // the strength is remembered there
    ['log', 'warn', 'error'].forEach(m => jest.spyOn(console, m).mockImplementation(() => {}));
    device = fakeDevice();
    manager.connectToDevice.mockImplementation(async () => { device.gone = false; return device; });
    manager.startDeviceScan.mockImplementation((uuids, options, found) => found(null, device));
    await act(async () => { tree = renderer.create(<App />); });
    await advance(100);
    await press('▶ Start');
    await advance(3000);
    expect(device.sent).toContain('D');
    device.sent.length = 0;
  });

  afterEach(async () => {
    if (tree) await act(async () => tree.unmount());
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('sends the start sequence again after the connection came back', async () => {
    const onGone = manager.onDeviceDisconnected.mock.calls.at(-1)[1];
    await act(async () => { onGone(null, device); });
    await advance(6000);
    expect(device.sent).toEqual(expect.arrayContaining(['+', '-', 'D', 'E']));
  });

  it('looks for the device again when a write finds it gone', async () => {
    const scans = manager.startDeviceScan.mock.calls.length;
    device.gone = true;
    await advance(15000);
    expect(manager.startDeviceScan.mock.calls.length).toBeGreaterThan(scans);
  });

  it('ends on time even when the phone slept through it', async () => {
    jest.setSystemTime(Date.now() + 11 * 60 * 1000); // 10 minutes planned, no timer ran
    await advance(2000);
    expect(device.sent).toContain('-'); // only the stop sequence sends it
  });

  // A sequence takes about 2.3 seconds; try a stop in every pause of it
  const MOMENTS = [0, 100, 300, 800, 1300, 1800, 2100];

  it.each(MOMENTS)('Stop %i ms into the start sequence is the last word', async ms => {
    await press('■ Stop');
    await advance(1000);
    device.sent.length = 0;
    await press('▶ Start');
    await advance(ms);
    const before = device.commands();
    expect(before).toEqual(start(5).slice(0, before.length));
    await press('■ Stop');
    await advance(15000);
    expect(device.commands()).toEqual([...before, ...STOP]);
  });

  it.each(MOMENTS)('Stop %i ms into the resume sequence is the last word', async ms => {
    await dropFor(5000);
    await advance(ms);
    const before = device.commands();
    expect(before).toEqual(start(5).slice(0, before.length));
    await press('■ Stop');
    await advance(15000);
    expect(device.commands()).toEqual([...before, ...STOP]);
  });

  it('Stop while a write is still on its way is the last word', async () => {
    await press('■ Stop');
    await advance(1000);
    device.sent.length = 0;
    device.latency = 200;
    await press('▶ Start');
    await advance(1400);
    expect(device.commands()).toEqual(['+', '-', '0', '5']); // the 5 is not confirmed yet
    await press('■ Stop');
    await advance(15000);
    expect(device.commands()).toEqual(['+', '-', '0', '5', ...STOP]);
  });

  it('the timer running out during the resume sequence is the last word', async () => {
    await advance(589500); // 3 s were spent in the setup, so 7.5 s are left
    await drop();
    await advance(6000);
    device.sent.length = 0;
    await scanFinds(device);
    await advance(20000);
    const sent = device.commands();
    expect(sent.slice(-3)).toEqual(STOP);
    const begun = sent.slice(0, -3);
    expect(begun.length).toBeGreaterThan(2);
    expect(begun).toEqual(start(5).slice(0, begun.length));
    expect(begun).not.toContain('D');
  });

  it('can be stopped while disconnected, and the device gets the stop when it is back', async () => {
    await drop();
    await advance(5000);
    await press('■ Stop');
    await advance(5000);
    device.sent.length = 0;
    await scanFinds(device);
    await advance(15000);
    expect(device.commands()).toEqual(STOP);
  });

  it('a stop that failed because the device was just gone is sent when it is back', async () => {
    device.gone = true;
    await press('■ Stop');
    await advance(15000);
    expect(device.commands()).toEqual(STOP);
  });

  it('the time running out while disconnected stops the device when it is back', async () => {
    await advance(580000);
    device.sent.length = 0;
    await dropFor(25000);
    await advance(15000);
    expect(device.commands()).toEqual(STOP);
  });

  it('resumes after 25 seconds without a connection', async () => {
    await dropFor(25000);
    await advance(4000);
    expect(device.commands()).toEqual(start(5));
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('ends after more than 30 seconds without a connection and says so', async () => {
    await drop();
    await advance(32000);
    expect(Alert.alert).toHaveBeenCalledWith('Session Ended', expect.stringContaining('press Start'), expect.anything());
    expect(find('■ Stop')).toBeUndefined();
    await scanFinds(device);
    await advance(15000);
    expect(device.commands()).toEqual(STOP);
    device.sent.length = 0;
    await press('▶ Start');
    await advance(4000);
    expect(device.commands()).toEqual(start(5));
  });

  it('ends also when the phone slept through those 30 seconds', async () => {
    await drop();
    await advance(1500);
    jest.setSystemTime(Date.now() + 60000); // no timer ran
    await scanFinds(device);
    await advance(15000);
    expect(device.commands()).toEqual(STOP);
    expect(Alert.alert).toHaveBeenCalledTimes(1);
  });

  it('does not start another device nearby', async () => {
    const other = fakeDevice('device-2');
    manager.connectToDevice.mockImplementation(async id => {
      if (id === other.id) return other;
      device.gone = false;
      return device;
    });
    await drop();
    await advance(3000);
    await scanFinds(other, device);
    await advance(4000);
    expect(other.sent).toEqual([]);
    expect(device.commands()).toEqual(start(5));
  });

  it('the timer stops the connection that is there now, not the one from the start', async () => {
    const first = device;
    await drop();
    await advance(3000);
    device = fakeDevice();
    manager.connectToDevice.mockImplementation(async () => device);
    await scanFinds(device);
    await advance(600000);
    expect(first.commands()).toEqual([]);
    expect(device.commands().slice(-3)).toEqual(STOP);
  });

  it('a second dropout during the resume sequence does not mix two sequences', async () => {
    await dropFor(3000);
    await advance(800); // up to the short pulse at 5
    expect(device.commands().at(-1)).toBe('5');
    device.sent.length = 0;
    await drop();
    device.gone = false; // back at once
    await scanFinds(device);
    await advance(5000);
    expect(device.commands()).toEqual(start(5));
  });

  it('two scan results at once make one connection and one sequence', async () => {
    await drop();
    await advance(3000);
    const connections = manager.connectToDevice.mock.calls.length;
    await scanFinds(device, device);
    await advance(4000);
    expect(manager.connectToDevice.mock.calls.length).toBe(connections + 1);
    expect(device.commands()).toEqual(start(5));
  });

  it('setting the phone clock back does not make the session longer', async () => {
    jest.setSystemTime(Date.now() - 60 * 60 * 1000);
    await advance(300000);
    jest.setSystemTime(Date.now() + 200000); // then the phone slept for 200 s
    await advance(90000);
    expect(device.commands()).not.toContain('-');
    await advance(10000);
    expect(device.commands().slice(-3)).toEqual(STOP);
  });

  it('strength raised while disconnected is not applied, and the screen shows that', async () => {
    await drop();
    await advance(3000);
    await strengthButton('+');
    await strengthButton('+');
    expect(find('7')).toBeDefined();
    await scanFinds(device);
    await advance(4000);
    expect(device.commands()).toEqual(start(5));
    expect(find('5')).toBeDefined();
    expect(find('7')).toBeUndefined();
  });

  it('strength lowered while disconnected is applied', async () => {
    await drop();
    await advance(3000);
    await strengthButton('−');
    await scanFinds(device);
    await advance(4000);
    expect(device.commands()).toEqual(start(4));
  });

  it('closing the app while it waits to reconnect starts no new scan', async () => {
    await drop();
    const scans = manager.startDeviceScan.mock.calls.length;
    await act(async () => tree.unmount());
    tree = null;
    await advance(60000);
    expect(manager.startDeviceScan.mock.calls.length).toBe(scans);
  });

  it('closing the app during the resume sequence stops and releases the device', async () => {
    await dropFor(3000);
    await advance(800);
    const before = device.commands();
    manager.cancelDeviceConnection.mockClear();
    await act(async () => tree.unmount());
    tree = null;
    await advance(15000);
    expect(device.commands()).toEqual([...before, ...STOP]);
    expect(manager.cancelDeviceConnection).toHaveBeenCalledWith('device-1');
  });
});
