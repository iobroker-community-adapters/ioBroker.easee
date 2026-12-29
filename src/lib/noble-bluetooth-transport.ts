import { createRequire } from "node:module";
import type {
  Characteristic,
  DisconnectReason,
  Noble,
  Peripheral,
  Service,
} from "@stoprocent/noble";
import type HciStatusMessage from "@stoprocent/noble/lib/hci-status-message.js";
import type * as DbusNext from "dbus-next";
import {
  BLUETOOTH_CHARACTERISTICS,
  BLUETOOTH_SERVICE_UUID,
} from "./bluetooth-protocol.ts";
import type { BluetoothChannel } from "./bluetooth-protocol.ts";
import { applyNobleHciMtuWorkaround } from "./noble-hci-mtu-workaround.ts";
import {
  bluetoothDiagnosticNow,
  logBluetoothDiagnostic,
} from "./bluetooth-diagnostics.ts";
import type { BluetoothDiagnosticLogger } from "./bluetooth-diagnostics.ts";
import {
  raceWithAbortSignal,
  raceWithTimeoutAndAbort,
  withBluetoothTeardownTimeout,
} from "./bluetooth-transport.ts";
import type {
  BluetoothAdapterState,
  BluetoothBondingStatus,
  BluetoothAdapterStatusProvider,
  BluetoothCandidate,
  BluetoothDiscoveryOptions,
  BluetoothLink,
  BluetoothScanner,
  BluetoothTimerApi,
} from "./bluetooth-transport.ts";
import { validateTimeoutMs } from "./timeout.ts";

type MessageBus = DbusNext.MessageBus;
type NobleFactory = (binding?: NobleBinding) => Promise<Noble>;
type NobleBluetoothScannerInterfaces = BluetoothScanner &
  BluetoothAdapterStatusProvider;
type NobleBinding = "hci" | "dbus" | "mac" | "win";
type NobleDbusDeviceInterfaceInternals = {
  Connect?: (...args: unknown[]) => Promise<unknown>;
};
type NobleDbusDeviceProxyInternals = {
  getInterface?: (name: string) => NobleDbusDeviceInterfaceInternals;
};
type NobleDbusDeviceInternals = { proxy?: NobleDbusDeviceProxyInternals };
type NobleDbusConnectCancellation = {
  requested: boolean;
  connectDispatched: boolean;
  disconnectRequested: boolean;
  restoreConnectGuard?: () => void;
};
type NobleDbusBindingsInternals = {
  _adapterPath?: string | null;
  _connect?: (id: string) => Promise<void>;
  _devices?: Map<string, NobleDbusDeviceInternals>;
  _disconnect?: (id: string) => Promise<void>;
  _ensureDeviceProxy?: (id: string) => Promise<unknown>;
};
type NobleWithDbusBindingsInternals = Noble & {
  _bindings?: NobleDbusBindingsInternals;
};

const NOBLE_BINDINGS = new Set(["hci", "dbus", "mac", "win"]);
const requireFromAdapter = createRequire(__filename);

// Noble and dbus-next are loaded on first use only, so importing this module
// loads neither. The ble-gateway transport shares the adapter's Bluetooth code
// but must not load Noble, dbus-next or the HCI socket.
function systemBus(): MessageBus {
  const dbus = requireFromAdapter("dbus-next") as typeof DbusNext;
  return dbus.systemBus();
}

function hciStatusMessage(reason: number): string {
  const describe = requireFromAdapter(
    "@stoprocent/noble/lib/hci-status-message.js",
  ) as typeof HciStatusMessage;
  return describe(reason);
}

/**
 * Ensures the Noble package itself can resolve its optional D-Bus peer.
 *
 * @param resolveDependency Resolver rooted at Noble's module path.
 */
export function ensureNobleDbusDependency(
  resolveDependency: (moduleName: string) => string,
): void {
  try {
    resolveDependency("dbus-next");
  } catch (error) {
    throw new Error(
      'The Noble D-Bus binding cannot resolve "dbus-next". Reinstall the adapter dependencies so it is available to @stoprocent/noble.',
      { cause: error },
    );
  }
}

/**
 * Selects a Noble binding from the adapter setting and runtime platform.
 *
 * @param platform - Runtime platform.
 * @param configuredBinding - Adapter setting; `auto` selects the platform default.
 * @param automaticHciFallback - Whether Automatic should use Raw HCI as a fallback.
 */
export function resolveNobleBinding(
  platform: NodeJS.Platform,
  configuredBinding?: string,
  automaticHciFallback?: boolean,
): NobleBinding {
  const configured = configuredBinding?.trim().toLowerCase();
  if (configured && configured !== "auto" && NOBLE_BINDINGS.has(configured)) {
    return configured as NobleBinding;
  }

  if (platform === "linux") {
    return automaticHciFallback ? "hci" : "dbus";
  }

  switch (platform) {
    case "darwin":
      return "mac";
    case "win32":
      return "win";
    case "freebsd":
      return "hci";
    default:
      throw new Error(`Unsupported Bluetooth platform: ${platform}`);
  }
}

const CHANNELS = Object.keys(BLUETOOTH_CHARACTERISTICS) as BluetoothChannel[];
const CHARACTERISTIC_UUIDS = Object.values(BLUETOOTH_CHARACTERISTICS);
const BLUEZ_SERVICE = "org.bluez";
const BLUEZ_ADAPTER_INTERFACE = "org.bluez.Adapter1";
const BLUEZ_DEVICE_INTERFACE = "org.bluez.Device1";
const BLUEZ_OBJECT_MANAGER_INTERFACE = "org.freedesktop.DBus.ObjectManager";
const BLUEZ_PAIR_TIMEOUT_MS = 30_000;
// A finite controller-side timeout also closes the pairing window if the process dies.
const BLUEZ_TEMPORARY_PAIRABLE_SECONDS = 45;
const BLUEZ_BOND_REMOVAL_TIMEOUT_MS = 30_000;
const CHARACTERISTIC_DISCOVERY_RETRY_QUIET_WINDOW_MS = 250;
const EASEE_MANUFACTURER_ID = 3118;
const CLIENT_CHARACTERISTIC_CONFIGURATION_UUIDS = new Set([
  "2902",
  "0000290200001000800000805f9b34fb",
]);

function normalizeUuid(uuid: string): string {
  return uuid.toLowerCase().replace(/-/g, "");
}

function isAttributeNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /attribute (?:could not be found|not found)/i.test(message);
}

function isPeripheralConnected(peripheral: Peripheral): boolean {
  return peripheral.state === "connected";
}

function hasService(peripheral: Peripheral, serviceUuid: string): boolean {
  const advertised = peripheral.advertisement?.serviceUuids;
  return (
    Array.isArray(advertised) &&
    advertised.some(
      (uuid) => normalizeUuid(uuid) === normalizeUuid(serviceUuid),
    )
  );
}

function hasEaseeManufacturerId(peripheral: Peripheral): boolean {
  const data = peripheral.advertisement?.manufacturerData;
  return (
    Buffer.isBuffer(data) &&
    data.length >= 2 &&
    data.readUInt16LE(0) === EASEE_MANUFACTURER_ID
  );
}

function waitForAdapterPoweredOn(
  noble: Noble,
  timeoutMs: number,
  cancellation: AbortSignal,
  timers: BluetoothTimerApi,
): Promise<void> {
  if (noble.state === "poweredOn") {
    return Promise.resolve();
  }

  let timer: ioBroker.Timeout | undefined;
  let onStateChange: ((state: BluetoothAdapterState) => void) | undefined;
  const readiness = new Promise<void>((resolve, reject) => {
    onStateChange = (state) => {
      if (state === "poweredOn") {
        resolve();
      }
    };
    noble.on("stateChange", onStateChange);
    if (noble.state === "poweredOn") {
      resolve();
      return;
    }
    timer = timers.setTimeout(
      () => reject(new Error("Timed out waiting for the BLE adapter")),
      timeoutMs,
    );
  });

  return raceWithAbortSignal(
    readiness,
    cancellation,
    () => new Error("BLE discovery cancelled"),
  ).finally(() => {
    if (timer) {
      timers.clearTimeout(timer);
    }
    if (onStateChange) {
      noble.removeListener("stateChange", onStateChange);
    }
  });
}

function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string,
  timers: BluetoothTimerApi,
  cancellation?: AbortSignal,
  cancellationMessage = "BLE operation cancelled",
): Promise<T> {
  return raceWithTimeoutAndAbort(
    operation,
    timeoutMs,
    timers,
    () => new Error(message),
    cancellation,
    () => new Error(cancellationMessage),
  );
}

type RegisterCloseCancellation = (cancel: () => void) => () => void;

function withScannerClose<T>(
  operation: Promise<T>,
  scannerClosed: AbortSignal,
): Promise<T> {
  return raceWithAbortSignal(
    operation,
    scannerClosed,
    () => new Error("BLE scanner is closed"),
  );
}

function waitForCharacteristicRetryQuietWindow(
  timers: BluetoothTimerApi,
  registerCloseCancellation: RegisterCloseCancellation,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timer: ioBroker.Timeout | undefined;
    let settled = false;
    let unregister = (): void => undefined;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      unregister();
      unregister = (): void => undefined;
      if (timer) {
        timers.clearTimeout(timer);
        timer = undefined;
      }
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    unregister = registerCloseCancellation(() =>
      finish(new Error("BLE scanner is closed")),
    );
    if (!settled) {
      timer = timers.setTimeout(
        () => finish(),
        CHARACTERISTIC_DISCOVERY_RETRY_QUIET_WINDOW_MS,
      );
    }
  });
}

function unwrapDbusValue(value: unknown): unknown {
  if (value && typeof value === "object" && "value" in value) {
    return value.value;
  }
  return value;
}

