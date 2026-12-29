// Local Bluetooth transport through the ioBroker.ble-gateway adapter.
//
// ble-gateway owns the host's Bluetooth controller and shares it with other
// adapters over the ioBroker message bus: advertisement subscriptions for
// discovery and a GATT proxy (gattConnect / gattSubscribe / gattWrite /
// gattDisconnect, pushed gattNotify / gattDisconnected) for the link. With this
// transport the easee adapter opens no controller of its own, so it no longer
// collides with other BLE adapters on the same host. Nothing here loads Noble,
// dbus-next or the HCI socket.
//
// What the gateway path can and cannot do (verified against the gateway and
// @stoprocent/noble 2.8 sources, not on a charger):
//
// - Pairing. Easee chargers refuse writes to the vendor characteristics on an
//   unencrypted link (ATT error 0x05). The EC-JPAKE handshake with the PIN does
//   not need an operating-system bond, but it needs an encrypted link. The
//   raw HCI link has no `pair()`. Compatible gateways prepare a persistent
//   system bond separately, before the GATT connection. Otherwise Noble drives the
//   controller with Noble's Raw HCI stack, which reacts to ATT 0x05/0x08/0x0F by
//   running LE legacy "Just Works" pairing itself and repeating the request;
//   the key is not stored, so every connection pairs again. That is the same
//   mechanism the adapter's own Raw HCI binding relies on (it has no pairing
//   function either). A charger that only accepts LE Secure Connections or
//   MITM pairing, or that refuses to re-pair a device it has bonded before,
//   cannot be used this way: Noble ignores the failed pairing and the gateway
//   may answer notification setup or writes with a timeout on older versions;
//   newer gateways propagate an explicit ATT failure where available. Noble also
//   ignores an SMP Security Request from the charger. The protocol itself needs
//   no stored bond; a gateway advertising gattBonding can prepare a persistent
//   system bond before opening the raw-HCI GATT link.
// - MTU. The first HELLO write is 330 bytes, so it fits one ATT write only with
//   an ATT MTU of at least 333. The adapter's own Raw HCI binding requests 333
//   (noble-hci-mtu-workaround.ts), and so does this transport
//   (`gattConnect { mtu: 333 }`). ble-gateway 0.2.0 and newer uses the smaller
//   of 333 and the charger's MTU and reports it. If the reported MTU is too
//   small, reconnect once before attempting HELLO; reject a second insufficient
//   MTU rather than initiating a prepared write. Older gateways ignore the
//   request: they connect with Noble's default of 256 and take the charger's MTU
//   even when it is larger, so the HELLO may go out as one PDU larger than the
//   link allows, and a rejected long write only times out.
// - CCCD. A subscription writes the CCCD descriptor. If a charger firmware
//   exposes none, ble-gateway 0.2.0 and newer rejects that with "attribute not
//   found", and the link then listens without one (`passive`), as the adapter's
//   Raw HCI binding does. Older gateways only time out there, and the connect
//   attempt fails with that error.

import type {
  BleGatewayClient,
  BleGatewayFilter,
  BleGatewayPacket,
  BleGattCharacteristic,
  BleGattConnection,
} from "./ble-gateway-client.ts";
import {
  BLUETOOTH_CHARACTERISTICS,
  BLUETOOTH_MANUFACTURER_ID,
  BLUETOOTH_SERVICE_UUID,
} from "./bluetooth-protocol.ts";
import type { BluetoothChannel } from "./bluetooth-protocol.ts";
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

/** Value of the `bluetoothBinding` setting that selects this transport. */
export const BLE_GATEWAY_BINDING = "gateway";
export const DEFAULT_BLE_GATEWAY_INSTANCE = "ble-gateway.0";

/** How long the gateway may take to find the charger again before connecting. */
export const BLE_GATEWAY_DISCOVER_TIMEOUT_MS = 15_000;
/** How long the gateway may take to bring the link up. */
export const BLE_GATEWAY_CONNECT_TIMEOUT_MS = 15_000;
/**
 * Setup timeout for the Bluetooth client in gateway mode. The gateway runs the
 * connects of all its client adapters one after the other, and the client
 * helper allows discovery + link + service discovery and queue margin (up to 75 s) per
 * gattConnect; one quick retry may follow.
 */
export const BLE_GATEWAY_SETUP_TIMEOUT_MS = 100_000;

// Connect errors where the controller lost the link while setting it up
// (HCI 0x02 "Unknown Connection Identifier", 0x3E "Connection Failed to be
// Established"). Common with cheap USB dongles and devices at the edge of the
// range; a second attempt usually succeeds.
const RETRYABLE_CONNECT_ERROR =
  /Unknown Connection Identifier|Disconnected \d+|Connection Failed to be Established/i;
