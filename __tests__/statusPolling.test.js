/**
 * Battery and charging status after connecting, driven through the BLE mock.
 */
import {Buffer} from 'buffer';
import React from 'react';
import {AppState} from 'react-native';
import {BleManager} from 'react-native-ble-plx';
import renderer, {act} from 'react-test-renderer';
import App from '../App';

const manager = BleManager.mock.results[0].value;

const fakeDevice = () => {
  const sent = [];
  const write = jest.fn(async (service, characteristic, data) => {
    sent.push(Buffer.from(data, 'base64').toString().trim());
  });
  return {
    id: 'device-1',
    name: 'Pulsetto_1',
    sent,
    discoverAllServicesAndCharacteristics: jest.fn(async () => {}),
    monitorCharacteristicForService: jest.fn(),
    writeCharacteristicWithResponseForService: write,
    writeCharacteristicWithoutResponseForService: write,
  };
};

const count = (list, value) => list.filter(x => x === value).length;
const advance = ms => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

describe('status polling', () => {
  let tree, device, onAppState;

  beforeEach(async () => {
    jest.useFakeTimers();
    ['log', 'warn', 'error'].forEach(m => jest.spyOn(console, m).mockImplementation(() => {}));
    jest.spyOn(AppState, 'addEventListener').mockImplementation((event, handler) => {
      onAppState = handler;
      return {remove: jest.fn()};
    });
    device = fakeDevice();
    manager.connectToDevice.mockResolvedValue(device);
    manager.startDeviceScan.mockImplementation((uuids, options, found) => found(null, device));
    await act(async () => { tree = renderer.create(<App />); });
    await advance(100);
  });

  afterEach(async () => {
    await act(async () => tree.unmount());
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('asks for battery and charging while connected and idle', async () => {
    expect(count(device.sent, 'Q')).toBe(1); // the query on connect
    await advance(30000);
    expect(count(device.sent, 'Q')).toBe(2);
    expect(count(device.sent, 'u')).toBe(2);
    await advance(30000);
    expect(count(device.sent, 'Q')).toBe(3);
  });

  it('asks again when the app comes back to the foreground', async () => {
    const before = count(device.sent, 'Q');
    await act(async () => { onAppState('active'); });
    await advance(0);
    expect(count(device.sent, 'Q')).toBe(before + 1);
  });

  it('stops asking once the device is gone', async () => {
    manager.startDeviceScan.mockImplementation(() => {});
    const onGone = manager.onDeviceDisconnected.mock.calls.at(-1)[1];
    await act(async () => { onGone(null, device); });
    const before = device.sent.length;
    await advance(65000);
    await act(async () => { onAppState('active'); });
    expect(device.sent.length).toBe(before);
  });
});