/** BlueZ pairing using an application-scoped agent, never the default agent. */
export async function inspectOrBondBluezCharger(
  address: string,
  serial: string,
  pair: boolean,
  timers: BluetoothTimerApi,
  busFactory: () => MessageBus = systemBus,
  scannerClosed?: AbortSignal,
  options: {
    readonly connectedLink?: boolean;
    readonly adapterPath?: string;
    readonly allowLegacyStatus?: boolean;
    readonly disconnectAfterPair?: boolean;
    readonly allowTemporaryPairable?: boolean;
  } = {},
): Promise<BluetoothBondingStatus> {
  if (scannerClosed?.aborted) {
    throw new Error("BLE bonding cancelled");
  }
  const bus = busFactory();
  bus.on("error", () => undefined);
  let finished = false;
  const stopped = (): boolean => scannerClosed?.aborted === true || finished;
  let cancelPairing: (() => Promise<unknown>) | undefined;
  let unregister: (() => Promise<unknown>) | undefined;
  let restorePairable: (() => Promise<void>) | undefined;
  const assertActive = (): void => {
    if (stopped()) {
      throw new Error("BLE bonding cancelled");
    }
  };
  const operation = (async (): Promise<BluetoothBondingStatus> => {
    assertActive();
    const root = await bus.getProxyObject(BLUEZ_SERVICE, "/");
    const manager = root.getInterface(BLUEZ_OBJECT_MANAGER_INTERFACE);
    const objects = (await manager.GetManagedObjects()) as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    let matches = Object.entries(objects).filter(([, interfaces]) => {
      const props = interfaces[BLUEZ_DEVICE_INTERFACE];
      return (
        unwrapDbusValue(props?.Name) === serial &&
        String(unwrapDbusValue(props?.Address)).toUpperCase() ===
          address.toUpperCase()
      );
    });
    // A BlueZ Device1 belongs to a particular controller. Use the same
    // controller as Noble when known; otherwise select only an unambiguous
    // connected or previously bonded device. Never pair an arbitrary match.
    if (options.adapterPath) {
      matches = matches.filter(([path]) =>
        path.startsWith(`${options.adapterPath}/`),
      );
    } else if (matches.length > 1) {
      const connected = matches.filter(
        ([, entry]) =>
          unwrapDbusValue(entry[BLUEZ_DEVICE_INTERFACE].Connected) === true,
      );
      const bonded = matches.filter(
        ([, entry]) =>
          unwrapDbusValue(entry[BLUEZ_DEVICE_INTERFACE].Bonded) === true,
      );
      if (options.connectedLink && connected.length === 1) {
        matches = connected;
      } else if (!options.connectedLink && bonded.length === 1) {
        matches = bonded;
      }
    }
    if (matches.length !== 1) {
      throw new Error("No unique verified BlueZ charger");
    }
    const [devicePath, interfaces] = matches[0];
    const path =
      /^\/org\/bluez\/(hci\d+)\/dev_([0-9A-F]{2}(?:_[0-9A-F]{2}){5})$/i.exec(
        devicePath,
      );
    if (
      !path ||
      path[2].replace(/_/g, ":").toUpperCase() !== address.toUpperCase()
    ) {
      throw new Error("Invalid BlueZ charger path");
    }
    const readStatus = (
      properties: Record<string, unknown>,
    ): BluetoothBondingStatus => {
      const paired = unwrapDbusValue(properties.Paired);
      const bonded = unwrapDbusValue(properties.Bonded);
      // Older BlueZ releases expose Paired but not Bonded. Preserve the existing
      // direct-link pairing behavior without claiming a persistent bond.
      if (
        (options.connectedLink || options.allowLegacyStatus) &&
        typeof paired === "boolean" &&
        bonded === undefined
      ) {
        return { paired, bonded: false };
      }
      if (typeof paired !== "boolean" || typeof bonded !== "boolean") {
        throw Object.assign(
          new Error("BlueZ cannot report persistent bonding status"),
          { code: "BONDING_UNAVAILABLE" },
        );
      }
      return { paired, bonded };
    };
    const status = readStatus(interfaces[BLUEZ_DEVICE_INTERFACE]);
    if (!pair || status.bonded || status.paired) {
      return status;
    }
    const adapterPath = `/org/bluez/${path[1]}`;
    const adapterProps = objects[adapterPath]?.[BLUEZ_ADAPTER_INTERFACE];
    const initiallyPairable = unwrapDbusValue(adapterProps?.Pairable);
    if (
      initiallyPairable !== true &&
      (initiallyPairable !== false || !options.allowTemporaryPairable)
    ) {
      throw Object.assign(new Error("BlueZ pairable mode is disabled"), {
        code: "BONDING_PAIRABLE_DISABLED",
      });
    }
    if (
      !options.connectedLink &&
      unwrapDbusValue(interfaces[BLUEZ_DEVICE_INTERFACE].Connected) === true
    ) {
      throw Object.assign(
        new Error("Charger already has an active BlueZ connection"),
        { code: "BONDING_BUSY" },
      );
    }
    const device = (
      await bus.getProxyObject(BLUEZ_SERVICE, devicePath)
    ).getInterface(BLUEZ_DEVICE_INTERFACE);
    const managerAgent = (
      await bus.getProxyObject(BLUEZ_SERVICE, "/org/bluez")
    ).getInterface("org.bluez.AgentManager1");
    assertActive();
    const dbus = requireFromAdapter("dbus-next") as typeof DbusNext;
    const agentPath = `/org/iobroker/easee/agent_${process.pid}`;
    // NoInputNoOutput is the charger's advertised capability. An explicit human
    // confirmation in Admin authorizes only this verified charger, not other devices.
    class Agent extends dbus.interface.Interface {
      constructor() {
        super("org.bluez.Agent1");
      }
      Release(): void {
        /* Registration is also released when the bus disconnects. */
      }
      Cancel(): void {
        /* BlueZ reports Pair() cancellation to the caller. */
      }
      private verify(target: string): void {
        if (stopped() || target !== devicePath) {
          throw new dbus.DBusError(
            "org.bluez.Error.Rejected",
            "Unexpected device",
          );
        }
      }
      RequestAuthorization(target: string): void {
        this.verify(target);
      }
      RequestConfirmation(target: string, _passkey: number): void {
        this.verify(target);
      }
      AuthorizeService(): void {
        throw new dbus.DBusError(
          "org.bluez.Error.Rejected",
          "Service authorization is not requested",
        );
      }
      RequestPinCode(): string {
        throw new dbus.DBusError(
          "org.bluez.Error.Rejected",
          "PIN pairing is not supported",
        );
      }
      RequestPasskey(): number {
        throw new dbus.DBusError(
          "org.bluez.Error.Rejected",
          "Passkey pairing is not supported",
        );
      }
    }
    Agent.configureMembers({
      methods: {
        Release: {},
        Cancel: {},
        RequestAuthorization: { inSignature: "o" },
        RequestConfirmation: { inSignature: "ou" },
        AuthorizeService: { inSignature: "os" },
        RequestPinCode: { inSignature: "o", outSignature: "s" },
        RequestPasskey: { inSignature: "o", outSignature: "u" },
      },
    });
    const agent = new Agent();
    bus.export(agentPath, agent);
    await managerAgent.RegisterAgent(agentPath, "NoInputNoOutput");
    unregister = () => managerAgent.UnregisterAgent(agentPath);
    assertActive();
    if (initiallyPairable === false && options.allowTemporaryPairable) {
      // Do not change global settings until the exact charger and scoped agent
      // are verified. No shell, sudo, default agent or Discoverable change.
      const props = (
        await bus.getProxyObject(BLUEZ_SERVICE, adapterPath)
      ).getInterface("org.freedesktop.DBus.Properties");
      const get = async (name: string): Promise<unknown> =>
        unwrapDbusValue(await props.Get(BLUEZ_ADAPTER_INTERFACE, name));
      const previousPairable = await get("Pairable");
      if (previousPairable === false) {
        const previousTimeout = await get("PairableTimeout");
        if (
          typeof previousTimeout !== "number" ||
          !Number.isInteger(previousTimeout) ||
          previousTimeout < 0 ||
          previousTimeout > 0xffffffff
        ) {
          throw Object.assign(
            new Error(
              "BlueZ cannot provide a bounded temporary pairing window",
            ),
            { code: "BONDING_PAIRABLE_DISABLED" },
          );
        }
        const setTimeoutProperty = (seconds: number): Promise<unknown> =>
          props.Set(
            BLUEZ_ADAPTER_INTERFACE,
            "PairableTimeout",
            new dbus.Variant("u", seconds),
          );
        const setPairable = (value: boolean): Promise<unknown> =>
          props.Set(
            BLUEZ_ADAPTER_INTERFACE,
            "Pairable",
            new dbus.Variant("b", value),
          );
        let enableAttempted = false;
        restorePairable = async (): Promise<void> => {
          const currentTimeout = await get("PairableTimeout");
          // Do not overwrite another application's controller changes.
          if (currentTimeout !== BLUEZ_TEMPORARY_PAIRABLE_SECONDS) {
            if (
              !enableAttempted &&
              currentTimeout === previousTimeout &&
              (await get("Pairable")) === false
            ) {
              return;
            }
            throw new Error(
              "BlueZ pairing settings changed externally; not overwritten",
            );
          }
          if (enableAttempted && (await get("Pairable")) === true) {
            await setPairable(false);
          }
          // Never restore a possibly unlimited timeout while the controller is pairable.
          if ((await get("Pairable")) !== false) {
            throw new Error(
              "BlueZ temporary pairing window could not be closed; bounded timeout remains active",
            );
          }
          if (previousTimeout !== BLUEZ_TEMPORARY_PAIRABLE_SECONDS) {
            await setTimeoutProperty(previousTimeout);
          }
          if ((await get("PairableTimeout")) !== previousTimeout) {
            throw new Error(
              "BlueZ did not restore the previous pairing timeout",
            );
          }
        };
        assertActive();
        if (previousTimeout !== BLUEZ_TEMPORARY_PAIRABLE_SECONDS) {
          await setTimeoutProperty(BLUEZ_TEMPORARY_PAIRABLE_SECONDS);
        }
        assertActive();
        if (
          (await get("PairableTimeout")) !== BLUEZ_TEMPORARY_PAIRABLE_SECONDS ||
          (await get("Pairable")) !== false
        ) {
          throw new Error(
            "BlueZ temporary pairing window could not be established safely",
          );
        }
        assertActive();
        enableAttempted = true;
        await setPairable(true);
        assertActive();
        if ((await get("Pairable")) !== true) {
          throw new Error("BlueZ refused the temporary pairing window");
        }
      } else if (previousPairable !== true) {
        throw new Error("BlueZ pairing mode could not be verified");
      }
    }
    assertActive();
    cancelPairing = () => device.CancelPairing();
    await device.Pair();
    cancelPairing = undefined;
    assertActive();
    const refreshed = (await manager.GetManagedObjects()) as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const properties = refreshed[devicePath]?.[BLUEZ_DEVICE_INTERFACE] ?? {};
    const result = readStatus(properties);
    // Pair itself creates a temporary ACL connection. Only release the link
    // created by this request, not an already bonded/connected charger.
    if (
      options.disconnectAfterPair &&
      !options.connectedLink &&
      (result.paired || result.bonded) &&
      unwrapDbusValue(properties.Connected) === true
    ) {
      assertActive();
      try {
        await device.Disconnect();
      } catch (error) {
        const latest = (await manager.GetManagedObjects()) as Record<
          string,
          Record<string, Record<string, unknown>>
        >;
        if (
          unwrapDbusValue(
            latest[devicePath]?.[BLUEZ_DEVICE_INTERFACE]?.Connected,
          ) !== false
        ) {
          throw error;
        }
      }
      assertActive();
      const disconnected = (await manager.GetManagedObjects()) as Record<
        string,
        Record<string, Record<string, unknown>>
      >;
      if (
        unwrapDbusValue(
          disconnected[devicePath]?.[BLUEZ_DEVICE_INTERFACE]?.Connected,
        ) !== false
      ) {
        throw new Error("BlueZ pairing connection is still open");
      }
      return readStatus(
        disconnected[devicePath]?.[BLUEZ_DEVICE_INTERFACE] ?? {},
      );
    }
    return result;
  })();
  let outcome: BluetoothBondingStatus | undefined;
  let operationError: unknown;
  let restoreError: unknown;
  try {
    outcome = await withTimeout(
      operation,
      BLUEZ_PAIR_TIMEOUT_MS,
      "BlueZ bonding timed out",
      timers,
      scannerClosed,
      "BLE scanner is closed",
    );
  } catch (error) {
    operationError = error;
  } finally {
    finished = true;
    // Cancellation targets only the request initiated by this method. Closing
    // the bus always releases its agent, including after a registration race.
    if (cancelPairing) {
      await withBluetoothTeardownTimeout(
        cancelPairing(),
        "BlueZ cancel pairing",
      ).catch(() => undefined);
    }
    if (restorePairable) {
      try {
        await withBluetoothTeardownTimeout(
          restorePairable(),
          "BlueZ restore temporary pairing settings",
        );
      } catch (error) {
        restoreError = error;
      }
    }
    if (unregister) {
      await withBluetoothTeardownTimeout(
        unregister(),
        "BlueZ unregister agent",
      ).catch(() => undefined);
    }
    try {
      bus.disconnect();
    } catch {
      /* Already closed. */
    }
  }
  if (restoreError) {
    throw new Error(
      "Could not restore BlueZ temporary pairing settings; check the host's pairing mode",
      { cause: restoreError },
    );
  }
  if (!outcome) {
    throw operationError instanceof Error
      ? operationError
      : new Error("BlueZ pairing failed", { cause: operationError });
  }
  return outcome;
}