const CONNECT_RETRY_DELAY_MS = 500;
// Retry only if the first attempt failed this fast, so both attempts fit into
// BLE_GATEWAY_SETUP_TIMEOUT_MS.
const CONNECT_RETRY_WITHIN_MS = 20_000;
// The gateway forwards every advertisement; one per device and second is plenty.
const DISCOVERY_PACKET_INTERVAL_MS = 1000;
// ATT MTU for the 330-byte HELLO in one write (3 bytes ATT header), as the
// Raw HCI binding requests it.
const REQUESTED_ATT_MTU = 333;
// What ble-gateway (0.2.0+) answers when a characteristic has no CCCD.
const ATTRIBUTE_NOT_FOUND_ERROR = /attribute (?:could not be found|not found)/i;

const SERVICE_UUID = normalizeUuid(BLUETOOTH_SERVICE_UUID);
const CHANNELS = Object.keys(BLUETOOTH_CHARACTERISTICS) as BluetoothChannel[];

type BleGatewayScannerInterfaces = BluetoothScanner &
  BluetoothAdapterStatusProvider;

export interface BleGatewayScannerOptions {
  readonly discoverTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly connectRetryDelayMs?: number;
}

interface DiscoveredDevice {
  readonly address: string;
  readonly name?: string;
  readonly connectable?: boolean;
  readonly pairingName?: string;
  readonly pairingSeenAt?: number;
}

/**
 * Whether the `bluetoothBinding` setting explicitly selects ble-gateway.
 * Automatic resolution is performed by the adapter using the local host.
 *
 * @param configuredBinding The adapter's `bluetoothBinding` setting.
 */
export function isBleGatewayBinding(configuredBinding: unknown): boolean {
  return (
    typeof configuredBinding === "string" &&
    configuredBinding.trim().toLowerCase() === BLE_GATEWAY_BINDING
  );
}

/**
 * Returns the configured ble-gateway instance id ("ble-gateway.0" when empty).
 *
 * @param configuredInstance The adapter's `gatewayInstance` setting.
 */
export function resolveBleGatewayInstance(configuredInstance: unknown): string {
  const value =
    typeof configuredInstance === "string" ? configuredInstance.trim() : "";
  if (!value) {
    return DEFAULT_BLE_GATEWAY_INSTANCE;
  }
  const match = /^(?:system\.adapter\.)?(ble-gateway\.\d+)$/.exec(value);
  if (!match) {
    throw new Error(
      `Invalid ble-gateway instance "${value}"; expected an instance such as ${DEFAULT_BLE_GATEWAY_INSTANCE}`,
    );
  }
  return match[1];
}

// Same canonical form as the gateway: lowercase hex, base UUIDs as short form.
function normalizeUuid(uuid: string): string {
  const hex = (uuid || "").toLowerCase().replace(/[^0-9a-f]/g, "");
  if (
    hex.length === 32 &&
    hex.startsWith("0000") &&
    hex.endsWith("00001000800000805f9b34fb")
  ) {
    return hex.slice(4, 8);
  }
  return hex;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : "") || String(error);
}

function hasService(packet: BleGatewayPacket, serviceUuid: string): boolean {
  const wanted = normalizeUuid(serviceUuid);
  return (packet.serviceUuids ?? []).some(
    (uuid) => normalizeUuid(uuid) === wanted,
  );
}

function hasEaseeManufacturerId(packet: BleGatewayPacket): boolean {
  const data = packet.manufacturerData;
  return (
    Buffer.isBuffer(data) &&
    data.length >= 2 &&
    data.readUInt16LE(0) === BLUETOOTH_MANUFACTURER_ID
  );
}

