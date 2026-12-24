import React, { useState, useEffect, useRef } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  useColorScheme,
  Platform,
  Alert,
  ActivityIndicator,
  AppState,
  SafeAreaView,
  StatusBar,
  Modal,
  ScrollView,
  FlatList,
  Linking,
} from 'react-native';
import Slider from '@react-native-community/slider';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { BleManager } from 'react-native-ble-plx';
import {
  request,
  requestMultiple,
  check,
  checkMultiple,
  PERMISSIONS,
  RESULTS,
  openSettings,
} from 'react-native-permissions';
import { Buffer } from 'buffer'; // Import Buffer for base64 encoding
import KeepAwake from 'react-native-keep-awake';
import SupportAsk from './support/SupportAsk';
import * as Support from './support/engine';

// Initialize BLE Manager
const manager = new BleManager();

// BLE Constants
const DEVICE_NAME_PREFIX = 'Pulsetto';
const UART_SERVICE_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const UART_RX_CHAR_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'; // Write
const UART_TX_CHAR_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // Notify

// Battery Voltage Constants (from official APK: 3.5V=0%, 3.9V=100%)
const BATTERY_FULL_VOLTAGE = 3.9;
const BATTERY_EMPTY_VOLTAGE = 3.5;

// Keep-alive constants
const KEEPALIVE_INTERVAL = 10000; // Send keepalive every 10 seconds
const STATUS_POLL_INTERVAL = 30000; // Poll battery status every 30 seconds (idle)
const SESSION_POLL_INTERVAL = 3000; // Poll battery status every 3 seconds (during session)

// A session goes on by itself only when the connection is back within this time
const RESUME_WINDOW = 30000;
// While a device has not received its stop, others are ignored for this long
const PREFER_OWED_WINDOW = 20000;
// A stop the device refuses is tried this many times before the connection is dropped
const STOP_ATTEMPTS = 4;
const STOP_RETRY_DELAY = 500;
// Start does nothing this soon after a session: it would be the second tap of a double tap on Stop
const START_GUARD = 1000;
// Android refuses more than five scan starts in 30 seconds
const SCAN_RETRY_DELAY = 7000;

// Persistent storage keys
const STORAGE_KEY_STRENGTH = '@pulselibre/strength';
const STORAGE_KEY_TIMER = '@pulselibre/timer';
const STORAGE_KEY_SESSIONS = '@pulselibre/sessions';
const STORAGE_KEY_DAILY_GOAL = '@pulselibre/dailyGoal';
const STORAGE_KEY_SUPPORT = 'support.v1';
const DEFAULT_DAILY_GOAL = 2;
// Minimum runtime (seconds) for a session to count toward the daily goal
const MIN_COUNTING_SECONDS = 60;
const DAY_LABELS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

// Predefined session programs — each just sets a default duration;
// the device behaves identically regardless of program (see README).
const PROGRAMS = [
  { name: 'Stress', minutes: 4 },
  { name: 'Anxiety', minutes: 6 },
  { name: 'Sleep', minutes: 10 },
  { name: 'Burnout', minutes: 6 },
  { name: 'Pain', minutes: 20 },
  { name: 'Head Pain', minutes: 6 },
  { name: 'Inflammation', minutes: 4 },
  { name: 'Gut Health', minutes: 5 },
  { name: 'Personal', minutes: 8 },
];

// Helper: sleep for ms milliseconds
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Helper: start of week (Monday) at 00:00 for the given date
const startOfWeekMonday = date => {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const dayOfWeek = d.getDay(); // 0=Sun .. 6=Sat
  const offset = (dayOfWeek + 6) % 7; // Mon=0 .. Sun=6
  d.setDate(d.getDate() - offset);
  return d;
};

const isSameDay = (a, b) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

const countSessionsOnDay = (sessions, day) => {
  const start = new Date(day);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return sessions.filter(s => {
    const t = new Date(s.startTime);
    return t >= start && t < end && (s.actualSeconds ?? 0) >= MIN_COUNTING_SECONDS;
  }).length;
};

const formatSessionDate = iso => {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const timeStr = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (isSameDay(d, today)) return `Today, ${timeStr}`;
  if (isSameDay(d, yesterday)) return `Yesterday, ${timeStr}`;
  return `${d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}, ${timeStr}`;
};

const formatDuration = seconds => {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  if (m === 0) return `${s}s`;
  if (s === 0) return `${m}m`;
  return `${m}m ${s}s`;
};

// Defined at module scope so FlatList does not see a new component type each render.
// The separator is a plain spacer, so it needs nothing from the themed styles.
const staticStyles = StyleSheet.create({
  logSeparator: {
    height: 8,
  },
});

const LogSeparator = () => <View style={staticStyles.logSeparator} />;