/** Removes only a paired BlueZ device whose remote name exactly matches its configured serial. */
export async function removeBluezBondBySerial(
  serial: string,
  timers: BluetoothTimerApi,
  timeoutMs = BLUEZ_BOND_REMOVAL_TIMEOUT_MS,
  busFactory: () => MessageBus = systemBus,
  scannerClosed?: AbortSignal,
): Promise<void> {
  validateTimeoutMs(timeoutMs, "BlueZ bond removal timeout");
  if (!/^[A-Za-z0-9_-]+$/.test(serial)) {
    throw new Error("Invalid configured charger serial");
  }
  if (scannerClosed?.aborted) {
    throw new Error("BLE scanner is closed");
  }
  const bus = busFactory();
  bus.on("error", () => undefined);
  const timeoutMessage = `BlueZ bond removal timed out after ${timeoutMs} ms`;
  const operation = (async () => {
    const root = await bus.getProxyObject(BLUEZ_SERVICE, "/");
    const objectManager = root.getInterface(BLUEZ_OBJECT_MANAGER_INTERFACE);
    const objects = (await objectManager.GetManagedObjects()) as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const matches = Object.entries(objects).filter(([, interfaces]) => {
      const properties = interfaces[BLUEZ_DEVICE_INTERFACE];
      return (
        unwrapDbusValue(properties?.Name) === serial &&
        unwrapDbusValue(properties?.Paired) === true
      );
    });
    if (matches.length === 0) {
      return;
    }
    if (matches.length !== 1) {
      throw new Error(
        "Multiple paired BlueZ devices match the configured charger",
      );
    }

    const [devicePath, interfaces] = matches[0];
    const properties = interfaces[BLUEZ_DEVICE_INTERFACE];
    const address = unwrapDbusValue(properties?.Address);
    if (
      typeof address !== "string" ||
      !/^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/i.test(address)
    ) {
      throw new Error("The matching BlueZ device has an invalid address");
    }
    const pathMatch =
      /^\/org\/bluez\/([^/]+)\/(dev_[0-9A-F]{2}(?:_[0-9A-F]{2}){5})$/i.exec(
        devicePath,
      );
    if (
      !pathMatch ||
      pathMatch[2].toUpperCase() !==
        `DEV_${address.toUpperCase().replace(/:/g, "_")}`
    ) {
      throw new Error("The matching BlueZ device path is invalid");
    }

    const adapterPath = `/org/bluez/${pathMatch[1]}`;
    const adapterObject = await bus.getProxyObject(BLUEZ_SERVICE, adapterPath);
    const adapter = adapterObject.getInterface(BLUEZ_ADAPTER_INTERFACE);
    if (scannerClosed?.aborted) {
      throw new Error("BLE scanner is closed");
    }
    await adapter.RemoveDevice(devicePath);
  })();

  try {
    await withTimeout(
      operation,
      timeoutMs,
      timeoutMessage,
      timers,
      scannerClosed,
      "BLE scanner is closed",
    );
  } catch (error) {
    if (error instanceof Error && error.message === timeoutMessage) {
      throw error;
    }
    throw new Error("BlueZ bond removal failed", { cause: error });
  } finally {
    try {
      bus.disconnect();
    } catch {
      // BlueZ may already have closed the system-bus connection.
    }
  }
}

function canNobleResolveDependency(moduleName: string): boolean {
  try {
    const noblePackagePath = requireFromAdapter.resolve(
      "@stoprocent/noble/package.json",
    );
    createRequire(noblePackagePath).resolve(moduleName);
    return true;
  } catch {
    return false;
  }
}

function canNobleResolveDbusDependency(): boolean {
  return canNobleResolveDependency("dbus-next");
}

function canNobleResolveHciDependency(): boolean {
  return canNobleResolveDependency("@stoprocent/bluetooth-hci-socket");
}

/** Removes a configured charger's bond only when this runtime would use BlueZ. */
export async function removeConfiguredBluezBond(
  serial: string,
  configuredBinding: string | undefined,
  timers: BluetoothTimerApi,
  busFactory: () => MessageBus = systemBus,
): Promise<void> {
  if (process.platform !== "linux") {
    return;
  }
  const selectedBinding = resolveNobleBinding(
    process.platform,
    configuredBinding,
  );
  const automaticHciFallback =
    selectedBinding === "dbus" &&
    !canNobleResolveDbusDependency() &&
    canNobleResolveHciDependency();
  if (
    resolveNobleBinding(
      process.platform,
      configuredBinding,
      automaticHciFallback,
    ) !== "dbus"
  ) {
    return;
  }
  await removeBluezBondBySerial(serial, timers, undefined, busFactory);
}

function loadDefaultNoble(binding?: NobleBinding): Promise<Noble> {
  const selectedBinding = binding ?? resolveNobleBinding(process.platform);

  if (selectedBinding === "dbus") {
    const noblePackagePath = requireFromAdapter.resolve(
      "@stoprocent/noble/package.json",
    );
    const requireFromNoble = createRequire(noblePackagePath);
    ensureNobleDbusDependency((moduleName) =>
      requireFromNoble.resolve(moduleName),
    );
  }

  if (selectedBinding === "hci") {
    try {
      const gattConstructor = requireFromAdapter(
        "@stoprocent/noble/lib/hci-socket/gatt.js",
      ) as { prototype?: unknown };
      const bindingsConstructor = requireFromAdapter(
        "@stoprocent/noble/lib/hci-socket/bindings.js",
      ) as { prototype?: unknown };
      applyNobleHciMtuWorkaround(
        selectedBinding,
        typeof gattConstructor === "function"
          ? gattConstructor.prototype
          : undefined,
        typeof bindingsConstructor === "function"
          ? bindingsConstructor.prototype
          : undefined,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("Raw HCI ATT MTU workaround is incompatible")
      ) {
        throw error;
      }
      throw new Error(
        "Raw HCI ATT MTU workaround could not load or patch @stoprocent/noble's expected HCI GATT implementation",
        { cause: error },
      );
    }
  }

  const withBindings = requireFromAdapter(
    "@stoprocent/noble/lib/resolve-bindings.js",
  ) as (bindingType: string) => Noble;
  return Promise.resolve(withBindings(selectedBinding));
}

function matchingCharacteristics(
  characteristics: readonly Characteristic[],
  uuid: string,
): Characteristic[] {
  return characteristics.filter(
    (characteristic) =>
      normalizeUuid(characteristic.uuid) === normalizeUuid(uuid),
  );
}