/** Log only UUIDs and standard characteristic capabilities, not addresses or payloads. */
function logGattInventory(
  logger: BluetoothDiagnosticLogger | undefined,
  characteristics: readonly BleGattCharacteristic[],
): void {
  if (!logger) {
    return;
  }
  const uuidField = (uuid: string): string => {
    const hex = uuid.toLowerCase().replace(/-/g, "");
    return /^(?:[0-9a-f]{4}|[0-9a-f]{8}|[0-9a-f]{32})$/.test(hex)
      ? `u-${hex}`
      : "invalid";
  };
  logBluetoothDiagnostic(logger, "gatt.inventory", "observed", {
    fields: { count: characteristics.length },
  });
  for (const [index, characteristic] of characteristics
    .slice(0, 100)
    .entries()) {
    logBluetoothDiagnostic(
      logger,
      "gatt.characteristic_inventory",
      "observed",
      {
        fields: {
          index,
          service: uuidField(characteristic.serviceUuid),
          characteristic: uuidField(characteristic.uuid),
          expectedService:
            normalizeUuid(characteristic.serviceUuid) === SERVICE_UUID,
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
}

/**
 * Picks the four Easee characteristics out of the gateway's service discovery.
 *
 * @param characteristics All characteristics the gateway discovered.
 */
export function resolveBleGatewayCharacteristics(
  characteristics: readonly BleGattCharacteristic[],
): ReadonlyMap<BluetoothChannel, BleGattCharacteristic> {
  const inService = characteristics.filter(
    (characteristic) =>
      normalizeUuid(characteristic.serviceUuid) === SERVICE_UUID,
  );
  if (inService.length === 0) {
    throw new Error(
      `Expected exactly one BLE service ${BLUETOOTH_SERVICE_UUID}; found 0`,
    );
  }
  const resolved = new Map<BluetoothChannel, BleGattCharacteristic>();
  for (const channel of CHANNELS) {
    const uuid = BLUETOOTH_CHARACTERISTICS[channel];
    const matches = inService.filter(
      (characteristic) =>
        normalizeUuid(characteristic.uuid) === normalizeUuid(uuid),
    );
    if (matches.length !== 1) {
      throw new Error(
        `Expected exactly one BLE characteristic ${uuid}; found ${matches.length}`,
      );
    }
    resolved.set(channel, matches[0]);
  }
  return resolved;
}

class BleGatewayBluetoothLink implements BluetoothLink {
  // No `pair()` on an active link: compatible gateways pair before connecting.
  private readonly listeners = new Map<
    BluetoothChannel,
    (data: Buffer) => void
  >();
  private readonly disconnectListeners = new Set<() => void>();
  private disconnected = false;
  private closing?: Promise<void>;
  private readonly connectedAt = bluetoothDiagnosticNow();

  constructor(
    private readonly connection: BleGattConnection,
    private readonly characteristics: ReadonlyMap<
      BluetoothChannel,
      BleGattCharacteristic
    >,
    private readonly onClosed: () => void,
    private readonly diagnosticLogger?: BluetoothDiagnosticLogger,
  ) {
    connection.onDisconnect((reason) => this.handleDisconnect(reason));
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
      if (this.listeners.has(channel)) {
        throw new Error(`BLE ${channel} characteristic is already subscribed`);
      }

      const deliver = (data: Buffer): void => {
        const accepted =
          !this.disconnected && this.listeners.get(channel) === deliver;
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.characteristic_data",
          accepted ? "accepted" : "ignored",
          {
            fields: {
              channel,
              byteLength: Buffer.isBuffer(data) ? data.length : 0,
              accepted,
            },
          },
        );
        if (accepted) {
          listener(Buffer.from(data));
        }
      };
      this.listeners.set(channel, deliver);
      let mode = "subscribed";
      try {
        try {
          await this.connection.subscribe(
            characteristic.uuid,
            deliver,
            characteristic.serviceUuid,
          );
        } catch (error) {
          if (!ATTRIBUTE_NOT_FOUND_ERROR.test(errorText(error))) {
            throw error;
          }
          // No CCCD: listen without one, as the Raw HCI binding does.
          logBluetoothDiagnostic(
            this.diagnosticLogger,
            "transport.cccd_discovery",
            "completed",
            {
              durationMs: bluetoothDiagnosticNow() - startedAt,
              fields: { channel, cccdPresent: false },
            },
          );
          await this.connection.subscribe(characteristic.uuid, deliver, {
            service: characteristic.serviceUuid,
            passive: true,
          });
          mode = "passive";
        }
      } catch (error) {
        if (this.listeners.get(channel) === deliver) {
          this.listeners.delete(channel);
        }
        // Do not pretend notifications work when the gateway could not
        // enable them.
        throw new Error(
          `BLE ${channel} notification subscription through ble-gateway failed: ${errorText(error)}. ble-gateway enables notifications through the CCCD descriptor; for a charger firmware without one it needs version 0.2.0 or newer.`,
          { cause: error },
        );
      }
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.notification_setup",
        "completed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          fields: { channel, mode },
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
          fields: { channel },
        },
      );
      throw error;
    }
  }

  async write(channel: BluetoothChannel, data: Buffer): Promise<void> {
    const startedAt = bluetoothDiagnosticNow();
    const byteLength = Buffer.isBuffer(data) ? data.length : 0;
    let responseMode = "unknown";
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.write",
      "started",
      {
        fields: { channel, byteLength },
      },
    );
    try {
      this.assertConnected();
      const characteristic = this.getCharacteristic(channel);
      const properties = characteristic.properties;
      if (
        !properties.includes("write") &&
        !properties.includes("writeWithoutResponse")
      ) {
        throw new Error(
          `BLE ${channel} characteristic does not support writes`,
        );
      }
      // Same choice as the Noble transport: a write request whenever the
      // characteristic allows it, so the charger acknowledges every frame.
      const withoutResponse =
        properties.includes("writeWithoutResponse") &&
        !properties.includes("write");
      responseMode = withoutResponse ? "without_response" : "with_response";
      await this.connection.write(
        characteristic.uuid,
        Buffer.from(data),
        withoutResponse,
        characteristic.serviceUuid,
      );
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.write",
        "completed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          fields: { channel, byteLength, responseMode },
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
            byteLength,
            responseMode,
            alreadyDisconnected: this.disconnected,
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
    this.closing ??= this.close();
    return this.closing;
  }

  private async close(): Promise<void> {
    const startedAt = bluetoothDiagnosticNow();
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.disconnect",
      "started",
    );
    const alreadyDisconnected = this.disconnected;
    this.disconnected = true;
    this.listeners.clear();
    this.disconnectListeners.clear();
    try {
      // Never rejects: a connection the gateway already dropped is fine.
      await this.connection.disconnect();
    } finally {
      this.onClosed();
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.disconnect",
        "completed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          fields: { alreadyDisconnected },
        },
      );
    }
  }

  private getCharacteristic(channel: BluetoothChannel): BleGattCharacteristic {
    const characteristic = this.characteristics.get(channel);
    if (!characteristic) {
      throw new Error(`BLE ${channel} characteristic was not resolved`);
    }
    return characteristic;
  }

  private assertConnected(): void {
    if (this.disconnected || !this.connection.isOpen()) {
      throw new Error("BLE peripheral is disconnected");
    }
  }

  private handleDisconnect(reason: string): void {
    if (this.disconnected) {
      return;
    }
    this.disconnected = true;
    const status = /^\d{1,3}$/.test(reason) ? Number(reason) : undefined;
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.disconnect",
      "observed",
      {
        durationMs: bluetoothDiagnosticNow() - this.connectedAt,
        fields: {
          source: "gateway_event",
          ...(status === undefined ? {} : { status }),
        },
      },
    );
    this.listeners.clear();
    const listeners = [...this.disconnectListeners];
    this.disconnectListeners.clear();
    this.onClosed();
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // A consumer callback must not escape into the gateway message handler.
      }
    }
  }
}