const App = () => {
  // State Variables
  const [timer, setTimer] = useState(10); // Timer in minutes
  const [selectedProgram, setSelectedProgram] = useState(null); // Selected program name
  const [strength, setStrength] = useState(5); // Default strength
  const [battery, setBattery] = useState(null); // Battery level
  const [charging, setCharging] = useState(null); // Charging status
  const [scanning, setScanning] = useState(false); // Scanning state
  const [connectedDevice, setConnectedDevice] = useState(null); // Connected device
  const [isRunning, setIsRunning] = useState(false); // Timer running state
  const [remainingTime, setRemainingTime] = useState(0); // Remaining time in seconds
  // Value is unused (appStateRef holds the live value); the setter still drives re-renders.
  const [, setAppState] = useState(AppState.currentState);

  // Session log + daily goal
  const [sessions, setSessions] = useState([]);
  const [dailyGoal, setDailyGoal] = useState(DEFAULT_DAILY_GOAL);
  const [showLogs, setShowLogs] = useState(false);
  const [prefsLoaded, setPrefsLoaded] = useState(false);

  // Reference for intervals to allow clearing
  const intervalRef = useRef(null);
  const keepaliveRef = useRef(null);
  const statusPollRef = useRef(null);
  const connectedDeviceRef = useRef(null); // what timers and listeners read: they outlive the render that made them
  const appStateRef = useRef(AppState.currentState);
  const disconnectSubscriptionRef = useRef(null);
  const connectingRef = useRef(false); // a connection attempt is under way
  const reconnectTimerRef = useRef(null);
  const mountedRef = useRef(false);
  const strengthRef = useRef(strength);
  const sessionRef = useRef(null); // the running session, null when there is none
  // Every start, resume, stop and lost connection takes a new number. A start sequence
  // sends its next command only while the number is still its own.
  const runRef = useRef(0);
  const nextRun = () => ++runRef.current;
  const stopOwed = useRef(new Set()).current; // ids of devices that have not received their stop yet
  const [notStopped, setNotStopped] = useState(false); // the same for the screen, once a stop failed
  const stoppingRef = useRef(null); // the stop being sent: { device, done }
  const sessionEndedAtRef = useRef(0);
  const preferOwedSinceRef = useRef(0);
  const scanAlertedRef = useRef(false); // one alert per outage, not one per attempt
  const stopAlertedRef = useRef(false);

  // Support ask: local state only, no network (the strip opens the checkout in the browser)
  const supportRef = useRef(Support.initialState());
  const supportLoadedRef = useRef(false);
  const [askVisible, setAskVisible] = useState(false);

  const colorScheme = useColorScheme();
  const isDarkMode = colorScheme === 'dark';
  const backgroundColor = isDarkMode ? '#0F1419' : '#F3F4F6';
  const styles = getStyles(isDarkMode);

  const saveSupport = next => {
    supportRef.current = next;
    AsyncStorage.setItem(STORAGE_KEY_SUPPORT, JSON.stringify(next)).catch(e =>
      console.error('Failed to persist support state:', e)
    );
  };

  const openSupport = placement => {
    Linking.openURL(Support.checkoutUrl(placement, isDarkMode)).catch(e =>
      console.error('Could not open the support page:', e)
    );
  };

  // Support ask: count one day of use per calendar day (launch or return to foreground)
  useEffect(() => {
    const launch = () => {
      if (supportLoadedRef.current) {
        saveSupport(Support.onLaunch(supportRef.current, Support.localDay()));
      }
    };
    (async () => {
      try {
        const raw = await AsyncStorage.getItem(STORAGE_KEY_SUPPORT);
        supportRef.current = raw === null ? Support.initialState() : Support.parseState(raw);
      } catch {
        supportRef.current = Support.initialState();
      } finally {
        supportLoadedRef.current = true;
        launch();
      }
    })();
    const sub = AppState.addEventListener('change', st => {
      if (st === 'active') launch();
    });
    return () => sub.remove();
  }, []);

  // Load persisted preferences and session log on mount
  useEffect(() => {
    (async () => {
      try {
        const [sStrength, sTimer, sSessions, sGoal] = await Promise.all([
          AsyncStorage.getItem(STORAGE_KEY_STRENGTH),
          AsyncStorage.getItem(STORAGE_KEY_TIMER),
          AsyncStorage.getItem(STORAGE_KEY_SESSIONS),
          AsyncStorage.getItem(STORAGE_KEY_DAILY_GOAL),
        ]);
        if (sStrength !== null) {
          const v = parseInt(sStrength, 10);
          if (Number.isFinite(v) && v >= 1 && v <= 9) setStrength(v);
        }
        if (sTimer !== null) {
          const v = parseInt(sTimer, 10);
          if (Number.isFinite(v) && v >= 1) setTimer(v);
        }
        if (sSessions !== null) {
          const parsed = JSON.parse(sSessions);
          if (Array.isArray(parsed)) setSessions(parsed);
        }
        if (sGoal !== null) {
          const v = parseInt(sGoal, 10);
          if (Number.isFinite(v) && v >= 1) setDailyGoal(v);
        }
      } catch (e) {
        console.error('Failed to load preferences:', e);
      } finally {
        setPrefsLoaded(true);
      }
    })();
  }, []);

  // Persist strength whenever it changes (after initial load)
  useEffect(() => {
    if (!prefsLoaded) return;
    AsyncStorage.setItem(STORAGE_KEY_STRENGTH, String(strength)).catch(e =>
      console.error('Failed to persist strength:', e)
    );
  }, [strength, prefsLoaded]);

  // Persist timer whenever it changes (after initial load)
  useEffect(() => {
    if (!prefsLoaded) return;
    AsyncStorage.setItem(STORAGE_KEY_TIMER, String(timer)).catch(e =>
      console.error('Failed to persist timer:', e)
    );
  }, [timer, prefsLoaded]);

  // Persist daily goal whenever it changes (after initial load)
  useEffect(() => {
    if (!prefsLoaded) return;
    AsyncStorage.setItem(STORAGE_KEY_DAILY_GOAL, String(dailyGoal)).catch(e =>
      console.error('Failed to persist daily goal:', e)
    );
  }, [dailyGoal, prefsLoaded]);

  // Persist sessions whenever they change (after initial load)
  useEffect(() => {
    if (!prefsLoaded) return;
    AsyncStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(sessions)).catch(e =>
      console.error('Failed to persist sessions:', e)
    );
  }, [sessions, prefsLoaded]);

  // Request permissions on mount
  useEffect(() => {
    mountedRef.current = true;
    requestBluetoothPermissions();

    // Listen for app state changes
    const subscription = AppState.addEventListener('change', handleAppStateChange);

    return () => {
      subscription?.remove();
      mountedRef.current = false;
      nextRun();
      clearTimeout(reconnectTimerRef.current);
      manager.stopDeviceScan();
      // Nobody could stop the device any more, so stop it before letting it go
      if (sessionRef.current) stopOwed.add(sessionRef.current.deviceId);
      sessionRef.current = null;
      const device = connectedDeviceRef.current;
      connectedDeviceRef.current = null;
      if (device) {
        (stopOwed.has(device.id) ? stopDevice(device) : Promise.resolve())
          .then(() => manager.cancelDeviceConnection(device.id))
          .catch(e => console.log('Could not disconnect:', e));
      } else if (!connectingRef.current && stopOwed.size > 0) {
        connectToDevice({ id: [...stopOwed][0] }); // one last try, only to stop it
      }
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
      }
      if (keepaliveRef.current) {
        clearInterval(keepaliveRef.current);
      }
      if (statusPollRef.current) {
        clearInterval(statusPollRef.current);
      }
      if (disconnectSubscriptionRef.current) {
        disconnectSubscriptionRef.current.remove();
      }
    };
    // Mount/unmount only: re-running this would re-request permissions and
    // re-register the AppState listener on every reconnect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  strengthRef.current = strength;

  // Remember the connected device for the screen and for timers alike
  const rememberDevice = (device) => {
    connectedDeviceRef.current = device;
    setConnectedDevice(device);
  };

  // Handle app state changes
  const handleAppStateChange = (nextAppState) => {
    appStateRef.current = nextAppState;
    setAppState(nextAppState);

    // When app comes to foreground, refresh device status
    if (nextAppState === 'active' && connectedDeviceRef.current) {
      console.log('App became active, refreshing device status...');
      queryDeviceStatus(connectedDeviceRef.current);
    }
  };

  // Look for the device again after a delay
  const scanLater = ms => {
    clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = setTimeout(scanForDevices, ms);
  };

  // Handle device disconnection - auto-reconnect
  const handleDisconnection = device => {
    // A lost connection is reported by the event and by every failed write: act once
    if (connectedDeviceRef.current !== device) return;
    console.log('Device disconnected, attempting to reconnect...');
    nextRun();
    const session = sessionRef.current;
    if (session) {
      session.msLeftWhenLost = session.end - Date.now();
    }
    rememberDevice(null);
    setBattery(null);
    setCharging(null);

    // Clear any existing intervals
    if (keepaliveRef.current) {
      clearInterval(keepaliveRef.current);
      keepaliveRef.current = null;
    }
    if (statusPollRef.current) {
      clearInterval(statusPollRef.current);
      statusPollRef.current = null;
    }

    // The timer goes on: checkSession ends the session if the device stays away too long
    scanLater(1000); // Small delay before reconnecting
  };

  // Keep screen awake while running
  useEffect(() => {
    if (isRunning) {
      KeepAwake.activate();
      console.log('Screen wake lock activated');
    } else {
      KeepAwake.deactivate();
      console.log('Screen wake lock deactivated');
    }

    return () => {
      KeepAwake.deactivate();
    };
  }, [isRunning]);

  // Start keepalive interval when device is running
  useEffect(() => {
    if (isRunning && connectedDevice) {
      console.log('Starting keepalive interval...');

      // Send strength level periodically to keep device alive
      keepaliveRef.current = setInterval(() => {
        if (!sessionRef.current) return;
        console.log('Sending keepalive with current strength...');
        sendStrength(strength);
      }, KEEPALIVE_INTERVAL);

      return () => {
        if (keepaliveRef.current) {
          console.log('Clearing keepalive interval');
          clearInterval(keepaliveRef.current);
        }
      };
    }
    // sendCommand is redefined every render; depending on it would tear down
    // and rebuild the keepalive interval continuously.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRunning, connectedDevice, strength]);

  // Poll device status periodically when connected
  // (interval is managed by startStatusPolling, this just sets up initial polling)
  useEffect(() => {
    if (connectedDevice) {
      // Initial polling is started in connectToDevice via startStatusPolling
      return () => {
        if (statusPollRef.current) {
          console.log('Clearing status polling interval');
          clearInterval(statusPollRef.current);
          statusPollRef.current = null;
        }
      };
    }
  }, [connectedDevice]);

  // Start/restart status polling with a given interval
  const startStatusPolling = (interval) => {
    if (statusPollRef.current) {
      clearInterval(statusPollRef.current);
    }
    console.log(`Starting status polling every ${interval / 1000}s...`);
    statusPollRef.current = setInterval(() => {
      queryDeviceStatus(connectedDeviceRef.current);
    }, interval);
  };

  // Request Bluetooth and Location permissions
  const requestBluetoothPermissions = async () => {
    if (Platform.OS === 'android') {
      const permissions = [
        PERMISSIONS.ANDROID.BLUETOOTH_SCAN,
        PERMISSIONS.ANDROID.BLUETOOTH_CONNECT,
        PERMISSIONS.ANDROID.ACCESS_FINE_LOCATION,
      ];

      try {
        const statuses = await checkMultiple(permissions);

        const permissionsToRequest = [];

        for (const permission of permissions) {
          if (statuses[permission] !== RESULTS.GRANTED) {
            permissionsToRequest.push(permission);
          }
        }

        if (permissionsToRequest.length > 0) {
          const newStatuses = await requestMultiple(permissionsToRequest);

          const allGranted = Object.values(newStatuses).every(
            status => status === RESULTS.GRANTED
          );

          if (allGranted) {
            scanForDevices();
          } else {
            Alert.alert(
              'Permissions Required',
              'Location and Bluetooth permissions are required for scanning.',
              [
                { text: 'Grant Permissions', onPress: () => requestBluetoothPermissions() },
                { text: 'Open Settings', onPress: () => openSettings(), style: 'cancel' },
              ]
            );
          }
        } else {
          scanForDevices();
        }
      } catch (error) {
        console.error('Permission request error:', error);
        Alert.alert('Permission Error', error.message, [{ text: 'OK' }]);
      }
    } else if (Platform.OS === 'ios') {
      // Handle iOS permissions
      try {
        const status = await check(PERMISSIONS.IOS.BLUETOOTH);

        if (status !== RESULTS.GRANTED) {
          const newStatus = await request(PERMISSIONS.IOS.BLUETOOTH);
          if (newStatus === RESULTS.GRANTED) {
            scanForDevices();
          } else {
            Alert.alert(
              'Permissions Required',
              'Bluetooth permission is required for scanning.',
              [
                { text: 'Grant Permissions', onPress: () => requestBluetoothPermissions() },
                { text: 'Open Settings', onPress: () => openSettings(), style: 'cancel' },
              ]
            );
          }
        } else {
          scanForDevices();
        }
      } catch (error) {
        console.error('Permission request error:', error);
        Alert.alert('Permission Error', error.message, [{ text: 'OK' }]);
      }
    }
  };

  // Scan for BLE devices
  const scanForDevices = () => {
    if (!mountedRef.current || scanning || connectingRef.current || connectedDeviceRef.current) {
      console.log('Scan already in progress or device already connected.');
      return;
    }

    console.log('Starting device scan...');
    setScanning(true);
    preferOwedSinceRef.current = Date.now();
    // allowDuplicates (iOS): a device ignored now may be wanted later in the same scan
    manager.startDeviceScan(null, { allowDuplicates: true }, (error, device) => {
      if (!mountedRef.current) return;
      if (error) {
        console.log('Scan error:', error);
        setScanning(false);
        if (sessionRef.current || stopOwed.size > 0) {
          scanLater(SCAN_RETRY_DELAY); // Bluetooth may be back by then
          if (scanAlertedRef.current) return;
          scanAlertedRef.current = true;
        }
        Alert.alert('Scan Error', error.message || JSON.stringify(error), [{ text: 'OK' }]);
        return;
      }

      // One device can be reported several times before the scan stops
      if (connectingRef.current || connectedDeviceRef.current) return;
      // A running session belongs to its own device, not to another one nearby
      if (sessionRef.current && sessionRef.current.deviceId !== device.id) return;
      // A device that still has to be stopped goes first
      const preferOwed = stopOwed.size > 0 &&
        Math.abs(Date.now() - preferOwedSinceRef.current) < PREFER_OWED_WINDOW;
      if (preferOwed && !stopOwed.has(device.id)) return;

      if (device.name?.startsWith(DEVICE_NAME_PREFIX)) {
        console.log('Found device:', device.name);
        manager.stopDeviceScan();
        setScanning(false);
        connectToDevice(device);
      }
    });

    // Set a timeout to stop scanning after 10 seconds
    setTimeout(() => {
      if (scanning) {
        manager.stopDeviceScan();
        setScanning(false);
        console.log('Scanning timed out');
        Alert.alert('Scan Timeout', 'No device found. Please try scanning again.', [
          { text: 'OK' },
        ]);
      }
    }, 10000); // 10 seconds
  };

  // Connect to the BLE device
  const connectToDevice = async device => {
    connectingRef.current = true;
    let connected = null;
    try {
      console.log(`Connecting to device: ${device.name}`);
      connected = await manager.connectToDevice(device.id, { autoConnect: false });
      console.log('Connected to device:', connected.name);

      // Discover services and characteristics
      await connected.discoverAllServicesAndCharacteristics();
      console.log('Services and characteristics discovered');
      if (!mountedRef.current) {
        if (stopOwed.has(connected.id)) await stopDevice(connected);
        await manager.cancelDeviceConnection(connected.id);
        return;
      }

      // Set up disconnection listener
      if (disconnectSubscriptionRef.current) {
        disconnectSubscriptionRef.current.remove();
      }
      disconnectSubscriptionRef.current = manager.onDeviceDisconnected(
        connected.id,
        (error, disconnectedDevice) => {
          console.log('Device disconnected:', disconnectedDevice?.name, error?.message);
          handleDisconnection(connected);
        }
      );

      checkSession(); // the session may have ended while the phone slept
      rememberDevice(connected);
      connectingRef.current = false;
      scanAlertedRef.current = false;

      // Take the session over at once, so that a Stop from now on cancels it
      const session = sessionRef.current;
      const resuming = session?.deviceId === connected.id;
      const run = resuming ? nextRun() : null;
      if (resuming) {
        // Strength raised while the user could not feel it is not applied
        changeStrength(session.deliveredStrength);
        session.msLeftWhenLost = null;
      }

      // Subscribe to notifications
      subscribeToNotifications(connected);

      if (stopOwed.has(connected.id)) {
        await stopDevice(connected);
      }

      // Query firmware version and device identity
      await queryDeviceInfo(connected);

      // Query initial battery and charging status
      await queryDeviceStatus(connected);

      if (connectedDeviceRef.current !== connected) return; // lost again meanwhile

      if (resuming) {
        console.log('Resuming session after reconnection...');
        await sendStartSequence(connected, run, true);
      } else if (!sessionRef.current) {
        // Start idle status polling
        startStatusPolling(STATUS_POLL_INTERVAL);
      }
    } catch (error) {
      connectingRef.current = false;
      console.error('Connection error:', error);
      if (connected && connectedDeviceRef.current !== connected) {
        // Connected but unusable: let it go, or no scan would find it again
        manager.cancelDeviceConnection(connected.id).catch(e => console.log('Could not disconnect:', e));
      }
      // Don't show alert, just retry after a delay
      console.log('Will retry connection...');
      scanLater(2000);
    }
  };

  // Query device status (battery and charging)
  const queryDeviceStatus = async device => {
    console.log('Querying device status...');
    await sendCommand('u\n', device); // Query charging status
    await sendCommand('Q\n', device); // Query battery
  };

  // Query device info (firmware version and identity, called once on connect)
  const queryDeviceInfo = async device => {
    console.log('Querying device info...');
    await sendCommand('v\n', device); // Firmware version
    await sendCommand('i\n', device); // Device identity
  };

  // Subscribe to notifications from the device
  const subscribeToNotifications = device => {
    console.log('Subscribing to notifications...');
    device.monitorCharacteristicForService(
      UART_SERVICE_UUID,
      UART_TX_CHAR_UUID,
      (error, characteristic) => {
        if (error) {
          console.error('Notification error:', error);
          return;
        }

        if (characteristic?.value) {
          const decodedValue = Buffer.from(characteristic.value, 'base64').toString('utf-8');
          const rawBytes = Buffer.from(characteristic.value, 'base64');
          console.log('Received notification (decoded):', decodedValue);
          console.log('Received notification (raw bytes):', rawBytes);
          handleNotification(decodedValue, rawBytes);
        }
      }
    );
  };

  // Handle incoming notifications
  const handleNotification = (decodedData, rawBytes) => {
    // Debugging: Log both decoded and raw data
    console.log(`Decoded Data: "${decodedData}"`);
    console.log(`Raw Bytes: ${rawBytes.toString('hex')}`);

    // Trim the decoded data to remove leading/trailing whitespace
    const trimmedData = decodedData.trim();

    // Check for Battery Information
    if (trimmedData.startsWith('Batt:')) {
      try {
        const batteryVoltage = parseFloat(trimmedData.split('Batt:')[1]);
        const batteryPercentage = calculateBatteryPercentage(batteryVoltage);
        setBattery(batteryPercentage);
        console.log(`Battery Voltage: ${batteryVoltage}V => ${batteryPercentage}%`);
      } catch (error) {
        console.error('Failed to parse battery data:', error);
      }
    }

    // Check for Charging Status based on raw bytes
    // Assuming 'u0' (0x75 0x01 0x30) = Not Charging, 'u1' (0x75 0x01 0x31) = Charging
    if (rawBytes.length >= 3 && rawBytes[0] === 0x75 && rawBytes[1] === 0x01) {
      if (rawBytes[2] === 0x30) {
        // '0'
        setCharging('Not Charging');
        console.log('Charging Status: Not Charging');
      } else if (rawBytes[2] === 0x31) {
        // '1'
        setCharging('Charging');
        console.log('Charging Status: Charging');
      } else {
        console.warn('Unknown charging status byte:', rawBytes[2]);
      }
    }

    // Handle other notifications
    // Firmware version response
    if (trimmedData.startsWith('fw:')) {
      console.log(`Firmware version: ${trimmedData.substring(3)}`);
    }

    // Device identity response
    if (trimmedData.startsWith('Pulsetto_') || trimmedData.startsWith('pulsetto_')) {
      console.log(`Device identity: ${trimmedData}`);
    }
  };

  // Calculate battery percentage based on voltage
  const calculateBatteryPercentage = voltage => {
    if (voltage >= BATTERY_FULL_VOLTAGE) {
      return 100;
    } else if (voltage <= BATTERY_EMPTY_VOLTAGE) {
      return 0;
    } else {
      return Math.round(
        ((voltage - BATTERY_EMPTY_VOLTAGE) / (BATTERY_FULL_VOLTAGE - BATTERY_EMPTY_VOLTAGE)) * 100
      );
    }
  };

  // Send a command to the device (writeWithResponse — for ramp commands: + and -).
  // Tells whether the device got it.
  const sendCommand = async (command, device = connectedDeviceRef.current) => {
    if (!device) {
      console.log('Device not connected. Cannot send command.');
      return false;
    }

    try {
      const base64Command = Buffer.from(command).toString('base64');
      // Auto-detect write type: ramp commands (+/-) use writeWithResponse
      const cmdChar = command.trim();
      if (cmdChar === '+' || cmdChar === '-') {
        console.log(`Sending command (withResponse): "${command.trim()}"`);
        await device.writeCharacteristicWithResponseForService(
          UART_SERVICE_UUID,
          UART_RX_CHAR_UUID,
          base64Command
        );
      } else {
        console.log(`Sending command (withoutResponse): "${command.trim()}"`);
        await device.writeCharacteristicWithoutResponseForService(
          UART_SERVICE_UUID,
          UART_RX_CHAR_UUID,
          base64Command
        );
      }
      return true;
    } catch (error) {
      console.error('Failed to send command:', error);
      // Check if it's a disconnection error
      if (error.message?.includes('not connected') || error.message?.includes('disconnected')) {
        console.log('Device appears disconnected, triggering reconnection...');
        handleDisconnection(device);
      }
      return false;
    }
  };

  // Send the strength and remember for a resume that the device got it
  const sendStrength = async (value, device = connectedDeviceRef.current) => {
    const session = sessionRef.current;
    if (await sendCommand(`${value}\n`, device) && session) {
      session.deliveredStrength = Math.min(value, strengthRef.current); // it may be lower by now
    }
  };

  // Full startup ramp sequence (from official APK beginSession)
  const sendStartSequence = async (device, run, resuming = false) => {
    const step = async (command, pause = 0) => {
      if (runRef.current !== run) return;
      await sendCommand(`${command}\n`, device);
      if (pause) await sleep(pause);
    };
    await step('+'); // rampUp (writeWithResponse)
    await step('-', 250); // rampDown (writeWithResponse)
    await step('0', 450); // level 0
    // Brief calibration pulse. The device may still be stimulating when a session resumes,
    // so there it stays within the strength on the screen.
    await step(resuming ? Math.min(5, strengthRef.current) : 5, 450);
    await step('0', 450); // back to zero
    if (runRef.current === run) {
      await sendStrength(strengthRef.current, device); // target intensity
      await sleep(250);
    }
    await step('D'); // both sides
    await step('E'); // LED intensity low (least distracting)

    if (runRef.current === run) {
      startStatusPolling(SESSION_POLL_INTERVAL); // fast polling during session
    }
  };

  // Full stop sequence (from official APK endSession), tried again while the device refuses it
  const sendStopSequence = async device => {
    for (let attempt = 1; attempt <= STOP_ATTEMPTS; attempt++) {
      const sent = [
        await sendCommand('+\n', device), // rampUp (writeWithResponse)
        await sendCommand('-\n', device), // rampDown (writeWithResponse)
        await sendCommand('-\n', device), // endSession (writeWithResponse)
      ];
      if (sent.every(Boolean)) {
        console.log('Device stopped.');
        stopOwed.delete(device.id);
        stopAlertedRef.current = false;
      }
      setNotStopped(stopOwed.size > 0);
      if (!stopOwed.has(device.id)) return;
      if (attempt < STOP_ATTEMPTS) await sleep(STOP_RETRY_DELAY);
      // Connection lost: the stop is sent on the next one
      if (mountedRef.current && connectedDeviceRef.current !== device) return;
    }
    if (!mountedRef.current) return;

    // Without the connection the device gets no keepalive, and a new one may work better
    if (!stopAlertedRef.current) {
      stopAlertedRef.current = true;
      Alert.alert(
        'Device Not Stopped',
        'The device did not accept the stop command. Take it off if you still feel it. The app will connect again and keep trying.',
        [{ text: 'OK' }]
      );
    }
    await manager.cancelDeviceConnection(device.id).catch(e => console.log('Could not disconnect:', e));
    handleDisconnection(device);
  };

  // Stop the device. Until it got the whole stop it is owed one, also on the next connection.
  // Everyone who asks while a stop is being sent waits for that one.
  const stopDevice = device => {
    stopOwed.add(device.id);
    if (stoppingRef.current?.device !== device) {
      const stopping = { device };
      stopping.done = sendStopSequence(device).finally(() => {
        if (stoppingRef.current === stopping) stoppingRef.current = null;
      });
      stoppingRef.current = stopping;
    }
    return stoppingRef.current.done;
  };

  // Handle Start Button Press
  const handleStart = async () => {
    const device = connectedDeviceRef.current;
    if (!device || sessionRef.current) {
      console.log('Cannot start - device not connected or already running');
      return;
    }
    if (stopOwed.has(device.id) || Math.abs(Date.now() - sessionEndedAtRef.current) < START_GUARD) {
      console.log('Cannot start - the last session is only just ending');
      return;
    }

    console.log('Start button pressed.');
    setAskVisible(false); // the support strip never shows during or right before a session
    const run = nextRun();
    sessionRef.current = {
      time: Date.now(),
      plannedSeconds: timer * 60,
      strength,
      program: selectedProgram,
      deviceId: device.id,
      end: Date.now() + timer * 60 * 1000,
      secondsLeft: timer * 60,
      msLeftWhenLost: null, // set while the connection is lost
      deliveredStrength: strength, // the last one the device got, or lower if lowered since
    };
    setIsRunning(true);
    setRemainingTime(timer * 60); // Set remaining time in seconds

    await sendStartSequence(device, run);
  };

  // Handle Stop Button Press
  const handleStop = async () => {
    console.log('Stop button pressed.');
    nextRun();
    // Log the session before clearing state
    const session = sessionRef.current;
    if (session) {
      const { time: startMs, plannedSeconds, strength: usedStrength, program } = session;
      stopOwed.add(session.deviceId);
      const msLeft = session.msLeftWhenLost ?? session.end - Date.now();
      const actualSeconds = Math.max(0, Math.min(plannedSeconds, Math.round(plannedSeconds - msLeft / 1000)));
      const completed = actualSeconds >= plannedSeconds - 1;
      const newSession = {
        startTime: new Date(startMs).toISOString(),
        plannedSeconds,
        actualSeconds,
        strength: usedStrength,
        program: program || null,
        completed,
      };
      console.log('Logging session:', newSession);
      setSessions(prev => [newSession, ...prev]);
      sessionRef.current = null;
      sessionEndedAtRef.current = Date.now();
      preferOwedSinceRef.current = Date.now();

      // A finished session that counts is the moment of value for the support ask
      if (actualSeconds >= MIN_COUNTING_SECONDS && supportLoadedRef.current) {
        const today = Support.localDay();
        let st = Support.onAction(supportRef.current);
        if (Support.shouldAsk(st, { today, momentOfValue: true, busy: false })) {
          st = Support.onShown(st, today);
          setAskVisible(true);
        }
        saveSupport(st);
      }
    }

    setIsRunning(false);
    setRemainingTime(0); // Reset remaining time

    const device = connectedDeviceRef.current;
    if (device) {
      await stopDevice(device);
      if (connectedDeviceRef.current !== device) return; // lost meanwhile
      // Switch back to slow polling when idle
      startStatusPolling(STATUS_POLL_INTERVAL);
      await queryDeviceStatus(device); // Update status
    } else {
      setNotStopped(stopOwed.size > 0);
    }
  };

  // End the session when its time is up or the connection has been lost for too long
  const checkSession = () => {
    const session = sessionRef.current;
    if (!session) return;
    const msLeft = session.end - Date.now();
    if (session.msLeftWhenLost !== null && session.msLeftWhenLost - msLeft > RESUME_WINDOW) {
      handleStop();
      Alert.alert(
        'Session Ended',
        'The connection to the device was lost for more than 30 seconds. When it is connected again, press Start to begin a new session.',
        [{ text: 'OK' }]
      );
    } else if (msLeft <= 0) {
      console.log('Timer ended.');
      handleStop();
    }
  };

  // Implement countdown timer
  useEffect(() => {
    if (isRunning && remainingTime > 0) {
      console.log(`Timer started: ${remainingTime} seconds remaining.`);
      intervalRef.current = setInterval(() => {
        const session = sessionRef.current;
        if (!session) return;
        // From the clock, because ticks stop while the app sleeps. Each tick still takes at
        // least a second, so setting the phone clock back does not make the session longer.
        const now = Date.now();
        session.secondsLeft = Math.min(session.secondsLeft - 1, Math.ceil((session.end - now) / 1000));
        session.end = Math.min(session.end, now + session.secondsLeft * 1000);
        setRemainingTime(Math.max(0, session.secondsLeft));
        checkSession();
      }, 1000);
    }

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
      }
    };
    // remainingTime is read only as an initial guard and is decremented via the
    // functional updater; depending on it would recreate the interval every second.
    // handleStop is redefined every render for the same reason.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRunning]);

  const changeStrength = value => {
    strengthRef.current = value;
    setStrength(value);
    const session = sessionRef.current;
    if (session) session.deliveredStrength = Math.min(session.deliveredStrength, value);
  };

  // Handle Strength Change
  const handleStrengthChange = async value => {
    changeStrength(value);
    console.log(`Strength slider changed to: ${value}`);

    if (sessionRef.current && connectedDeviceRef.current) {
      await sendStrength(value); // Update strength
      console.log(`Strength updated to ${value} while running.`);
    }
  };

  // Format remaining time as MM:SS
  const formatTime = seconds => {
    const mins = Math.floor(seconds / 60)
      .toString()
      .padStart(2, '0');
    const secs = (seconds % 60).toString().padStart(2, '0');
    return `${mins}:${secs}`;
  };

  // Timer Handlers should be defined before the return statement
  const increaseTimer = () => {
    setSelectedProgram(null);
    setTimer(prev => prev + 1);
    console.log(`Timer increased to ${timer + 1} minutes.`);
  };

  const decreaseTimer = () => {
    setSelectedProgram(null);
    setTimer(prev => Math.max(1, prev - 1));
    console.log(`Timer decreased to ${Math.max(1, timer - 1)} minutes.`);
  };

  const selectProgram = program => {
    setSelectedProgram(program.name);
    setTimer(program.minutes);
  };

  // Build week view data (Mon..Sun) — derived from sessions/dailyGoal
  const today = new Date();
  const weekStart = startOfWeekMonday(today);
  const todayMidnight = new Date(today);
  todayMidnight.setHours(0, 0, 0, 0);
  const weekDays = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(weekStart);
    d.setDate(d.getDate() + i);
    const count = countSessionsOnDay(sessions, d);
    return {
      date: d,
      label: DAY_LABELS[i],
      count,
      isToday: isSameDay(d, today),
      isFuture: d > todayMidnight,
      complete: count >= dailyGoal,
    };
  });

  const clearAllSessions = () => {
    Alert.alert(
      'Clear All Sessions?',
      'This will permanently delete the entire session history.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete All',
          style: 'destructive',
          onPress: () => setSessions([]),
        },
      ]
    );
  };

  const deleteSession = startTime => {
    Alert.alert('Delete Session?', 'Remove this session from the log.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => setSessions(prev => prev.filter(s => s.startTime !== startTime)),
      },
    ]);
  };

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar
        barStyle={isDarkMode ? 'light-content' : 'dark-content'}
        backgroundColor={backgroundColor}
        translucent={Platform.OS === 'ios'}
      />
      {/* Status Bar */}
      <View style={styles.statusBar}>
        <View style={styles.statusItem}>
          <Text style={styles.statusLabel}>Connection</Text>
          <View style={styles.connectionIndicator}>
            <View style={[styles.dot, connectedDevice ? styles.dotConnected : styles.dotDisconnected]} />
            <Text style={styles.statusValue}>
              {connectedDevice ? 'Connected' : 'Disconnected'}
            </Text>
          </View>
        </View>
        <View style={styles.statusDivider} />
        <View style={styles.statusItem}>
          <Text style={styles.statusLabel}>Battery</Text>
          <Text style={styles.statusValue}>
            {battery !== null ? `${battery}%` : '--'}
          </Text>
        </View>
        <View style={styles.statusDivider} />
        <View style={styles.statusItem}>
          <Text style={styles.statusLabel}>Charging</Text>
          <Text style={styles.statusValue}>
            {charging !== null ? (charging === 'Charging' ? '⚡' : '○') : '--'}
          </Text>
        </View>
      </View>

      {/* Main Content */}
      <ScrollView
        style={styles.mainScroll}
        contentContainerStyle={styles.mainContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Weekly Tracker */}
        <View style={styles.weekCard}>
          <View style={styles.weekRow}>
            {weekDays.map((d, i) => (
              <View key={i} style={styles.weekDayItem}>
                <Text style={[styles.weekDayLabel, d.isToday && styles.weekDayLabelToday]}>
                  {d.label}
                </Text>
                <View
                  style={[
                    styles.weekDayCircle,
                    d.complete && styles.weekDayCircleComplete,
                    !d.complete && d.isToday && styles.weekDayCircleToday,
                    !d.complete && !d.isToday && !d.isFuture && styles.weekDayCircleMissed,
                  ]}
                >
                  {d.complete ? (
                    <Text style={styles.weekDayCheck}>✓</Text>
                  ) : d.isToday ? (
                    <Text style={styles.weekDayCount}>{d.count}</Text>
                  ) : d.isFuture ? null : (
                    <Text style={styles.weekDayX}>✕</Text>
                  )}
                </View>
              </View>
            ))}
          </View>
          <Text style={styles.weekHint}>
            Use Pulsetto {dailyGoal} {dailyGoal === 1 ? 'time' : 'times'} to mark your day as complete.
          </Text>
        </View>

        {/* Program Picker */}
        <View style={styles.weekCard}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.programRow}
          >
            {PROGRAMS.map(program => {
              const isActive = selectedProgram === program.name;
              return (
                <TouchableOpacity
                  key={program.name}
                  style={styles.programItem}
                  onPress={() => selectProgram(program)}
                  disabled={isRunning}
                >
                  <Text
                    style={[styles.weekDayLabel, isActive && styles.weekDayLabelToday]}
                    numberOfLines={1}
                  >
                    {program.name.toUpperCase()}
                  </Text>
                  <View
                    style={[
                      styles.weekDayCircle,
                      isActive && styles.weekDayCircleComplete,
                    ]}
                  >
                    {isActive && <Text style={styles.weekDayCheck}>✓</Text>}
                  </View>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
          <Text style={styles.weekHint}>Tap a program to set the session duration.</Text>
        </View>

        {/* Timer Display */}
        <View style={styles.timerCard}>
          <Text style={styles.timerLabel}>Session Timer</Text>
          <View style={styles.timerDisplay}>
            <TouchableOpacity
              style={styles.timerButton}
              onPress={decreaseTimer}
              disabled={isRunning}
            >
              <Text style={[styles.timerButtonText, isRunning && styles.timerButtonDisabled]}>−</Text>
            </TouchableOpacity>
            <View style={styles.timerTextContainer}>
              <Text style={styles.timerText}>
                {formatTime(remainingTime > 0 ? remainingTime : timer * 60)}
              </Text>
              {isRunning && remainingTime > 0 && (
                <View style={styles.progressBar}>
                  <View
                    style={[
                      styles.progressFill,
                      { width: `${(remainingTime / (timer * 60)) * 100}%` }
                    ]}
                  />
                </View>
              )}
            </View>
            <TouchableOpacity
              style={styles.timerButton}
              onPress={increaseTimer}
              disabled={isRunning}
            >
              <Text style={[styles.timerButtonText, isRunning && styles.timerButtonDisabled]}>+</Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Strength Control */}
        <View style={styles.strengthCard}>
          <Text style={styles.strengthLabel}>Intensity Level</Text>
          <View style={styles.strengthDisplay}>
            <TouchableOpacity
              style={styles.strengthButton}
              onPress={() => handleStrengthChange(Math.max(1, strength - 1))}
            >
              <Text style={styles.strengthButtonText}>−</Text>
            </TouchableOpacity>
            <View style={styles.strengthBadge}>
              <Text style={styles.strengthValue}>{strength}</Text>
            </View>
            <TouchableOpacity
              style={styles.strengthButton}
              onPress={() => handleStrengthChange(Math.min(9, strength + 1))}
            >
              <Text style={styles.strengthButtonText}>+</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.sliderContainer}>
            <Text style={styles.sliderMinMax}>1</Text>
            <Slider
              style={styles.slider}
              minimumValue={1}
              maximumValue={9}
              step={1}
              value={strength}
              onValueChange={handleStrengthChange}
              minimumTrackTintColor={isDarkMode ? '#4A90E2' : '#2563EB'}
              maximumTrackTintColor={isDarkMode ? '#374151' : '#D1D5DB'}
              thumbTintColor={isDarkMode ? '#60A5FA' : '#3B82F6'}
            />
            <Text style={styles.sliderMinMax}>9</Text>
          </View>
        </View>

        {/* Control Buttons */}
        <View style={styles.controlsContainer}>
          {notStopped && (
            <Text style={styles.notStopped} accessibilityLiveRegion="assertive">
              Not stopped yet, waiting for the device. Take it off if you still feel it.
            </Text>
          )}
          {connectedDevice || isRunning ? (
            <TouchableOpacity
              style={[
                styles.mainButton,
                isRunning ? styles.stopButton : styles.startButton
              ]}
              onPress={isRunning ? handleStop : handleStart}
            >
              <Text style={styles.mainButtonText}>
                {isRunning ? '■ Stop' : '▶ Start'}
              </Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={[styles.mainButton, styles.scanButton, scanning && styles.scanningButton]}
              onPress={scanForDevices}
              disabled={scanning}
            >
              {scanning ? (
                <>
                  <ActivityIndicator color="#FFFFFF" size="small" style={styles.buttonSpinner} />
                  <Text style={styles.mainButtonText}>Scanning...</Text>
                </>
              ) : (
                <Text style={styles.mainButtonText}>📡 Scan for Device</Text>
              )}
            </TouchableOpacity>
          )}

          <TouchableOpacity
            style={styles.logsButton}
            onPress={() => setShowLogs(true)}
          >
            <Text style={styles.logsButtonText}>
              📋 Session History{sessions.length > 0 ? ` (${sessions.length})` : ''}
            </Text>
          </TouchableOpacity>

          {askVisible && !isRunning && (
            <SupportAsk
              isDark={isDarkMode}
              onSupport={() => {
                saveSupport(Support.onSupportTapped(supportRef.current));
                setAskVisible(false);
                openSupport('session-summary');
              }}
              onLater={() => setAskVisible(false)}
              onNever={() => {
                saveSupport(Support.onDeclined(supportRef.current));
                setAskVisible(false);
              }}
            />
          )}

          <TouchableOpacity
            style={styles.supportLink}
            onPress={() => openSupport('menu')}
            accessibilityRole="link"
          >
            <Text style={styles.supportLinkText}>Support the project</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>

      {/* Session History Modal */}
      <Modal
        visible={showLogs}
        animationType="slide"
        onRequestClose={() => setShowLogs(false)}
      >
        <SafeAreaView style={styles.container}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>Session History</Text>
            <TouchableOpacity
              style={styles.modalCloseButton}
              onPress={() => setShowLogs(false)}
            >
              <Text style={styles.modalCloseText}>Done</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.goalCard}>
            <Text style={styles.goalLabel}>Daily Goal</Text>
            <Text style={styles.goalSubLabel}>
              Sessions per day to mark complete
            </Text>
            <View style={styles.goalRow}>
              <TouchableOpacity
                style={styles.goalButton}
                onPress={() => setDailyGoal(prev => Math.max(1, prev - 1))}
              >
                <Text style={styles.goalButtonText}>−</Text>
              </TouchableOpacity>
              <View style={styles.goalBadge}>
                <Text style={styles.goalValue}>{dailyGoal}</Text>
              </View>
              <TouchableOpacity
                style={styles.goalButton}
                onPress={() => setDailyGoal(prev => Math.min(20, prev + 1))}
              >
                <Text style={styles.goalButtonText}>+</Text>
              </TouchableOpacity>
            </View>
          </View>

          <View style={styles.logsListHeader}>
            <Text style={styles.logsListTitle}>
              All Sessions ({sessions.length})
            </Text>
            {sessions.length > 0 && (
              <TouchableOpacity onPress={clearAllSessions}>
                <Text style={styles.clearAllText}>Clear All</Text>
              </TouchableOpacity>
            )}
          </View>

          {sessions.length === 0 ? (
            <View style={styles.emptyState}>
              <Text style={styles.emptyStateText}>No sessions yet</Text>
              <Text style={styles.emptyStateHint}>
                Your sessions will be logged here automatically.
              </Text>
            </View>
          ) : (
            <FlatList
              data={sessions}
              keyExtractor={(item, idx) => `${item.startTime}-${idx}`}
              contentContainerStyle={styles.logsListContent}
              renderItem={({ item }) => (
                <TouchableOpacity
                  onLongPress={() => deleteSession(item.startTime)}
                  style={styles.logRow}
                  activeOpacity={0.7}
                >
                  <View style={styles.logRowLeft}>
                    <Text style={styles.logRowDate}>
                      {formatSessionDate(item.startTime)}
                      {item.program ? ` · ${item.program}` : ''}
                    </Text>
                    <Text style={styles.logRowDetail}>
                      {formatDuration(item.actualSeconds)}
                      {' / '}
                      {formatDuration(item.plannedSeconds)}
                      {' · '}
                      Strength {item.strength}
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.logRowBadge,
                      item.completed
                        ? styles.logRowBadgeComplete
                        : styles.logRowBadgePartial,
                    ]}
                  >
                    <Text style={styles.logRowBadgeText}>
                      {item.completed ? '✓' : '·'}
                    </Text>
                  </View>
                </TouchableOpacity>
              )}
              ItemSeparatorComponent={LogSeparator}
            />
          )}
          {sessions.length > 0 && (
            <Text style={styles.logsFooterHint}>
              Long-press a session to delete it.
            </Text>
          )}
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
};

