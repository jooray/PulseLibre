/**
 * A session across a lost connection and across time in the background, driven through the
 * BLE mock.
 */
import {Buffer} from 'buffer';
import React from 'react';
import {Text} from 'react-native';
import {BleManager} from 'react-native-ble-plx';
import renderer, {act} from 'react-test-renderer';
import App from '../App';

jest.setTimeout(300000);

const manager = BleManager.mock.results[0].value;

const fakeDevice = () => {
  const device = {
    id: 'device-1',
    name: 'Pulsetto_1',
    sent: [],
    gone: false,
    discoverAllServicesAndCharacteristics: jest.fn(async () => {}),
    monitorCharacteristicForService: jest.fn(),
  };
  const write = async (service, characteristic, data) => {
    if (device.gone) throw new Error('Device device-1 is not connected');
    device.sent.push(Buffer.from(data, 'base64').toString().trim());
  };
  device.writeCharacteristicWithResponseForService = write;
  device.writeCharacteristicWithoutResponseForService = write;
  return device;
};

const advance = ms => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

describe('a running session', () => {
  let tree, device;

  const press = async label => {
    const text = tree.root.findAllByType(Text).find(t => [].concat(t.props.children).join('') === label);
    let node = text;
    while (!node.props.onPress) node = node.parent;
    await act(async () => { node.props.onPress(); });
  };

  beforeEach(async () => {
    jest.useFakeTimers();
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
    await act(async () => tree.unmount());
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
});