/** BLE discovery and links through a ble-gateway instance. */
export class BleGatewayBluetoothScanner implements BleGatewayScannerInterfaces {
  private readonly aliveId: string;
  private readonly devices = new Map<string, DiscoveredDevice>();
  private readonly activeLinks = new Set<BleGatewayBluetoothLink>();
  private readonly stateListeners = new Set<
    (state: BluetoothAdapterState) => void
  >();
  private readonly aliveWaiters = new Set<() => void>();
  private readonly closeController = new AbortController();
  private readonly discoverTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly connectRetryDelayMs: number;
  private alive = false;
  private aliveKnown = false;
  private discoveryInFlight = false;
  private discoveryTask?: Promise<unknown>;
  private readonly pendingUnsubscribes = new Set<Promise<void>>();
  private cancelDiscovery?: () => void;
  private connectTail: Promise<void> = Promise.resolve();
  private discoveryCounter = 0;
  private closed = false;

  /**
   * Creates a scanner that uses the given gateway client.
   *
   * @param client The ble-gateway client helper wired into the adapter's message, stateChange and unload handlers.
   * @param gatewayInstance The ble-gateway instance id, e.g. "ble-gateway.0".
   * @param timers Adapter-owned timer API.
   * @param diagnosticLogger Optional logger for sanitized BLE phase diagnostics.
   * @param options Optional timing overrides.
   */
  constructor(
    private readonly client: BleGatewayClient,
    private readonly gatewayInstance: string,
    private readonly timers: BluetoothTimerApi,
    private readonly diagnosticLogger?: BluetoothDiagnosticLogger,
    options: BleGatewayScannerOptions = {},
  ) {
    this.aliveId = `system.adapter.${gatewayInstance}.alive`;
    this.discoverTimeoutMs = validateTimeoutMs(
      options.discoverTimeoutMs ?? BLE_GATEWAY_DISCOVER_TIMEOUT_MS,
      "ble-gateway discover timeout",
    );
    this.connectTimeoutMs = validateTimeoutMs(
      options.connectTimeoutMs ?? BLE_GATEWAY_CONNECT_TIMEOUT_MS,
      "ble-gateway connect timeout",
    );
    this.connectRetryDelayMs = validateTimeoutMs(
      options.connectRetryDelayMs ?? CONNECT_RETRY_DELAY_MS,
      "ble-gateway connect retry delay",
    );
  }

  /** Starts watching whether the gateway instance runs. */
  async init(): Promise<void> {
    const alive = await this.client.watch();
    // A live stateChange is newer than the initial snapshot.
    if (!this.closed && !this.aliveKnown) {
      this.setAlive(alive);
    }
  }

  /** Returns the value of the `bluetoothBinding` setting this scanner serves. */
  getBinding(): typeof BLE_GATEWAY_BINDING {
    return BLE_GATEWAY_BINDING;
  }

  /** Returns the ble-gateway instance id this scanner uses. */
  getGatewayInstance(): string {
    return this.gatewayInstance;
  }