// Styles
const getStyles = isDarkMode =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: isDarkMode ? '#0F1419' : '#F3F4F6',
      paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight : 0,
    },
    statusBar: {
      flexDirection: 'row',
      backgroundColor: isDarkMode ? '#1A1F2E' : '#FFFFFF',
      paddingVertical: 16,
      paddingHorizontal: 20,
      marginTop: 16,
      marginHorizontal: 16,
      borderRadius: 12,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.1,
      shadowRadius: 4,
      elevation: 3,
    },
    statusItem: {
      flex: 1,
      alignItems: 'center',
    },
    statusLabel: {
      fontSize: 12,
      color: isDarkMode ? '#9CA3AF' : '#6B7280',
      marginBottom: 4,
      fontWeight: '500',
    },
    statusValue: {
      fontSize: 14,
      color: isDarkMode ? '#E5E7EB' : '#1F2937',
      fontWeight: '600',
    },
    statusDivider: {
      width: 1,
      backgroundColor: isDarkMode ? '#374151' : '#E5E7EB',
      marginHorizontal: 8,
    },
    connectionIndicator: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    dot: {
      width: 8,
      height: 8,
      borderRadius: 4,
    },
    dotConnected: {
      backgroundColor: '#10B981',
    },
    dotDisconnected: {
      backgroundColor: '#EF4444',
    },
    mainScroll: {
      flex: 1,
    },
    mainContent: {
      paddingHorizontal: 16,
      paddingTop: 20,
      paddingBottom: 40,
    },
    weekCard: {
      backgroundColor: isDarkMode ? '#1A1F2E' : '#FFFFFF',
      borderRadius: 16,
      padding: 16,
      marginBottom: 16,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.1,
      shadowRadius: 8,
      elevation: 4,
    },
    weekRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
    },
    weekDayItem: {
      alignItems: 'center',
      flex: 1,
    },
    weekDayLabel: {
      fontSize: 11,
      fontWeight: '600',
      color: isDarkMode ? '#9CA3AF' : '#6B7280',
      marginBottom: 6,
      letterSpacing: 0.5,
    },
    weekDayLabelToday: {
      color: isDarkMode ? '#60A5FA' : '#2563EB',
    },
    weekDayCircle: {
      width: 32,
      height: 32,
      borderRadius: 16,
      borderWidth: 1.5,
      borderColor: isDarkMode ? '#374151' : '#D1D5DB',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: 'transparent',
    },
    weekDayCircleComplete: {
      backgroundColor: isDarkMode ? '#10B981' : '#059669',
      borderColor: isDarkMode ? '#10B981' : '#059669',
    },
    weekDayCircleToday: {
      borderColor: isDarkMode ? '#60A5FA' : '#2563EB',
      borderWidth: 2,
    },
    weekDayCircleMissed: {
      borderColor: isDarkMode ? '#7F1D1D' : '#FCA5A5',
    },
    weekDayCheck: {
      color: '#FFFFFF',
      fontSize: 16,
      fontWeight: '700',
    },
    weekDayX: {
      color: isDarkMode ? '#7F1D1D' : '#DC2626',
      fontSize: 14,
      fontWeight: '700',
    },
    weekDayCount: {
      color: isDarkMode ? '#60A5FA' : '#2563EB',
      fontSize: 14,
      fontWeight: '700',
    },
    weekHint: {
      fontSize: 12,
      color: isDarkMode ? '#9CA3AF' : '#6B7280',
      textAlign: 'center',
      marginTop: 12,
    },
    programRow: {
      flexDirection: 'row',
    },
    programItem: {
      alignItems: 'center',
      width: 72,
    },
    notStopped: {
      marginBottom: 12,
      fontSize: 16,
      fontWeight: '600',
      textAlign: 'center',
      color: isDarkMode ? '#FCA5A5' : '#B91C1C',
    },
    logsButton: {
      marginTop: 16,
      paddingVertical: 14,
      borderRadius: 12,
      backgroundColor: isDarkMode ? '#1A1F2E' : '#FFFFFF',
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1,
      borderColor: isDarkMode ? '#374151' : '#E5E7EB',
    },
    supportLink: {
      marginTop: 8,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
    },
    supportLinkText: {
      fontSize: 14,
      color: isDarkMode ? '#9CA3AF' : '#4B5563',
      textDecorationLine: 'underline',
    },
    logsButtonText: {
      fontSize: 16,
      fontWeight: '600',
      color: isDarkMode ? '#E5E7EB' : '#1F2937',
    },
    modalHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 20,
      paddingVertical: 16,
      borderBottomWidth: 1,
      borderBottomColor: isDarkMode ? '#374151' : '#E5E7EB',
    },
    modalTitle: {
      fontSize: 20,
      fontWeight: '700',
      color: isDarkMode ? '#FFFFFF' : '#1F2937',
    },
    modalCloseButton: {
      paddingHorizontal: 12,
      paddingVertical: 6,
    },
    modalCloseText: {
      fontSize: 16,
      fontWeight: '600',
      color: isDarkMode ? '#60A5FA' : '#2563EB',
    },
    goalCard: {
      backgroundColor: isDarkMode ? '#1A1F2E' : '#FFFFFF',
      borderRadius: 16,
      padding: 20,
      marginHorizontal: 16,
      marginTop: 16,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.1,
      shadowRadius: 8,
      elevation: 4,
    },
    goalLabel: {
      fontSize: 16,
      fontWeight: '700',
      color: isDarkMode ? '#E5E7EB' : '#1F2937',
      textAlign: 'center',
    },
    goalSubLabel: {
      fontSize: 12,
      color: isDarkMode ? '#9CA3AF' : '#6B7280',
      textAlign: 'center',
      marginTop: 4,
      marginBottom: 16,
    },
    goalRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
    },
    goalButton: {
      width: 48,
      height: 48,
      borderRadius: 24,
      backgroundColor: isDarkMode ? '#374151' : '#E5E7EB',
      justifyContent: 'center',
      alignItems: 'center',
    },
    goalButtonText: {
      fontSize: 28,
      fontWeight: '300',
      color: isDarkMode ? '#E5E7EB' : '#1F2937',
    },
    goalBadge: {
      backgroundColor: isDarkMode ? '#3B82F6' : '#2563EB',
      paddingHorizontal: 24,
      paddingVertical: 8,
      borderRadius: 20,
      minWidth: 72,
      alignItems: 'center',
      marginHorizontal: 20,
    },
    goalValue: {
      fontSize: 28,
      fontWeight: '700',
      color: '#FFFFFF',
    },
    logsListHeader: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      paddingHorizontal: 20,
      paddingTop: 20,
      paddingBottom: 8,
    },
    logsListTitle: {
      fontSize: 14,
      fontWeight: '600',
      color: isDarkMode ? '#9CA3AF' : '#6B7280',
    },
    clearAllText: {
      fontSize: 14,
      fontWeight: '600',
      color: isDarkMode ? '#EF4444' : '#DC2626',
    },
    emptyState: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      padding: 40,
    },
    emptyStateText: {
      fontSize: 18,
      fontWeight: '600',
      color: isDarkMode ? '#9CA3AF' : '#6B7280',
    },
    emptyStateHint: {
      fontSize: 14,
      color: isDarkMode ? '#6B7280' : '#9CA3AF',
      marginTop: 8,
      textAlign: 'center',
    },
    logsListContent: {
      paddingHorizontal: 16,
      paddingBottom: 24,
    },
    logRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 14,
      paddingHorizontal: 16,
      backgroundColor: isDarkMode ? '#1A1F2E' : '#FFFFFF',
      borderRadius: 12,
    },
    logRowLeft: {
      flex: 1,
    },
    logRowDate: {
      fontSize: 15,
      fontWeight: '600',
      color: isDarkMode ? '#E5E7EB' : '#1F2937',
    },
    logRowDetail: {
      fontSize: 13,
      color: isDarkMode ? '#9CA3AF' : '#6B7280',
      marginTop: 4,
    },
    logRowBadge: {
      width: 28,
      height: 28,
      borderRadius: 14,
      alignItems: 'center',
      justifyContent: 'center',
      marginLeft: 12,
    },
    logRowBadgeComplete: {
      backgroundColor: isDarkMode ? '#10B981' : '#059669',
    },
    logRowBadgePartial: {
      backgroundColor: isDarkMode ? '#374151' : '#D1D5DB',
    },
    logRowBadgeText: {
      color: '#FFFFFF',
      fontSize: 14,
      fontWeight: '700',
    },
    logsFooterHint: {
      fontSize: 12,
      color: isDarkMode ? '#6B7280' : '#9CA3AF',
      textAlign: 'center',
      paddingVertical: 12,
    },
    timerCard: {
      backgroundColor: isDarkMode ? '#1A1F2E' : '#FFFFFF',
      borderRadius: 16,
      padding: 16,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.1,
      shadowRadius: 8,
      elevation: 4,
    },
    timerLabel: {
      fontSize: 12,
      fontWeight: '600',
      color: isDarkMode ? '#9CA3AF' : '#6B7280',
      marginBottom: 6,
      textAlign: 'center',
    },
    timerDisplay: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
    },
    timerButton: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: isDarkMode ? '#374151' : '#E5E7EB',
      justifyContent: 'center',
      alignItems: 'center',
    },
    timerButtonText: {
      fontSize: 22,
      fontWeight: '300',
      color: isDarkMode ? '#E5E7EB' : '#1F2937',
    },
    timerButtonDisabled: {
      opacity: 0.3,
    },
    timerTextContainer: {
      marginHorizontal: 20,
      alignItems: 'center',
    },
    timerText: {
      fontSize: 30,
      fontWeight: '700',
      color: isDarkMode ? '#FFFFFF' : '#1F2937',
      fontVariant: ['tabular-nums'],
    },
    progressBar: {
      width: 140,
      height: 3,
      backgroundColor: isDarkMode ? '#374151' : '#E5E7EB',
      borderRadius: 2,
      marginTop: 6,
      overflow: 'hidden',
    },
    progressFill: {
      height: '100%',
      backgroundColor: isDarkMode ? '#60A5FA' : '#3B82F6',
      borderRadius: 2,
    },
    strengthCard: {
      backgroundColor: isDarkMode ? '#1A1F2E' : '#FFFFFF',
      borderRadius: 16,
      padding: 24,
      marginTop: 16,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.1,
      shadowRadius: 8,
      elevation: 4,
    },
    strengthLabel: {
      fontSize: 16,
      fontWeight: '600',
      color: isDarkMode ? '#9CA3AF' : '#6B7280',
      textAlign: 'center',
      marginBottom: 16,
    },
    strengthDisplay: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: 20,
    },
    strengthButton: {
      width: 56,
      height: 56,
      borderRadius: 28,
      backgroundColor: isDarkMode ? '#374151' : '#E5E7EB',
      justifyContent: 'center',
      alignItems: 'center',
    },
    strengthButtonText: {
      fontSize: 32,
      fontWeight: '300',
      color: isDarkMode ? '#E5E7EB' : '#1F2937',
    },
    strengthBadge: {
      backgroundColor: isDarkMode ? '#3B82F6' : '#2563EB',
      paddingHorizontal: 24,
      paddingVertical: 12,
      borderRadius: 24,
      minWidth: 80,
      alignItems: 'center',
      marginHorizontal: 24,
    },
    strengthValue: {
      fontSize: 32,
      fontWeight: '700',
      color: '#FFFFFF',
    },
    sliderContainer: {
      flexDirection: 'row',
      alignItems: 'center',
    },
    slider: {
      flex: 1,
      marginHorizontal: 12,
    },
    sliderMinMax: {
      fontSize: 14,
      fontWeight: '600',
      color: isDarkMode ? '#6B7280' : '#9CA3AF',
      width: 24,
      textAlign: 'center',
    },
    controlsContainer: {
      marginTop: 24,
    },
    mainButton: {
      height: 64,
      borderRadius: 32,
      justifyContent: 'center',
      alignItems: 'center',
      flexDirection: 'row',
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.2,
      shadowRadius: 8,
      elevation: 6,
    },
    startButton: {
      backgroundColor: isDarkMode ? '#10B981' : '#059669',
    },
    stopButton: {
      backgroundColor: isDarkMode ? '#EF4444' : '#DC2626',
    },
    scanButton: {
      backgroundColor: isDarkMode ? '#3B82F6' : '#2563EB',
    },
    scanningButton: {
      opacity: 0.7,
    },
    mainButtonText: {
      fontSize: 20,
      fontWeight: '700',
      color: '#FFFFFF',
      letterSpacing: 0.5,
    },
    buttonSpinner: {
      marginRight: 12,
    },
  });

export default App;