function exactCharacteristic(
  characteristics: readonly Characteristic[],
  uuid: string,
): Characteristic {
  const matches = matchingCharacteristics(characteristics, uuid);
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one BLE characteristic ${uuid}; found ${matches.length}`,
    );
  }
  return matches[0];
}

async function resolveCharacteristics(
  peripheral: Peripheral,
  timers: BluetoothTimerApi,
  diagnosticLogger: BluetoothDiagnosticLogger | undefined,
  retryIncompleteCharacteristics: boolean,
  scannerClosed: AbortSignal,
  registerCloseCancellation: RegisterCloseCancellation,
): Promise<ReadonlyMap<BluetoothChannel, Characteristic>> {
  const serviceDiscoveryStartedAt = bluetoothDiagnosticNow();
  logBluetoothDiagnostic(diagnosticLogger, "gatt.service_discovery", "started");
  let service: Service;
  try {
    const services = await withScannerClose(
      peripheral.discoverServicesAsync([normalizeUuid(BLUETOOTH_SERVICE_UUID)]),
      scannerClosed,
    );
    const matchingServices = services.filter(
      (candidate) =>
        normalizeUuid(candidate.uuid) === normalizeUuid(BLUETOOTH_SERVICE_UUID),
    );
    if (matchingServices.length !== 1) {
      throw new Error(
        `Expected exactly one BLE service ${BLUETOOTH_SERVICE_UUID}; found ${matchingServices.length}`,
      );
    }
    service = matchingServices[0];
    logBluetoothDiagnostic(
      diagnosticLogger,
      "gatt.service_discovery",
      "completed",
      {
        durationMs: bluetoothDiagnosticNow() - serviceDiscoveryStartedAt,
        fields: { matches: matchingServices.length },
      },
    );
  } catch (error) {
    logBluetoothDiagnostic(
      diagnosticLogger,
      "gatt.service_discovery",
      "failed",
      {
        durationMs: bluetoothDiagnosticNow() - serviceDiscoveryStartedAt,
        error,
      },
    );
    throw error;
  }

  const characteristicDiscoveryStartedAt = bluetoothDiagnosticNow();
  logBluetoothDiagnostic(
    diagnosticLogger,
    "gatt.characteristic_discovery",
    "started",
  );
  let attempt = 0;
  let missingCount: number | undefined;
  try {
    let characteristics: readonly Characteristic[] = [];
    while (true) {
      attempt++;
      missingCount = undefined;
      characteristics = await withScannerClose(
        service.discoverCharacteristicsAsync(
          CHARACTERISTIC_UUIDS.map(normalizeUuid),
        ),
        scannerClosed,
      );
      const missingChannels: BluetoothChannel[] = [];
      for (const channel of CHANNELS) {
        const uuid = BLUETOOTH_CHARACTERISTICS[channel];
        const matches = matchingCharacteristics(characteristics, uuid);
        if (matches.length > 1) {
          exactCharacteristic(characteristics, uuid);
        }
        if (matches.length === 0) {
          missingChannels.push(channel);
        }
      }
      missingCount = missingChannels.length;
      if (missingCount === 0) {
        break;
      }
      if (attempt === 1 && retryIncompleteCharacteristics) {
        logBluetoothDiagnostic(
          diagnosticLogger,
          "gatt.characteristic_discovery",
          "retry",
          {
            durationMs:
              bluetoothDiagnosticNow() - characteristicDiscoveryStartedAt,
            fields: {
              attempt,
              missingCount,
              quietWindowMs: CHARACTERISTIC_DISCOVERY_RETRY_QUIET_WINDOW_MS,
            },
          },
        );
        await waitForCharacteristicRetryQuietWindow(
          timers,
          registerCloseCancellation,
        );
        continue;
      }
      exactCharacteristic(
        characteristics,
        BLUETOOTH_CHARACTERISTICS[missingChannels[0]],
      );
    }

    const resolved = new Map<BluetoothChannel, Characteristic>();
    for (const channel of CHANNELS) {
      const uuid = BLUETOOTH_CHARACTERISTICS[channel];
      const characteristic = exactCharacteristic(characteristics, uuid);
      resolved.set(channel, characteristic);
      logBluetoothDiagnostic(
        diagnosticLogger,
        "gatt.characteristic_resolved",
        "completed",
        {
          fields: {
            channel,
            uuid: normalizeUuid(characteristic.uuid),
            notify: characteristic.properties.includes("notify"),
            indicate: characteristic.properties.includes("indicate"),
            write: characteristic.properties.includes("write"),
            writeWithoutResponse: characteristic.properties.includes(
              "writeWithoutResponse",
            ),
          },
        },
      );
    }
    logBluetoothDiagnostic(
      diagnosticLogger,
      "gatt.characteristic_discovery",
      "completed",
      {
        durationMs: bluetoothDiagnosticNow() - characteristicDiscoveryStartedAt,
        fields: { count: resolved.size },
      },
    );
    return resolved;
  } catch (error) {
    if (attempt > 1) {
      logBluetoothDiagnostic(
        diagnosticLogger,
        "gatt.characteristic_discovery",
        "retry_failed",
        {
          durationMs:
            bluetoothDiagnosticNow() - characteristicDiscoveryStartedAt,
          fields: { attempt, missingCount },
          error,
        },
      );
    }
    logBluetoothDiagnostic(
      diagnosticLogger,
      "gatt.characteristic_discovery",
      "failed",
      {
        durationMs: bluetoothDiagnosticNow() - characteristicDiscoveryStartedAt,
        error,
      },
    );
    throw error;
  }
}

class NobleBluetoothLink implements BluetoothLink {
  private readonly notificationListeners = new Map<
    BluetoothChannel,
    (data: Buffer, isNotification: boolean) => void
  >();
  private readonly passiveNotificationChannels = new Set<BluetoothChannel>();
  private readonly disconnectListeners = new Set<() => void>();
  private disconnected = false;
  private closing?: Promise<void>;
  private readonly connectedAt = bluetoothDiagnosticNow();
  readonly pair?: () => Promise<void>;

  constructor(
    private readonly peripheral: Peripheral,
    private readonly characteristics: ReadonlyMap<
      BluetoothChannel,
      Characteristic
    >,
    pairDevice?: () => Promise<void>,
    private readonly allowCoreBluetoothCccdFallback = false,
    private readonly allowHciCccdlessNotifications = false,
    private readonly diagnosticLogger?: BluetoothDiagnosticLogger,
  ) {
    this.pair = pairDevice;
    peripheral.on("disconnect", this.handleDisconnect);
  }

  async subscribe(
    channel: BluetoothChannel,
    listener: (data: Buffer) => void,
  ): Promise<void> {
    const startedAt = bluetoothDiagnosticNow();
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.notification_setup",
      "started",
      { fields: { channel } },
    );
    let descriptorCount: number | undefined;
    let cccdPresent: boolean | undefined;
    try {
      this.assertConnected();
      const characteristic = this.getCharacteristic(channel);
      if (
        !characteristic.properties.some(
          (property) => property === "notify" || property === "indicate",
        )
      ) {
        throw new Error(
          `BLE ${channel} characteristic does not support notifications`,
        );
      }
      if (this.notificationListeners.has(channel)) {
        throw new Error(`BLE ${channel} characteristic is already subscribed`);
      }

      let acceptNonNotificationData = false;
      const onData = (
        data: Buffer,
        isNotification: boolean,
        error?: Error,
      ): void => {
        const accepted =
          !this.disconnected && (isNotification || acceptNonNotificationData);
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.characteristic_data",
          accepted ? "accepted" : "ignored",
          {
            ...(error === undefined ? {} : { error }),
            fields: {
              channel,
              uuid: normalizeUuid(characteristic.uuid),
              byteLength: Buffer.isBuffer(data) ? data.length : 0,
              isNotification,
              accepted,
              ...(!accepted
                ? {
                    ignoreReason: this.disconnected
                      ? "disconnected"
                      : "not_notification",
                  }
                : {}),
            },
          },
        );
        if (accepted) {
          listener(Buffer.from(data));
        }
      };
      characteristic.on("data", onData);
      this.notificationListeners.set(channel, onData);
      try {
        if (this.allowHciCccdlessNotifications) {
          const descriptors = await characteristic.discoverDescriptorsAsync();
          descriptorCount = descriptors.length;
          cccdPresent = descriptors.some((descriptor) =>
            CLIENT_CHARACTERISTIC_CONFIGURATION_UUIDS.has(
              normalizeUuid(descriptor.uuid),
            ),
          );
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.cccd_discovery",
            "completed",
            {
              durationMs: bluetoothDiagnosticNow() - startedAt,
              fields: { channel, descriptorCount, cccdPresent },
            },
          );
          if (!cccdPresent) {
            // Raw HCI dispatches unsolicited ATT notifications without a CCCD write.
            this.passiveNotificationChannels.add(channel);
            logBluetoothDiagnostic(
              this.diagnosticLogger,
              "transport.notification_setup",
              "completed",
              {
                durationMs: bluetoothDiagnosticNow() - startedAt,
                fields: {
                  channel,
                  mode: "passive",
                  descriptorCount,
                  cccdPresent,
                },
              },
            );
            return;
          }
        }
        await characteristic.subscribeAsync();
      } catch (error) {
        if (
          isAttributeNotFoundError(error) &&
          this.allowCoreBluetoothCccdFallback
        ) {
          acceptNonNotificationData = true;
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.notification_setup",
            "completed",
            {
              durationMs: bluetoothDiagnosticNow() - startedAt,
              fields: {
                channel,
                mode: "corebluetooth_fallback",
                ...(descriptorCount === undefined ? {} : { descriptorCount }),
                ...(cccdPresent === undefined ? {} : { cccdPresent }),
              },
            },
          );
          return;
        }
        characteristic.removeListener("data", onData);
        this.notificationListeners.delete(channel);
        if (isAttributeNotFoundError(error)) {
          throw new Error(
            `BLE ${channel} notification subscription failed with ATT Attribute Not Found. This Noble binding exposes no supported CCCD-less subscription API, so the Easee no-CCCD workaround cannot be used by this transport.`,
          );
        }
        throw error;
      }
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.notification_setup",
        "completed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          fields: {
            channel,
            mode: "subscribed",
            ...(descriptorCount === undefined ? {} : { descriptorCount }),
            ...(cccdPresent === undefined ? {} : { cccdPresent }),
          },
        },
      );
    } catch (error) {
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.notification_setup",
        "failed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          error,
          fields: {
            channel,
            ...(descriptorCount === undefined ? {} : { descriptorCount }),
            ...(cccdPresent === undefined ? {} : { cccdPresent }),
          },
        },
      );
      throw error;
    }
  }

  async write(channel: BluetoothChannel, data: Buffer): Promise<void> {
    const startedAt = bluetoothDiagnosticNow();
    const byteLength = Buffer.isBuffer(data) ? data.length : 0;
    const characteristicUuid = normalizeUuid(
      BLUETOOTH_CHARACTERISTICS[channel],
    );
    let responseMode = "unknown";
    const disconnectedBeforeWrite =
      this.disconnected || this.peripheral.state !== "connected";
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.write",
      "started",
      {
        fields: {
          channel,
          uuid: characteristicUuid,
          byteLength,
          responseMode,
          disconnectedBeforeWrite,
        },
      },
    );
    try {
      this.assertConnected();
      const characteristic = this.getCharacteristic(channel);
      const withoutResponse =
        characteristic.properties.includes("writeWithoutResponse") &&
        !characteristic.properties.includes("write");
      responseMode = withoutResponse
        ? "without_response"
        : characteristic.properties.includes("write")
          ? "with_response"
          : "unsupported";
      if (
        !characteristic.properties.includes("write") &&
        !characteristic.properties.includes("writeWithoutResponse")
      ) {
        throw new Error(
          `BLE ${channel} characteristic does not support writes`,
        );
      }
      await characteristic.writeAsync(Buffer.from(data), withoutResponse);
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.write",
        "completed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          fields: {
            channel,
            uuid: characteristicUuid,
            byteLength,
            responseMode,
            withoutResponse,
            disconnectedBeforeWrite,
          },
        },
      );
    } catch (error) {
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.write",
        "failed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          error,
          fields: {
            channel,
            uuid: characteristicUuid,
            byteLength,
            responseMode,
            disconnectedBeforeWrite,
            alreadyDisconnected:
              this.disconnected || this.peripheral.state !== "connected",
          },
        },
      );
      throw error;
    }
  }

  onDisconnect(listener: () => void): void {
    if (this.disconnected) {
      listener();
      return;
    }
    this.disconnectListeners.add(listener);
  }

  disconnect(): Promise<void> {
    if (this.closing) {
      return this.closing;
    }
    this.closing = this.close();
    return this.closing;
  }

  disconnectPeripheral(): Promise<void> {
    if (this.peripheral.state !== "connected") {
      return Promise.resolve();
    }
    return this.peripheral.disconnectAsync();
  }

  private async close(): Promise<void> {
    const startedAt = bluetoothDiagnosticNow();
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.disconnect",
      "started",
    );
    if (this.disconnected) {
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.disconnect",
        "completed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          fields: { alreadyDisconnected: true },
        },
      );
      return;
    }
    this.disconnected = true;
    this.peripheral.removeListener("disconnect", this.handleDisconnect);
    const subscriptions = [...this.notificationListeners.entries()];
    this.notificationListeners.clear();
    try {
      await Promise.all(
        subscriptions.map(async ([channel, onData]) => {
          const characteristic = this.getCharacteristic(channel);
          characteristic.removeListener("data", onData);
          if (this.passiveNotificationChannels.delete(channel)) {
            return;
          }
          try {
            await characteristic.unsubscribeAsync();
          } catch (error) {
            logBluetoothDiagnostic(
              this.diagnosticLogger,
              "transport.notification_teardown",
              "failed",
              { error, fields: { channel } },
            );
            // A disconnect may already have removed the remote subscription.
          }
        }),
      );
      if (this.peripheral.state === "connected") {
        await this.peripheral.disconnectAsync();
      }
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.disconnect",
        "completed",
        { durationMs: bluetoothDiagnosticNow() - startedAt },
      );
    } catch (error) {
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.disconnect",
        "failed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          error,
        },
      );
      throw error;
    }
  }

  private getCharacteristic(channel: BluetoothChannel): Characteristic {
    const characteristic = this.characteristics.get(channel);
    if (!characteristic) {
      throw new Error(`BLE ${channel} characteristic was not resolved`);
    }
    return characteristic;
  }

  private assertConnected(): void {
    if (this.disconnected || this.peripheral.state !== "connected") {
      throw new Error("BLE peripheral is disconnected");
    }
  }

  private readonly handleDisconnect = (reason: DisconnectReason): void => {
    if (this.disconnected) {
      return;
    }
    this.disconnected = true;
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.disconnect",
      "observed",
      {
        durationMs: bluetoothDiagnosticNow() - this.connectedAt,
        fields: {
          source: "peripheral_event",
          status: reason,
          ...(typeof reason === "number"
            ? {
                statusDescription: hciStatusMessage(reason).replace(
                  /[^A-Za-z0-9_.-]+/g,
                  "_",
                ),
              }
            : {}),
        },
      },
    );
    for (const [channel, onData] of this.notificationListeners) {
      this.getCharacteristic(channel).removeListener("data", onData);
    }
    this.notificationListeners.clear();
    this.passiveNotificationChannels.clear();
    for (const listener of this.disconnectListeners) {
      listener();
    }
    this.disconnectListeners.clear();
  };
}

class SharedNobleBluetoothLink {
  private readonly owners = new Set<symbol>();
  private readonly disconnectListeners = new Map<symbol, () => void>();
  private disconnectOperation?: Promise<void>;
  private disconnected = false;

  constructor(private readonly link: BluetoothLink) {
    link.onDisconnect(() => this.handleDisconnect());
  }

  acquire(): BluetoothLink {
    const owner = Symbol();
    this.owners.add(owner);
    return new NobleBluetoothLinkLease(this, owner);
  }

  getPairingFunction(): (() => Promise<void>) | undefined {
    const pair = this.link.pair;
    return pair ? () => pair.call(this.link) : undefined;
  }

  subscribe(
    channel: BluetoothChannel,
    listener: (data: Buffer) => void,
  ): Promise<void> {
    return this.link.subscribe(channel, listener);
  }

  write(channel: BluetoothChannel, data: Buffer): Promise<void> {
    return this.link.write(channel, data);
  }

  onDisconnect(owner: symbol, listener: () => void): void {
    if (!this.owners.has(owner) || this.disconnected) {
      listener();
      return;
    }
    this.disconnectListeners.set(owner, listener);
  }

  release(owner: symbol): Promise<void> {
    if (!this.owners.delete(owner)) {
      return this.disconnectOperation ?? Promise.resolve();
    }
    this.disconnectListeners.delete(owner);
    if (this.owners.size > 0) {
      return Promise.resolve();
    }
    this.disconnectOperation ??= this.link.disconnect();
    return this.disconnectOperation;
  }

  private handleDisconnect(): void {
    if (this.disconnected) {
      return;
    }
    this.disconnected = true;
    for (const listener of this.disconnectListeners.values()) {
      listener();
    }
    this.disconnectListeners.clear();
  }
}

class NobleBluetoothLinkLease implements BluetoothLink {
  readonly pair?: () => Promise<void>;
  private released = false;
  private disconnectOperation?: Promise<void>;

  constructor(
    private readonly sharedLink: SharedNobleBluetoothLink,
    private readonly owner: symbol,
  ) {
    const pair = sharedLink.getPairingFunction();
    if (pair) {
      this.pair = () => {
        this.assertActive();
        return pair();
      };
    }
  }

  subscribe(
    channel: BluetoothChannel,
    listener: (data: Buffer) => void,
  ): Promise<void> {
    this.assertActive();
    return this.sharedLink.subscribe(channel, listener);
  }

  write(channel: BluetoothChannel, data: Buffer): Promise<void> {
    this.assertActive();
    return this.sharedLink.write(channel, data);
  }

  onDisconnect(listener: () => void): void {
    this.sharedLink.onDisconnect(this.owner, listener);
  }

  disconnect(): Promise<void> {
    if (this.disconnectOperation) {
      return this.disconnectOperation;
    }
    this.released = true;
    this.disconnectOperation = this.sharedLink.release(this.owner);
    return this.disconnectOperation;
  }

  private assertActive(): void {
    if (this.released) {
      throw new Error("BLE peripheral is disconnected");
    }
  }
}

export class NobleBluetoothScanner implements NobleBluetoothScannerInterfaces {
  private readonly peripherals = new Map<string, Peripheral>();
  private readonly activeLinks = new Set<NobleBluetoothLink>();
  private readonly inFlightConnectionAttempts = new Map<
    Peripheral,
    Promise<BluetoothLink>
  >();
  private readonly sharedBluetoothLinks = new WeakMap<
    BluetoothLink,
    SharedNobleBluetoothLink
  >();
  private readonly inFlightPeripherals = new Set<Peripheral>();
  private readonly inFlightConnectOperations = new Map<
    Peripheral,
    Promise<void>
  >();
  private readonly inFlightDbusConnectCancellations = new WeakMap<
    Peripheral,
    NobleDbusConnectCancellation
  >();
  private readonly peripheralDisconnectOperations = new WeakMap<
    Peripheral,
    Promise<void>
  >();
  private scanning = false;
  private discoveryInFlight = false;
  private cancelDiscovery?: () => void;
  private closed = false;
  private nobleStopCalled = false;
  private scanStopOperation?: Promise<void>;
  private readonly closeCancellations = new Set<() => void>();
  private readonly closeController = new AbortController();

  /**
   * Creates a scanner using the selected Noble binding.
   *
   * @param noble Initialized Noble instance.
   * @param binding Binding used to access the local adapter.
   * @param timers Adapter-owned timer API.
   * @param diagnosticLogger Optional logger for sanitized BLE phase diagnostics.
   * @param bluezBusFactory Creates the bus used for BlueZ pairing.
   */
  constructor(
    private readonly noble: Noble,
    private readonly binding: NobleBinding,
    private readonly timers: BluetoothTimerApi,
    private readonly diagnosticLogger?: BluetoothDiagnosticLogger,
    private readonly bluezBusFactory: () => MessageBus = systemBus,
  ) {}

  /** Returns the Noble binding selected for this scanner. */
  getBinding(): NobleBinding {
    return this.binding;
  }

  async getBondingStatus(
    candidate: BluetoothCandidate,
    pair: boolean,
    allowLegacyStatus = false,
    allowTemporaryPairable = false,
  ): Promise<BluetoothBondingStatus> {
    const peripheral = this.peripherals.get(candidate.id);
    if (this.binding !== "dbus") {
      throw Object.assign(
        new Error("Persistent bonding needs the BlueZ D-Bus binding"),
        { code: "BONDING_UNAVAILABLE" },
      );
    }
    if (
      this.closed ||
      !peripheral ||
      !candidate.name ||
      candidate.name !== peripheral.advertisement?.localName ||
      (!hasService(peripheral, BLUETOOTH_SERVICE_UUID) &&
        !hasEaseeManufacturerId(peripheral)) ||
      !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(peripheral.address)
    ) {
      throw Object.assign(new Error("No verified charger advertisement"), {
        code: "BONDING_UNAVAILABLE",
      });
    }
    return inspectOrBondBluezCharger(
      peripheral.address,
      candidate.name,
      pair,
      this.timers,
      this.bluezBusFactory,
      this.closeController.signal,
      {
        adapterPath: this.bluezAdapterPath(),
        allowLegacyStatus,
        disconnectAfterPair: pair,
        allowTemporaryPairable,
      },
    );
  }

  /**
   * Prepare a persistent bond if there is sufficient evidence, otherwise
   * retain the ordinary GATT connection path without attempting pairing.
   */
  async prepareBonding(
    candidate: BluetoothCandidate,
    allowTemporaryPairable: boolean,
    hasRunningLocalGateway: () => Promise<boolean>,
  ): Promise<boolean> {
    let status: BluetoothBondingStatus;
    try {
      status = await this.getBondingStatus(candidate, false, true);
    } catch (error) {
      // A name alone is not sufficient proof to initiate OS-level pairing.
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "BONDING_UNAVAILABLE"
      ) {
        this.diagnosticLogger?.debug(
          "Persistent BlueZ bonding unavailable; retaining GATT connection path",
        );
        return false;
      }
      throw error;
    }
    if (status.paired || status.bonded) {
      return false;
    }
    // Never compete with a running local gateway for the Bluetooth controller.
    if (await hasRunningLocalGateway()) {
      throw Object.assign(
        new Error(
          "A local BLE gateway is running; stop it before direct BlueZ pairing",
        ),
        { code: "BONDING_BUSY" },
      );
    }
    const result = await this.getBondingStatus(
      candidate,
      true,
      true,
      allowTemporaryPairable,
    );
    if (!result.paired && !result.bonded) {
      throw new Error("BlueZ did not complete pairing");
    }
    return true;
  }

  private bluezAdapterPath(): string | undefined {
    const path = (this.noble as NobleWithDbusBindingsInternals)._bindings
      ?._adapterPath;
    return typeof path === "string" && /^\/org\/bluez\/hci\d+$/.test(path)
      ? path
      : undefined;
  }

  /** Returns Noble's current local adapter state without starting a scan. */
  getAdapterState(): BluetoothAdapterState {
    return this.noble.state;
  }

  /**
   * Subscribes to Noble adapter-state changes and returns a cleanup function.
   *
   * @param listener Receives each state reported by Noble.
   * @returns A function that removes the listener.
   */
  onAdapterStateChange(
    listener: (state: BluetoothAdapterState) => void,
  ): () => void {
    this.noble.on("stateChange", listener);
    return () => this.noble.removeListener("stateChange", listener);
  }

  async discover(
    serviceUuid: string = BLUETOOTH_SERVICE_UUID,
    timeoutMs: number,
    options?: BluetoothDiscoveryOptions,
  ): Promise<readonly BluetoothCandidate[]> {
    this.assertOpen();
    validateTimeoutMs(timeoutMs, "BLE discovery timeout");
    if (this.discoveryInFlight) {
      throw new Error("BLE discovery is already in progress");
    }

    this.discoveryInFlight = true;
    const discoveryStartedAt = bluetoothDiagnosticNow();
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.discovery",
      "started",
      { fields: { timeoutMs } },
    );
    const deadline = Date.now() + timeoutMs;
    let scanDelayTimer: ioBroker.Timeout | undefined;
    const discoveryCancellation = new AbortController();
    this.cancelDiscovery = () => {
      if (scanDelayTimer) {
        this.timers.clearTimeout(scanDelayTimer);
      }
      discoveryCancellation.abort();
    };
    let onDiscover: ((peripheral: Peripheral) => void) | undefined;
    let discoveredCount = 0;
    let discoveryResults: BluetoothCandidate[] = [];
    let discoverySucceeded = false;
    let discoveryFailureLogged = false;
    let discoveryCancelledByClose = false;
    try {
      const readinessStartedAt = bluetoothDiagnosticNow();
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.adapter_readiness",
        "started",
        { fields: { adapterState: this.noble.state } },
      );
      try {
        await waitForAdapterPoweredOn(
          this.noble,
          Math.max(0, deadline - Date.now()),
          discoveryCancellation.signal,
          this.timers,
        );
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.adapter_readiness",
          "completed",
          {
            durationMs: bluetoothDiagnosticNow() - readinessStartedAt,
            fields: { adapterState: this.noble.state },
          },
        );
      } catch (error) {
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.adapter_readiness",
          "failed",
          {
            durationMs: bluetoothDiagnosticNow() - readinessStartedAt,
            error,
            fields: { adapterState: this.noble.state },
          },
        );
        throw error;
      }
      this.peripherals.clear();
      const discovered = new Map<string, BluetoothCandidate>();
      // BlueZ's Noble binding emits cached devices before its scanStart event.
      // Explicit bonding must wait for new scan events after that refresh.
      let acceptingFreshAdvertisements = !options?.requireFreshAdvertisement;
      onDiscover = (peripheral: Peripheral): void => {
        if (!acceptingFreshAdvertisements) {
          return;
        }
        const advertisement = peripheral.advertisement;
        const serviceUuids = Array.isArray(advertisement?.serviceUuids)
          ? advertisement.serviceUuids
          : [];
        const name = advertisement?.localName;
        const connectable =
          this.binding === "dbus" ? undefined : peripheral.connectable;
        const matchesManufacturer = hasEaseeManufacturerId(peripheral);
        options?.onAdvertisement?.({
          ...(name ? { name } : {}),
          serviceUuids,
          ...(connectable === undefined ? {} : { connectable }),
          easeeManufacturerMatch: matchesManufacturer,
        });
        const matchesService = hasService(peripheral, serviceUuid);
        const matchesFallbackName =
          options?.fallbackLocalName !== undefined &&
          name === options.fallbackLocalName;
        const matchesManualSignature =
          options?.scanWithoutServiceFilter === true && matchesManufacturer;
        if (
          !matchesService &&
          !matchesFallbackName &&
          !matchesManualSignature
        ) {
          return;
        }
        const id = peripheral.id;
        if (!id) {
          return;
        }
        this.peripherals.set(id, peripheral);
        discovered.set(id, {
          id,
          ...(name ? { name } : {}),
          ...(connectable === undefined ? {} : { connectable }),
        });
      };

      this.scanning = true;
      this.noble.on("discover", onDiscover);
      const scanStartStartedAt = bluetoothDiagnosticNow();
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.scan_start",
        "started",
      );
      const startScanning = this.noble.startScanningAsync(
        options?.scanWithoutServiceFilter ||
          options?.fallbackLocalName !== undefined
          ? []
          : [normalizeUuid(serviceUuid)],
        options?.scanWithoutServiceFilter === true ||
          options?.requireFreshAdvertisement === true ||
          options?.fallbackLocalName !== undefined,
      );
      try {
        await withTimeout(
          startScanning,
          deadline - Date.now(),
          "Timed out starting BLE discovery",
          this.timers,
          discoveryCancellation.signal,
          "BLE discovery cancelled",
        );
        acceptingFreshAdvertisements = true;
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.scan_start",
          "completed",
          { durationMs: bluetoothDiagnosticNow() - scanStartStartedAt },
        );
      } catch (error) {
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.scan_start",
          "failed",
          {
            durationMs: bluetoothDiagnosticNow() - scanStartStartedAt,
            error,
          },
        );
        void startScanning.then(
          () => this.noble.stopScanningAsync().catch(() => undefined),
          () => undefined,
        );
        throw error;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) {
        await raceWithAbortSignal(
          new Promise<void>((resolve) => {
            scanDelayTimer = this.timers.setTimeout(resolve, remainingMs);
          }),
          discoveryCancellation.signal,
          () => new Error("BLE discovery cancelled"),
        );
      }
      discoveryResults = [...discovered.values()];
      discoveredCount = discoveryResults.length;
      discoverySucceeded = true;
    } catch (error) {
      discoveryFailureLogged = true;
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.discovery",
        "failed",
        {
          durationMs: bluetoothDiagnosticNow() - discoveryStartedAt,
          error,
        },
      );
      throw error;
    } finally {
      if (scanDelayTimer) {
        this.timers.clearTimeout(scanDelayTimer);
      }
      if (onDiscover) {
        this.noble.removeListener("discover", onDiscover);
      }
      let scanStopOperation = this.scanStopOperation;
      if (this.scanning) {
        this.scanning = false;
        scanStopOperation = this.stopScanningOnce();
      }
      if (scanStopOperation) {
        const scanStopStartedAt = bluetoothDiagnosticNow();
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.scan_stop",
          "started",
        );
        try {
          await raceWithAbortSignal(
            scanStopOperation,
            this.closeController.signal,
            () => new Error("BLE scanner is closed"),
          );
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.scan_stop",
            "completed",
            { durationMs: bluetoothDiagnosticNow() - scanStopStartedAt },
          );
        } catch (error) {
          if (this.closeController.signal.aborted) {
            discoveryCancelledByClose = true;
            discoverySucceeded = false;
          } else {
            logBluetoothDiagnostic(
              this.diagnosticLogger,
              "transport.scan_stop",
              "failed",
              {
                durationMs: bluetoothDiagnosticNow() - scanStopStartedAt,
                error,
              },
            );
          }
        }
      }
      if (discoveryCancelledByClose && !discoveryFailureLogged) {
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.discovery",
          "failed",
          {
            durationMs: bluetoothDiagnosticNow() - discoveryStartedAt,
            error: new Error("BLE discovery cancelled"),
          },
        );
      } else if (discoverySucceeded) {
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.discovery",
          "completed",
          {
            durationMs: bluetoothDiagnosticNow() - discoveryStartedAt,
            fields: { candidates: discoveredCount },
          },
        );
      }
      this.discoveryInFlight = false;
      this.cancelDiscovery = undefined;
    }
    if (discoveryCancelledByClose) {
      throw new Error("BLE discovery cancelled");
    }
    return discoveryResults;
  }

  connect(candidate: BluetoothCandidate): Promise<BluetoothLink> {
    const peripheral = this.peripherals.get(candidate.id);
    if (
      !this.closed &&
      peripheral &&
      (!candidate.name || candidate.name === peripheral.advertisement.localName)
    ) {
      const existingAttempt = this.inFlightConnectionAttempts.get(peripheral);
      if (existingAttempt) {
        return existingAttempt.then((link) => this.createLinkLease(link));
      }
      const attempt = this.connectCandidate(candidate);
      this.inFlightConnectionAttempts.set(peripheral, attempt);
      const clearAttempt = (): void => {
        if (this.inFlightConnectionAttempts.get(peripheral) === attempt) {
          this.inFlightConnectionAttempts.delete(peripheral);
        }
      };
      void attempt.then(clearAttempt, clearAttempt);
      return attempt.then((link) => this.createLinkLease(link));
    }
    return this.connectCandidate(candidate).then((link) =>
      this.createLinkLease(link),
    );
  }

  private createLinkLease(link: BluetoothLink): BluetoothLink {
    let sharedLink = this.sharedBluetoothLinks.get(link);
    if (!sharedLink) {
      sharedLink = new SharedNobleBluetoothLink(link);
      this.sharedBluetoothLinks.set(link, sharedLink);
    }
    return sharedLink.acquire();
  }

  private async connectCandidate(
    candidate: BluetoothCandidate,
  ): Promise<BluetoothLink> {
    const connectStartedAt = bluetoothDiagnosticNow();
    let inFlightPeripheral: Peripheral | undefined;
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.connect",
      "started",
    );
    try {
      this.assertOpen();
      const peripheral = this.peripherals.get(candidate.id);
      if (!peripheral) {
        throw new Error("BLE candidate is not from this scanner's discovery");
      }
      if (
        candidate.name &&
        candidate.name !== peripheral.advertisement.localName
      ) {
        throw new Error(
          "BLE candidate name no longer matches the discovered peripheral",
        );
      }
      if (this.binding !== "dbus" && !peripheral.connectable) {
        throw new Error("BLE peripheral is not currently connectable");
      }
      this.inFlightPeripherals.add(peripheral);
      inFlightPeripheral = peripheral;
      if (peripheral.state !== "connected") {
        const linkConnectStartedAt = bluetoothDiagnosticNow();
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.link_connect",
          "started",
        );
        try {
          const { connecting, backendConnecting } =
            this.connectPeripheralAndCaptureBackend(peripheral);
          const connectOperation = backendConnecting
            ? Promise.allSettled([connecting, backendConnecting]).then(
                () => undefined,
              )
            : connecting.then(
                () => undefined,
                () => undefined,
              );
          this.inFlightConnectOperations.set(peripheral, connectOperation);
          const removeConnectOperation = (): void => {
            if (
              this.inFlightConnectOperations.get(peripheral) ===
              connectOperation
            ) {
              this.inFlightConnectOperations.delete(peripheral);
              this.inFlightDbusConnectCancellations
                .get(peripheral)
                ?.restoreConnectGuard?.();
              this.inFlightDbusConnectCancellations.delete(peripheral);
            }
          };
          void connectOperation.then(() => {
            removeConnectOperation();
            if (this.closed && isPeripheralConnected(peripheral)) {
              void this.disconnectPeripheralOnce(peripheral).catch(
                () => undefined,
              );
            }
          }, removeConnectOperation);
          await withScannerClose(connecting, this.closeController.signal);
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.link_connect",
            "completed",
            {
              durationMs: bluetoothDiagnosticNow() - linkConnectStartedAt,
            },
          );
        } catch (error) {
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.link_connect",
            "failed",
            {
              durationMs: bluetoothDiagnosticNow() - linkConnectStartedAt,
              error,
            },
          );
          throw error;
        }
      } else {
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.link_connect",
          "reused",
        );
      }

      const gattDiscoveryStartedAt = bluetoothDiagnosticNow();
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "gatt.discovery",
        "started",
      );
      let characteristics: ReadonlyMap<BluetoothChannel, Characteristic>;
      try {
        characteristics = await resolveCharacteristics(
          peripheral,
          this.timers,
          this.diagnosticLogger,
          this.binding === "hci",
          this.closeController.signal,
          (cancel) => this.registerCloseCancellation(cancel),
        );
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "gatt.discovery",
          "completed",
          {
            durationMs: bluetoothDiagnosticNow() - gattDiscoveryStartedAt,
            fields: { characteristics: characteristics.size },
          },
        );
      } catch (error) {
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "gatt.discovery",
          "failed",
          {
            durationMs: bluetoothDiagnosticNow() - gattDiscoveryStartedAt,
            error,
          },
        );
        if (!this.closed && peripheral.state === "connected") {
          const cleanupStartedAt = bluetoothDiagnosticNow();
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.disconnect",
            "cleanup_started",
          );
          const disconnecting = this.disconnectPeripheralOnce(peripheral);
          try {
            await withScannerClose(disconnecting, this.closeController.signal);
            logBluetoothDiagnostic(
              this.diagnosticLogger,
              "transport.disconnect",
              "cleanup_completed",
              {
                durationMs: bluetoothDiagnosticNow() - cleanupStartedAt,
              },
            );
          } catch (disconnectError) {
            if (this.closed) {
              void disconnecting.catch(() => undefined);
            } else {
              logBluetoothDiagnostic(
                this.diagnosticLogger,
                "transport.disconnect",
                "cleanup_failed",
                {
                  durationMs: bluetoothDiagnosticNow() - cleanupStartedAt,
                  error: disconnectError,
                },
              );
            }
          }
        }
        throw error;
      }
      const pairDevice =
        this.binding === "dbus"
          ? async () => {
              const pairingStartedAt = bluetoothDiagnosticNow();
              logBluetoothDiagnostic(
                this.diagnosticLogger,
                "transport.pairing",
                "started",
              );
              try {
                // This link has resolved the required Easee GATT service and
                // the client permits pairing only for the unique saved serial.
                if (
                  !candidate.name ||
                  candidate.name !== peripheral.advertisement?.localName ||
                  !isPeripheralConnected(peripheral)
                ) {
                  throw new Error(
                    "No verified connected charger for automatic pairing",
                  );
                }
                const status = await inspectOrBondBluezCharger(
                  peripheral.address,
                  candidate.name,
                  true,
                  this.timers,
                  this.bluezBusFactory,
                  this.closeController.signal,
                  { connectedLink: true, adapterPath: this.bluezAdapterPath() },
                );
                if (!status.paired && !status.bonded) {
                  throw new Error("BlueZ did not complete pairing");
                }
                logBluetoothDiagnostic(
                  this.diagnosticLogger,
                  "transport.pairing",
                  "completed",
                  {
                    durationMs: bluetoothDiagnosticNow() - pairingStartedAt,
                  },
                );
              } catch (error) {
                logBluetoothDiagnostic(
                  this.diagnosticLogger,
                  "transport.pairing",
                  "failed",
                  {
                    durationMs: bluetoothDiagnosticNow() - pairingStartedAt,
                    error,
                  },
                );
                throw error;
              }
            }
          : undefined;
      const allowCoreBluetoothCccdFallback = this.binding === "mac";
      const link = new NobleBluetoothLink(
        peripheral,
        characteristics,
        pairDevice,
        allowCoreBluetoothCccdFallback,
        this.binding === "hci",
        this.diagnosticLogger,
      );
      this.activeLinks.add(link);
      link.onDisconnect(() => this.activeLinks.delete(link));
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.connect",
        "completed",
        { durationMs: bluetoothDiagnosticNow() - connectStartedAt },
      );
      return link;
    } catch (error) {
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.connect",
        "failed",
        {
          durationMs: bluetoothDiagnosticNow() - connectStartedAt,
          error,
        },
      );
      throw error;
    } finally {
      if (inFlightPeripheral) {
        this.inFlightPeripherals.delete(inFlightPeripheral);
      }
    }
  }

  async close(): Promise<void> {
    const startedAt = bluetoothDiagnosticNow();
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.scanner_close",
      "started",
    );
    if (this.closed) {
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.scanner_close",
        "completed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          fields: { alreadyClosed: true },
        },
      );
      return;
    }
    this.closed = true;
    for (const cancel of [...this.closeCancellations]) {
      cancel();
    }
    this.closeController.abort();
    const inFlightDisconnects = this.disconnectInFlightPeripherals();
    const closeOperation = (async (): Promise<void> => {
      this.cancelDiscovery?.();
      const shouldStopScanning =
        this.scanning || this.scanStopOperation !== undefined;
      this.scanning = false;
      const activeLinkDisconnects = [...this.activeLinks].map((link) =>
        link.disconnect().catch(() => undefined),
      );
      const scanStopOperation = (async (): Promise<void> => {
        if (!shouldStopScanning) {
          return;
        }
        const scanStopStartedAt = bluetoothDiagnosticNow();
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.scan_stop",
          "started",
        );
        try {
          await this.stopScanningOnce();
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.scan_stop",
            "completed",
            { durationMs: bluetoothDiagnosticNow() - scanStopStartedAt },
          );
        } catch (error) {
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.scan_stop",
            "failed",
            {
              durationMs: bluetoothDiagnosticNow() - scanStopStartedAt,
              error,
            },
          );
        }
      })();
      await Promise.all([
        scanStopOperation,
        ...inFlightDisconnects,
        ...activeLinkDisconnects,
      ]);
      this.completeCloseOnce();
    })();
    try {
      await withBluetoothTeardownTimeout(
        closeOperation,
        "Noble Bluetooth scanner close",
      );
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.scanner_close",
        "completed",
        { durationMs: bluetoothDiagnosticNow() - startedAt },
      );
    } catch (error) {
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.scanner_close",
        "failed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          error,
        },
      );
      for (const link of [...this.activeLinks]) {
        try {
          void link
            .disconnectPeripheral()
            .catch((disconnectError: unknown) =>
              logBluetoothDiagnostic(
                this.diagnosticLogger,
                "transport.disconnect",
                "failed",
                { error: disconnectError },
              ),
            );
        } catch (disconnectError) {
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.disconnect",
            "failed",
            { error: disconnectError },
          );
        }
      }
      try {
        this.completeCloseOnce();
      } catch (stopError) {
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.scanner_stop",
          "failed",
          { error: stopError },
        );
      }
      throw error instanceof Error
        ? error
        : new Error("Noble Bluetooth scanner close failed");
    }
  }

  private disconnectInFlightPeripherals(): Promise<void>[] {
    const cleanupOperations: Promise<void>[] = [];
    for (const peripheral of this.inFlightPeripherals) {
      if (peripheral.state === "connecting") {
        const connecting = this.inFlightConnectOperations.get(peripheral);
        const connectionSettled = connecting
          ?.then(
            () => undefined,
            () => undefined,
          )
          .then(async () => {
            if (
              isPeripheralConnected(peripheral) ||
              this.peripheralDisconnectOperations.has(peripheral)
            ) {
              await this.disconnectPeripheralDuringClose(peripheral);
            }
          });
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.link_connect",
          "cancel_started",
        );
        let backendDisconnect: Promise<void> | undefined;
        try {
          backendDisconnect =
            this.cancelConnectAndWaitForBackendDisconnect(peripheral);
        } catch (error) {
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.link_connect",
            "cancel_failed",
            { error },
          );
        }
        if (backendDisconnect) {
          cleanupOperations.push(
            this.trackDisconnectDuringClose(
              backendDisconnect,
              "cleanup_finished",
            ),
          );
        }
        if (connectionSettled) {
          cleanupOperations.push(connectionSettled);
        }
        continue;
      }
      if (!isPeripheralConnected(peripheral)) {
        continue;
      }

      cleanupOperations.push(this.disconnectPeripheralDuringClose(peripheral));
    }
    return cleanupOperations;
  }

  // Noble drops the D-Bus `_connect()` promise, which can outlive cancellation.
  private connectPeripheralAndCaptureBackend(peripheral: Peripheral): {
    connecting: Promise<void>;
    backendConnecting?: Promise<void>;
  } {
    if (this.binding !== "dbus") {
      return { connecting: peripheral.connectAsync() };
    }

    const bindings = (this.noble as NobleWithDbusBindingsInternals)._bindings;
    if (!bindings) {
      return { connecting: peripheral.connectAsync() };
    }

    const originalConnect = bindings._connect;
    const originalEnsureDeviceProxy = bindings._ensureDeviceProxy;
    const originalDisconnect = bindings._disconnect;
    let backendConnecting: Promise<void> | undefined;
    const connectDescriptor = Object.getOwnPropertyDescriptor(
      bindings,
      "_connect",
    );
    const ensureProxyDescriptor = Object.getOwnPropertyDescriptor(
      bindings,
      "_ensureDeviceProxy",
    );
    if (typeof originalConnect === "function") {
      bindings._connect = (id) => {
        const operation = originalConnect.call(bindings, id);
        if (id === peripheral.id) {
          backendConnecting = operation;
        }
        return operation;
      };
    }
    if (
      typeof originalEnsureDeviceProxy === "function" &&
      typeof originalDisconnect === "function"
    ) {
      const connectCancellation: NobleDbusConnectCancellation = {
        requested: false,
        connectDispatched: false,
        disconnectRequested: false,
      };
      this.inFlightDbusConnectCancellations.set(
        peripheral,
        connectCancellation,
      );
      bindings._ensureDeviceProxy = (id) => {
        const operation = originalEnsureDeviceProxy.call(bindings, id);
        if (id !== peripheral.id) {
          return operation;
        }
        return operation.then(async (device) => {
          const deviceInterface = (
            device as NobleDbusDeviceInternals | undefined
          )?.proxy?.getInterface?.(BLUEZ_DEVICE_INTERFACE);
          const originalDeviceConnect = deviceInterface?.Connect;
          if (deviceInterface && typeof originalDeviceConnect === "function") {
            const guardedConnect = (...args: unknown[]): Promise<unknown> => {
              if (connectCancellation.requested) {
                return Promise.reject(
                  new Error("BLE connection cancelled during shutdown"),
                );
              }
              connectCancellation.connectDispatched = true;
              return originalDeviceConnect.apply(deviceInterface, args);
            };
            deviceInterface.Connect = guardedConnect;
            connectCancellation.restoreConnectGuard = () => {
              if (deviceInterface.Connect === guardedConnect) {
                deviceInterface.Connect = originalDeviceConnect;
              }
            };
          }
          if (!connectCancellation.requested) {
            return device;
          }
          if (
            (connectCancellation.connectDispatched ||
              isPeripheralConnected(peripheral)) &&
            !connectCancellation.disconnectRequested
          ) {
            connectCancellation.disconnectRequested = true;
            await originalDisconnect.call(bindings, id);
          }
          throw new Error("BLE connection cancelled during shutdown");
        });
      };
    }
    try {
      const connecting = peripheral.connectAsync();
      return backendConnecting
        ? { connecting, backendConnecting }
        : { connecting };
    } finally {
      if (connectDescriptor) {
        Object.defineProperty(bindings, "_connect", connectDescriptor);
      } else if (typeof originalConnect === "function") {
        delete bindings._connect;
      }
      if (ensureProxyDescriptor) {
        Object.defineProperty(
          bindings,
          "_ensureDeviceProxy",
          ensureProxyDescriptor,
        );
      } else if (typeof originalEnsureDeviceProxy === "function") {
        delete bindings._ensureDeviceProxy;
      }
    }
  }

  private cancelConnectAndWaitForBackendDisconnect(
    peripheral: Peripheral,
  ): Promise<void> | undefined {
    if (this.binding !== "dbus") {
      peripheral.cancelConnect();
      return undefined;
    }

    // Noble's D-Bus cancelConnect drops the Promise returned by _disconnect.
    const bindings = (this.noble as NobleWithDbusBindingsInternals)._bindings;
    const originalDisconnect = bindings?._disconnect;
    if (!bindings || typeof originalDisconnect !== "function") {
      peripheral.cancelConnect();
      return undefined;
    }

    const cancellation = this.inFlightDbusConnectCancellations.get(peripheral);
    if (cancellation) {
      cancellation.requested = true;
    }
    let backendDisconnect: Promise<void> | undefined;
    const disconnectDescriptor = Object.getOwnPropertyDescriptor(
      bindings,
      "_disconnect",
    );
    bindings._disconnect = (id) => {
      if (
        id === peripheral.id &&
        cancellation &&
        !cancellation.connectDispatched &&
        !isPeripheralConnected(peripheral)
      ) {
        return Promise.resolve();
      }
      const operation = originalDisconnect.call(bindings, id);
      if (id === peripheral.id) {
        backendDisconnect = operation;
        if (bindings._devices?.get(id)?.proxy && cancellation) {
          cancellation.disconnectRequested = true;
        }
      }
      return operation;
    };
    try {
      peripheral.cancelConnect();
    } finally {
      if (disconnectDescriptor) {
        Object.defineProperty(bindings, "_disconnect", disconnectDescriptor);
      } else {
        delete bindings._disconnect;
      }
    }
    return backendDisconnect;
  }

  private disconnectPeripheralDuringClose(
    peripheral: Peripheral,
  ): Promise<void> {
    return this.trackDisconnectDuringClose(
      this.disconnectPeripheralOnce(peripheral),
      "cleanup_completed",
    );
  }

  private trackDisconnectDuringClose(
    disconnecting: Promise<void>,
    completionState: "cleanup_completed" | "cleanup_finished",
  ): Promise<void> {
    const cleanupStartedAt = bluetoothDiagnosticNow();
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.disconnect",
      "cleanup_started",
    );
    return disconnecting.then(
      () => {
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.disconnect",
          completionState,
          {
            durationMs: bluetoothDiagnosticNow() - cleanupStartedAt,
          },
        );
      },
      (error: unknown) => {
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.disconnect",
          "cleanup_failed",
          {
            durationMs: bluetoothDiagnosticNow() - cleanupStartedAt,
            error,
          },
        );
      },
    );
  }

  private disconnectPeripheralOnce(peripheral: Peripheral): Promise<void> {
    const existing = this.peripheralDisconnectOperations.get(peripheral);
    if (existing) {
      return existing;
    }

    let disconnecting: Promise<void>;
    try {
      disconnecting = Promise.resolve(peripheral.disconnectAsync());
    } catch (error) {
      disconnecting = Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    this.peripheralDisconnectOperations.set(peripheral, disconnecting);
    const removeOperation = (): void => {
      if (
        this.peripheralDisconnectOperations.get(peripheral) === disconnecting
      ) {
        this.peripheralDisconnectOperations.delete(peripheral);
      }
    };
    void disconnecting.then(removeOperation, removeOperation);
    return disconnecting;
  }

  private stopScanningOnce(): Promise<void> {
    if (this.scanStopOperation) {
      return this.scanStopOperation;
    }

    let resolveStop!: () => void;
    let rejectStop!: (reason?: unknown) => void;
    const operation = new Promise<void>((resolve, reject) => {
      resolveStop = resolve;
      rejectStop = reject;
    });
    const trackedOperation = operation.finally(() => {
      if (this.scanStopOperation === trackedOperation) {
        this.scanStopOperation = undefined;
      }
    });
    this.scanStopOperation = trackedOperation;

    try {
      this.noble.stopScanningAsync().then(resolveStop, rejectStop);
    } catch (error) {
      rejectStop(error);
    }
    return trackedOperation;
  }

  private completeCloseOnce(): void {
    this.activeLinks.clear();
    this.peripherals.clear();
    if (this.nobleStopCalled) {
      return;
    }
    this.nobleStopCalled = true;
    this.noble.stop();
  }

  private registerCloseCancellation(cancel: () => void): () => void {
    if (this.closed) {
      cancel();
      return () => undefined;
    }
    this.closeCancellations.add(cancel);
    return () => this.closeCancellations.delete(cancel);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("BLE scanner is closed");
    }
  }
}

/**
 * Creates a Noble scanner and binds optional phase diagnostics to the adapter logger.
 *
 * @param factory Lazy Noble factory.
 * @param configuredBinding Optional adapter-selected binding.
 * @param diagnosticLogger Optional logger for sanitized BLE phase diagnostics.
 * @param timers Adapter-owned timer API.
 */
export async function createNobleBluetoothScanner(
  factory: NobleFactory | undefined,
  configuredBinding: string | undefined,
  diagnosticLogger: BluetoothDiagnosticLogger | undefined,
  timers: BluetoothTimerApi,
): Promise<NobleBluetoothScanner> {
  const selectedFactory = factory ?? loadDefaultNoble;
  const selectedBinding = resolveNobleBinding(
    process.platform,
    configuredBinding,
  );
  const automaticHciFallback =
    selectedFactory === loadDefaultNoble &&
    selectedBinding === "dbus" &&
    !canNobleResolveDbusDependency() &&
    canNobleResolveHciDependency();
  const binding = resolveNobleBinding(
    process.platform,
    configuredBinding,
    automaticHciFallback,
  );
  if (automaticHciFallback && binding === "hci") {
    diagnosticLogger?.debug(
      'Noble D-Bus binding cannot resolve "dbus-next"; Automatic is falling back to Raw HCI.',
    );
  }
  return new NobleBluetoothScanner(
    await selectedFactory(binding),
    binding,
    timers,
    diagnosticLogger,
  );
}