  /** True while the gateway instance runs (its `alive` state is true). */
  isGatewayRunning(): boolean {
    return this.alive;
  }

  /**
   * Maps the gateway's `alive` state onto the adapter states the Bluetooth
   * code understands: running is "poweredOn", stopped is "poweredOff". The
   * gateway opens its controller on demand; its own states show the controller.
   */
  getAdapterState(): BluetoothAdapterState {
    if (!this.aliveKnown) {
      return "unknown";
    }
    return this.alive ? "poweredOn" : "poweredOff";
  }

  onAdapterStateChange(
    listener: (state: BluetoothAdapterState) => void,
  ): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /**
   * Feed every stateChange in here (besides the client helper's own handler).
   *
   * @param id The changed state id.
   * @param state The new state, or null when it was deleted.
   * @returns true if the id is the gateway's `alive` state.
   */
  handleStateChange(
    id: string,
    state: ioBroker.State | null | undefined,
  ): boolean {
    if (id !== this.aliveId) {
      return false;
    }
    if (!this.closed) {
      // `alive` is refreshed periodically and deleted (null) when it expires.
      this.setAlive(state?.val === true);
    }
    return true;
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
    const task = this.runDiscovery(serviceUuid, timeoutMs, options);
    this.discoveryTask = task.catch(() => undefined);
    return task;
  }

