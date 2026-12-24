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
    expect(device.commands()).toEqual(['+', '-', '0', '4', '0', '4', 'D', 'E']);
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

  const setTo2 = async () => { for (let i = 0; i < 3; i++) await strengthButton('−'); device.sent.length = 0; };

  it('resume never exceeds the strength on screen', async () => {
    await setTo2();
    await dropFor(5000);
    await advance(4000);
    const levels = device.commands().filter(c => /^\d$/.test(c)).map(Number);
    expect(device.commands()).toContain('D');
    expect(Math.max(...levels)).toBeLessThanOrEqual(2);
  });

  it('strength raised after the link died but before it was reported', async () => {
    device.gone = true;                       // out of range, no event yet
    manager.startDeviceScan.mockImplementation(() => {});
    await strengthButton('+');                // write fails: this is what reports the loss
    await advance(5000);
    device.sent.length = 0;
    await scanFinds(device);
    await advance(4000);
    expect(device.commands()).toEqual(start(5));
  });

  it('a stop still completes when the app closes right after Stop', async () => {
    device.latency = 50;
    manager.cancelDeviceConnection.mockImplementation(async () => { device.gone = true; });
    await press('■ Stop');
    await act(async () => tree.unmount());
    tree = null;
    await advance(2000);
    manager.cancelDeviceConnection.mockResolvedValue(null);
    expect(device.commands().slice(-3)).toEqual(STOP);
  });

  it('a stop refused by a live connection is tried again', async () => {
    const write = device.writeCharacteristicWithResponseForService;
    let refuse = 3;
    device.writeCharacteristicWithResponseForService = async (...a) => {
      if (refuse-- > 0) throw new Error('Characteristic 6e400002 write failed for device device-1');
      return write(...a);
    };
    await press('■ Stop');
    await advance(60000);
    expect(device.commands()).toEqual(STOP);
  });

  it('an owed stop goes to its device although another one is nearby', async () => {
    const other = fakeDevice('device-2');
    manager.connectToDevice.mockImplementation(async id => {
      if (id === other.id) return other;
      device.gone = false; return device;
    });
    await drop();
    await advance(3000);
    await press('■ Stop');
    device.sent.length = 0;
    await scanFinds(other, device);
    await advance(20000);
    expect(device.commands()).toEqual(STOP);
  });

  it('looks again after a scan error (Bluetooth off and on)', async () => {
    await drop();
    manager.startDeviceScan.mockImplementation((u, o, cb) => cb(new Error('BluetoothLE is powered off'), null));
    await advance(1500);
    manager.startDeviceScan.mockImplementation((u, o, cb) => cb(null, device)); // on again
    device.gone = false;
    device.sent.length = 0;
    await advance(120000);
    expect(device.commands().length).toBeGreaterThan(0); // resume, or at least the stop
  });

  it('closing while the reconnect is under way still stops the device', async () => {
    await drop();
    await advance(3000);
    let done;
    manager.connectToDevice.mockImplementation(() => new Promise(r => { done = () => { device.gone = false; r(device); }; }));
    await scanFinds(device);
    device.sent.length = 0;
    await act(async () => tree.unmount());
    tree = null;
    await act(async () => done());
    await advance(5000);
    expect(device.commands()).toEqual(STOP);
  });

  it('a dropout during the pulse does not leave the device above the screen', async () => {
    await setTo2();
    await dropFor(3000);
    await advance(900);
    await drop();
    await advance(40000);
    expect(Number(device.commands().filter(c => /^\d$/.test(c)).at(-1))).toBeLessThanOrEqual(2);
  });

  const NOT_STOPPED = 'Not stopped yet, waiting for the device. Take it off if you still feel it.';

  it('says that the device is not stopped until the stop got through', async () => {
    await drop();
    await advance(3000);
    expect(find(NOT_STOPPED)).toBeUndefined();
    await press('■ Stop');
    expect(find(NOT_STOPPED)).toBeDefined();
    await scanFinds(device);
    await advance(1000);
    expect(find(NOT_STOPPED)).toBeUndefined();
  });

  it('a stop that is always refused drops the connection, says so once and goes on trying', async () => {
    const write = device.writeCharacteristicWithResponseForService;
    device.writeCharacteristicWithResponseForService = async () => { throw new Error('write failed'); };
    manager.cancelDeviceConnection.mockClear();
    await press('■ Stop');
    await advance(20000);
    expect(manager.cancelDeviceConnection.mock.calls.length).toBeGreaterThan(1);
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    expect(Alert.alert).toHaveBeenCalledWith('Device Not Stopped', expect.anything(), expect.anything());
    expect(find(NOT_STOPPED)).toBeDefined();
    device.sent.length = 0;
    device.writeCharacteristicWithResponseForService = write;
    await advance(10000);
    expect(device.commands()).toEqual(STOP);
    expect(find(NOT_STOPPED)).toBeUndefined();
  });

  it('closing the app during repeated stops sends one clean stop', async () => {
    const write = device.writeCharacteristicWithResponseForService;
    let refuse = 3;
    device.writeCharacteristicWithResponseForService = async (...a) => {
      if (refuse-- > 0) throw new Error('write failed');
      return write(...a);
    };
    await press('■ Stop');
    await act(async () => tree.unmount());
    tree = null;
    await advance(10000);
    expect(device.commands()).toEqual(STOP);
    const sent = device.sent.length;
    await advance(60000);
    expect(device.sent.length).toBe(sent); // no polling is left behind
  });

  it('shows one alert while Bluetooth stays off, and resumes when it is back in time', async () => {
    await drop();
    manager.startDeviceScan.mockImplementation((u, o, cb) => cb(new Error('BluetoothLE is powered off'), null));
    await advance(20000);
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    manager.startDeviceScan.mockImplementation((u, o, cb) => cb(null, device));
    await advance(9000);
    expect(device.commands()).toEqual(start(5));
  });

  it('closing the app while the device is away tries once more to stop it', async () => {
    await drop();
    await advance(3000);
    await act(async () => tree.unmount());
    tree = null;
    await advance(5000);
    expect(device.commands()).toEqual(STOP);
    expect(manager.cancelDeviceConnection).toHaveBeenLastCalledWith('device-1');
  });

  it('connects to another device when the one to stop stays away', async () => {
    const other = fakeDevice('device-2');
    manager.connectToDevice.mockImplementation(async () => other);
    await drop();
    await advance(33000); // the session has ended by itself
    await scanFinds(other);
    expect(other.sent).toEqual([]);
    await advance(20000);
    await scanFinds(other);
    await advance(1000);
    expect(other.sent).toContain('Q');
    expect(other.commands()).toEqual([]);
    expect(find(NOT_STOPPED)).toBeDefined();
  });

  it('strength lowered and raised again while disconnected stays at the lower one', async () => {
    await drop();
    await advance(3000);
    await strengthButton('−');
    await strengthButton('−');
    await strengthButton('+');
    await scanFinds(device);
    await advance(4000);
    expect(device.commands()).toEqual(['+', '-', '0', '3', '0', '3', 'D', 'E']);
  });

  it('strength raised during the session is kept on resume', async () => {
    await strengthButton('+');
    device.sent.length = 0;
    await dropFor(3000);
    await advance(4000);
    expect(device.commands()).toEqual(start(6));
  });

  it('a double tap on Stop does not start a new session', async () => {
    await press('■ Stop');
    await advance(300);
    await press('▶ Start');
    await advance(5000);
    expect(device.commands()).toEqual(STOP);
    await press('▶ Start');
    await advance(4000);
    expect(device.commands()).toEqual([...STOP, ...start(5)]);
  });

  it('lets a device go when its services cannot be read, then connects again', async () => {
    device.discoverAllServicesAndCharacteristics.mockRejectedValueOnce(new Error('discovery failed'));
    manager.cancelDeviceConnection.mockClear();
    await dropFor(3000);
    expect(manager.cancelDeviceConnection).toHaveBeenCalledWith('device-1');
    await advance(8000);
    expect(device.commands()).toEqual(start(5));
  });
});