  private async runDiscovery(
    serviceUuid: string,
    timeoutMs: number,
    options: BluetoothDiscoveryOptions | undefined,
  ): Promise<readonly BluetoothCandidate[]> {
    const startedAt = bluetoothDiagnosticNow();
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.discovery",
      "started",
      { fields: { timeoutMs, source: "ble_gateway" } },
    );
    const deadline = Date.now() + timeoutMs;
    const cancellation = new AbortController();
    let windowTimer: ioBroker.Timeout | undefined;
    this.cancelDiscovery = () => {
      if (windowTimer) {
        this.timers.clearTimeout(windowTimer);
        windowTimer = undefined;
      }
      cancellation.abort();
    };
    const subscriptionIds: string[] = [];
    try {
      await this.waitForGateway(
        Math.max(1, deadline - Date.now()),
        cancellation.signal,
      );
      this.devices.clear();
      const discovered = new Map<string, BluetoothCandidate>();
      const onPacket = (packet: BleGatewayPacket): void => {
        // Each discovery registers new subscription IDs; the gateway forwards
        // live advertisements, not a replay of its device cache. Its wall clock
        // may differ from ours, so track freshness by local reception time.
        if (cancellation.signal.aborted) {
          return;
        }
        const name = packet.localName;
        const connectable = packet.connectable;
        const matchesManufacturer = hasEaseeManufacturerId(packet);
        options?.onAdvertisement?.({
          ...(name ? { name } : {}),
          serviceUuids: packet.serviceUuids ?? [],
          ...(connectable === undefined ? {} : { connectable }),
          easeeManufacturerMatch: matchesManufacturer,
        });
        // The same recognition as the Noble transport; the gateway filters
        // are only a coarse preselection (name prefixes, service data UUIDs).
        const matchesService = hasService(packet, serviceUuid);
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
        const address = String(packet.address || "").toLowerCase();
        if (!address) {
          return;
        }
        // A name alone is not proof of an Easee device; bonding requires the
        // same fresh local advertisement to carry the service or company ID.
        const previous = this.devices.get(address);
        const verified =
          packet.radio === "local" &&
          name &&
          connectable !== false &&
          (matchesService || matchesManufacturer);
        this.devices.set(address, {
          address,
          ...(name ? { name } : {}),
          ...(connectable === undefined ? {} : { connectable }),
          ...(verified
            ? { pairingName: name, pairingSeenAt: Date.now() }
            : previous?.pairingName
              ? {
                  pairingName: previous.pairingName,
                  pairingSeenAt: previous.pairingSeenAt,
                }
              : {}),
        });
        discovered.set(address, {
          id: address,
          ...(name ? { name } : {}),
          ...(connectable === undefined ? {} : { connectable }),
        });
      };

      // Filters are AND-combined within one subscription, so each way the
      // adapter recognises a charger gets its own subscription.
      const filters: BleGatewayFilter[] = [{ serviceUuids: [serviceUuid] }];
      if (options?.fallbackLocalName !== undefined) {
        filters.push({ namePrefixes: [options.fallbackLocalName] });
      }
      if (options?.scanWithoutServiceFilter === true) {
        filters.push({ manufacturerId: BLUETOOTH_MANUFACTURER_ID });
      }
      const discovery = ++this.discoveryCounter;
      // Not awaited: packets are delivered as soon as a subscription is
      // registered, and a gateway that is still powering its controller may
      // answer a subscribe only after the discovery window. The client helper
      // never rejects here; it logs subscriptions the gateway refused.
      void Promise.all(
        filters.map((filter, index) => {
          const id = `easee-discovery-${discovery}-${index}`;
          subscriptionIds.push(id);
          return this.client.subscribe(
            id,
            filter,
            onPacket,
            DISCOVERY_PACKET_INTERVAL_MS,
          );
        }),
      ).catch((error: unknown) =>
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.scan_start",
          "failed",
          { error },
        ),
      );
      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) {
        await raceWithAbortSignal(
          new Promise<void>((resolve) => {
            windowTimer = this.timers.setTimeout(resolve, remainingMs);
          }),
          cancellation.signal,
          () => new Error("BLE discovery cancelled"),
        );
      }
      const candidates = [...discovered.values()];
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.discovery",
        "completed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          fields: { candidates: candidates.length },
        },
      );
      return candidates;
    } catch (error) {
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.discovery",
        "failed",
        { durationMs: bluetoothDiagnosticNow() - startedAt, error },
      );
      throw error;
    } finally {
      if (windowTimer) {
        this.timers.clearTimeout(windowTimer);
      }
      this.cancelDiscovery = undefined;
      if (subscriptionIds.length > 0) {
        // The client helper drops the handlers at once; the candidates do not
        // wait for the gateway's answer. unsubscribe() never rejects and gives
        // up after 5 s per request; close() waits for it.
        const unsubscribing = withBluetoothTeardownTimeout(
          Promise.all(subscriptionIds.map((id) => this.client.unsubscribe(id))),
          "ble-gateway discovery unsubscribe",
        ).then(
          () => undefined,
          (error: unknown) =>
            logBluetoothDiagnostic(
              this.diagnosticLogger,
              "transport.scan_stop",
              "failed",
              { error },
            ),
        );
        this.pendingUnsubscribes.add(unsubscribing);
        void unsubscribing.finally(() =>
          this.pendingUnsubscribes.delete(unsubscribing),
        );
      }
      this.discoveryInFlight = false;
    }
  }

  private async bondingFeatures(): Promise<readonly unknown[]> {
    await Promise.all([...this.pendingUnsubscribes]);
    this.assertOpen();
    const capabilities = await this.client.request<{ features?: unknown }>(
      "getStatus",
      {},
      5000,
    );
    return Array.isArray(capabilities?.features) ? capabilities.features : [];
  }

  /** A gateway without the optional pairing API retains its old GATT path. */
  async prepareBonding(
    candidate: BluetoothCandidate,
    allowTemporaryPairable: boolean,
  ): Promise<boolean> {
    this.assertOpen();
    // Remote receivers and name-only advertisements are never pairing targets.
    if (!this.verifiedPairingDevice(candidate)) {
      return false;
    }
    let features: readonly unknown[];
    try {
      features = await this.bondingFeatures();
    } catch (error) {
      this.assertOpen();
      this.diagnosticLogger?.debug(
        `BLE gateway pairing capability unavailable; retaining GATT connection path: ${error instanceof Error ? error.name : "Error"}`,
      );
      return false;
    }
    if (!features.includes("gattBonding")) {
      return false;
    }
    let result: BluetoothBondingStatus & { newlyBonded?: boolean };
    try {
      result = await this.requestBonding(
        candidate,
        true,
        allowTemporaryPairable,
      );
    } catch (error) {
      // A gateway may have the API but no usable BlueZ system service on this
      // host, or another adapter may own an active GATT link. Keep the
      // normal GATT path available without claiming a persistent bond.
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error.code === "BONDING_UNAVAILABLE" || error.code === "BONDING_BUSY")
      ) {
        this.diagnosticLogger?.debug(
          "Persistent gateway bonding unavailable or busy; retaining GATT connection path",
        );
        return false;
      }
      throw error;
    }
    if (!result.paired || !result.bonded) {
      throw new Error("BLE gateway did not complete persistent pairing");
    }
    return result.newlyBonded === true;
  }

  private verifiedPairingDevice(
    candidate: BluetoothCandidate,
  ): DiscoveredDevice | undefined {
    const device = this.devices.get(candidate.id);
    if (
      !device ||
      !candidate.name ||
      candidate.name !== device.name ||
      candidate.name !== device.pairingName ||
      device.connectable === false ||
      device.pairingSeenAt === undefined ||
      Date.now() - device.pairingSeenAt > 30000 ||
      !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(device.address)
    ) {
      return undefined;
    }
    return device;
  }

  async getBondingStatus(
    candidate: BluetoothCandidate,
    pair: boolean,
    allowTemporaryPairable = false,
  ): Promise<BluetoothBondingStatus> {
    this.assertOpen();
    const features = await this.bondingFeatures();
    if (
      !features.includes("gattBonding") &&
      (pair || !features.includes("gattBondingStatus"))
    ) {
      throw Object.assign(
        new Error("Gateway does not support persistent bonding"),
        {
          code: "BONDING_UNAVAILABLE",
        },
      );
    }
    const result = await this.requestBonding(
      candidate,
      pair,
      allowTemporaryPairable,
    );
    return { paired: result.paired, bonded: result.bonded };
  }

  private async requestBonding(
    candidate: BluetoothCandidate,
    pair: boolean,
    allowTemporaryPairable: boolean,
  ): Promise<BluetoothBondingStatus & { newlyBonded?: boolean }> {
    this.assertOpen();
    const device = this.verifiedPairingDevice(candidate);
    if (!device) {
      throw Object.assign(
        new Error("No verified local charger advertisement"),
        {
          code: "BONDING_UNAVAILABLE",
        },
      );
    }
    const result = await this.client.request<{
      ok?: boolean;
      paired?: unknown;
      bonded?: unknown;
      newlyBonded?: unknown;
    }>(
      pair ? "gattBond" : "gattBondingStatus",
      {
        address: device.address,
        ...(pair
          ? { confirm: true, name: device.pairingName, allowTemporaryPairable }
          : {}),
      },
      pair ? 150000 : 10000,
    );
    if (
      result?.ok !== true ||
      typeof result.paired !== "boolean" ||
      typeof result.bonded !== "boolean" ||
      (pair && typeof result.newlyBonded !== "boolean")
    ) {
      throw new Error("Invalid BLE gateway bonding response");
    }
    return {
      paired: result.paired,
      bonded: result.bonded,
      ...(typeof result.newlyBonded === "boolean"
        ? { newlyBonded: result.newlyBonded }
        : {}),
    };
  }

  connect(candidate: BluetoothCandidate): Promise<BluetoothLink> {
    // One gattConnect at a time; the gateway serializes them anyway, and a
    // queued connect must not count against the gateway's own timeouts.
    const run = (): Promise<BluetoothLink> => this.connectCandidate(candidate);
    const attempt = this.connectTail.then(run, run);
    this.connectTail = attempt.then(
      () => undefined,
      () => undefined,
    );
    return attempt;
  }

  private async connectCandidate(
    candidate: BluetoothCandidate,
  ): Promise<BluetoothLink> {
    const startedAt = bluetoothDiagnosticNow();
    logBluetoothDiagnostic(
      this.diagnosticLogger,
      "transport.connect",
      "started",
    );
    try {
      this.assertOpen();
      const device = this.devices.get(candidate.id);
      if (!device) {
        throw new Error("BLE candidate is not from this scanner's discovery");
      }
      if (candidate.name && candidate.name !== device.name) {
        throw new Error(
          "BLE candidate name no longer matches the discovered peripheral",
        );
      }
      if (device.connectable === false) {
        throw new Error("BLE peripheral is not currently connectable");
      }
      if (!this.alive) {
        throw new Error(`${this.gatewayInstance} is not running`);
      }

      const linkStartedAt = bluetoothDiagnosticNow();
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.link_connect",
        "started",
      );
      let connection: BleGattConnection;
      try {
        connection = await this.openConnection(device.address);
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.link_connect",
          "completed",
          {
            durationMs: bluetoothDiagnosticNow() - linkStartedAt,
            fields: {
              characteristics: connection.characteristics.length,
              // 23 from gateways before 0.2.0, which do not report it
              mtu: connection.mtu,
            },
          },
        );
      } catch (error) {
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.link_connect",
          "failed",
          { durationMs: bluetoothDiagnosticNow() - linkStartedAt, error },
        );
        throw error;
      }

      let characteristics: ReadonlyMap<BluetoothChannel, BleGattCharacteristic>;
      try {
        if (this.closed) {
          throw new Error("BLE scanner is closed");
        }
        characteristics = resolveBleGatewayCharacteristics(
          connection.characteristics,
        );
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "gatt.discovery",
          "completed",
          { fields: { characteristics: characteristics.size } },
        );
      } catch (error) {
        if (!this.closed) {
          logGattInventory(this.diagnosticLogger, connection.characteristics);
        }
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "gatt.discovery",
          "failed",
          { error },
        );
        await withBluetoothTeardownTimeout(
          connection.disconnect(),
          "ble-gateway disconnect after failed setup",
        ).catch(() => undefined);
        throw error;
      }

      const link = new BleGatewayBluetoothLink(
        connection,
        characteristics,
        () => this.activeLinks.delete(link),
        this.diagnosticLogger,
      );
      this.activeLinks.add(link);
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.connect",
        "completed",
        { durationMs: bluetoothDiagnosticNow() - startedAt },
      );
      return link;
    } catch (error) {
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.connect",
        "failed",
        {
          durationMs: bluetoothDiagnosticNow() - startedAt,
          error,
        },
      );
      throw error;
    }
  }

  // One bounded retry for a transient HCI error or a reported MTU too small
  // for the first 330-byte HELLO. Legacy gateways that omit MTU stay compatible.
  private async openConnection(address: string): Promise<BleGattConnection> {
    const startedAt = Date.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      let connection: BleGattConnection;
      try {
        connection = await this.gattConnect(address);
      } catch (error) {
        if (
          attempt !== 0 ||
          this.closed ||
          !RETRYABLE_CONNECT_ERROR.test(errorText(error)) ||
          Date.now() - startedAt > CONNECT_RETRY_WITHIN_MS
        ) {
          throw error;
        }
        logBluetoothDiagnostic(
          this.diagnosticLogger,
          "transport.link_connect",
          "retry",
          { durationMs: Date.now() - startedAt, error },
        );
        await this.delay(this.connectRetryDelayMs);
        continue;
      }
      if (!connection.mtuReported || connection.mtu >= REQUESTED_ATT_MTU) {
        return connection;
      }
      const error = new Error(
        `BLE gateway negotiated ATT MTU ${connection.mtu}; Easee requires ${REQUESTED_ATT_MTU} for its HELLO`,
      );
      await withBluetoothTeardownTimeout(
        connection.disconnect(),
        "ble-gateway disconnect after insufficient MTU",
      );
      if (
        attempt !== 0 ||
        this.closed ||
        Date.now() - startedAt > CONNECT_RETRY_WITHIN_MS
      ) {
        throw error;
      }
      logBluetoothDiagnostic(
        this.diagnosticLogger,
        "transport.link_connect",
        "retry",
        {
          durationMs: Date.now() - startedAt,
          fields: { mtu: connection.mtu, requiredMtu: REQUESTED_ATT_MTU },
        },
      );
      await this.delay(this.connectRetryDelayMs);
    }
    throw new Error("BLE gateway connection retry exhausted");
  }

  private gattConnect(address: string): Promise<BleGattConnection> {
    this.assertOpen();
    const connecting = this.client.gattConnect(address, {
      discoverTimeoutMs: this.discoverTimeoutMs,
      connectTimeoutMs: this.connectTimeoutMs,
      mtu: REQUESTED_ATT_MTU,
    });
    // The gateway cannot cancel a running connect. If the scanner closes
    // meanwhile, close the late connection as soon as it arrives.
    void connecting.then(
      (connection) => {
        if (this.closed) {
          void connection.disconnect().catch(() => undefined);
        }
      },
      () => undefined,
    );
    return raceWithAbortSignal(
      connecting,
      this.closeController.signal,
      () => new Error("BLE scanner is closed"),
    );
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
    this.closeController.abort();
    this.cancelDiscovery?.();
    this.stateListeners.clear();
    const operation = Promise.all([
      (this.discoveryTask ?? Promise.resolve()).then(() =>
        Promise.all([...this.pendingUnsubscribes]),
      ),
      ...[...this.activeLinks].map((link) =>
        link.disconnect().catch(() => undefined),
      ),
    ]);
    try {
      await withBluetoothTeardownTimeout(
        operation,
        "ble-gateway Bluetooth scanner close",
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
        { durationMs: bluetoothDiagnosticNow() - startedAt, error },
      );
      throw error instanceof Error
        ? error
        : new Error("ble-gateway Bluetooth scanner close failed");
    } finally {
      this.activeLinks.clear();
      this.devices.clear();
      this.aliveWaiters.clear();
    }
  }

  private waitForGateway(
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.alive) {
      return Promise.resolve();
    }
    let waiter: (() => void) | undefined;
    const running = new Promise<void>((resolve) => {
      waiter = resolve;
      this.aliveWaiters.add(resolve);
    });
    return raceWithTimeoutAndAbort(
      running,
      timeoutMs,
      this.timers,
      () => new Error(`${this.gatewayInstance} is not running`),
      signal,
      () => new Error("BLE discovery cancelled"),
    ).finally(() => {
      if (waiter) {
        this.aliveWaiters.delete(waiter);
      }
    });
  }

  private delay(ms: number): Promise<void> {
    let timer: ioBroker.Timeout | undefined;
    return raceWithAbortSignal(
      new Promise<void>((resolve) => {
        timer = this.timers.setTimeout(resolve, ms);
      }),
      this.closeController.signal,
      () => new Error("BLE scanner is closed"),
    ).finally(() => {
      if (timer) {
        this.timers.clearTimeout(timer);
      }
    });
  }

  private setAlive(alive: boolean): void {
    const changed = !this.aliveKnown || alive !== this.alive;
    this.alive = alive;
    this.aliveKnown = true;
    if (!changed) {
      return;
    }
    if (alive) {
      for (const resolve of [...this.aliveWaiters]) {
        resolve();
      }
      this.aliveWaiters.clear();
    }
    const state = this.getAdapterState();
    for (const listener of [...this.stateListeners]) {
      try {
        listener(state);
      } catch {
        // Status consumers do not own the transport lifecycle.
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("BLE scanner is closed");
    }
  }
}
