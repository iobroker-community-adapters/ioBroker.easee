// Based on ioBroker/ioBroker.ble-gateway v0.5.0 (src/lib/ble-gateway-client.ts).
/*
MIT License

Copyright (c) 2026 bluefox <dogafox@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

// ---------------------------------------------------------------------------
// ble-gateway client helper — COPY THIS FILE INTO YOUR OWN ADAPTER.
//
// It lets any ioBroker adapter receive BLE advertisement packets from the
// central `ble-gateway` adapter without owning the HCI controller itself.
//
// Usage in your adapter:
//
//   import { BleGatewayClient } from './lib/ble-gateway-client';
//
//   class MyAdapter extends Adapter {
//       private ble = new BleGatewayClient(this);
//
//       constructor(options) {
//           super({
//               ...options,
//               message:     obj          => this.onMessage(obj),
//               stateChange: (id, state)  => this.ble.handleStateChange(id, state),
//               unload:      cb           => this.onUnload(cb),
//               ready:       ()           => this.onReady(),
//           });
//       }
//
//       async onReady() {
//           await this.ble.subscribe('sensors', { macs: ['aa:bb:cc:dd:ee:ff'] }, packet => {
//               this.log.info(`${packet.address} rssi=${packet.rssi} data=${packet.manufacturerData?.toString('hex')}`);
//           });
//       }
//
//       // stateChange must reach ble.handleStateChange(): it watches the gateway's
//       // `alive` state and re-subscribes when the gateway restarts.
//
//       onMessage(obj) {
//           if (this.ble.handleMessage(obj)) return; // consumed a 'blePacket'
//           // ... your own commands
//       }
//
//       onUnload(cb) {
//           this.ble.destroy().finally(cb);
//       }
//   }
//
// GATT (connect / read / write / notify) through the gateway:
//
//   const conn = await this.ble.gattConnect('aa:bb:cc:dd:ee:ff', { mtu: 333 }); // mtu optional
//   try {
//       await conn.subscribe('fff1', data => this.log.info(`notify ${data.toString('hex')}`));
//       await conn.write('fff2', Buffer.from('0102', 'hex')); // without response: max. conn.mtu - 3 bytes
//       const value = await conn.read('2a19');
//       const desc = await conn.readDescriptor('fff1', '2901');
//   } finally {
//       await conn.disconnect();
//   }
//
// `handleMessage` must be called for every message: notifications arrive as
// 'gattNotify', unexpected link loss as 'gattDisconnected' (see onDisconnect).
// ---------------------------------------------------------------------------

export interface BleGatewayFilter {
    macs?: string[];
    serviceUuids?: string[];
    namePrefixes?: string[];
    manufacturerId?: number;
}

/** Advertisement packet handed to your callback. Binary fields are Buffers. */
export interface BleGatewayPacket {
    subscriptionId: string;
    address: string;
    addressType: string;
    rssi: number;
    ts: number;
    /** Who heard it: the local controller, a remote radio, or another adapter's receiver. */
    radio?: string;
    /** All radios that recently heard the device, strongest first. */
    receivers?: { radio: string; rssi: number; ts: number }[];
    /** Whether the device accepts connections (advertising type). */
    connectable?: boolean;
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    manufacturerData?: Buffer;
    serviceData?: { uuid: string; data: Buffer }[];
}

type PacketHandler = (packet: BleGatewayPacket) => void;

interface RawPacket {
    subscriptionId: string;
    address: string;
    addressType: string;
    rssi: number;
    ts: number;
    radio?: string;
    receivers?: { radio: string; rssi: number; ts: number }[];
    connectable?: boolean;
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    manufacturerData?: string | null;
    serviceData?: { uuid: string; data: string }[] | null;
}

function isObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isHex(v: unknown): v is string {
    return typeof v === 'string' && /^(?:[0-9a-f]{2})*$/i.test(v);
}

function isOptionalHex(v: unknown): boolean {
    return v === undefined || v === null || isHex(v);
}

function isOptionalString(v: unknown): v is string | null | undefined {
    return v === undefined || v === null || typeof v === 'string';
}

// Checks what decode() reads, so decode() can not throw. An empty id would make drop() unsubscribe everything.
function isRawPacket(m: unknown): m is RawPacket {
    return (
        isObject(m) &&
        typeof m.subscriptionId === 'string' &&
        m.subscriptionId !== '' &&
        typeof m.address === 'string' &&
        typeof m.addressType === 'string' &&
        typeof m.rssi === 'number' && Number.isFinite(m.rssi) &&
        typeof m.ts === 'number' && Number.isFinite(m.ts) &&
        (m.radio === undefined || typeof m.radio === 'string') &&
        (m.receivers === undefined || (Array.isArray(m.receivers) && m.receivers.every(r =>
            isObject(r) && typeof r.radio === 'string' && typeof r.rssi === 'number' && Number.isFinite(r.rssi) &&
            typeof r.ts === 'number' && Number.isFinite(r.ts)))) &&
        (m.connectable === undefined || typeof m.connectable === 'boolean') &&
        (m.localName === undefined || typeof m.localName === 'string') &&
        (m.txPowerLevel === undefined || (typeof m.txPowerLevel === 'number' && Number.isFinite(m.txPowerLevel))) &&
        (m.serviceUuids === undefined || (Array.isArray(m.serviceUuids) && m.serviceUuids.every(u => typeof u === 'string'))) &&
        isOptionalHex(m.manufacturerData) &&
        (m.serviceData === undefined ||
            m.serviceData === null ||
            (Array.isArray(m.serviceData) &&
                m.serviceData.every(sd => isObject(sd) && typeof sd.uuid === 'string' && isHex(sd.data))))
    );
}

interface GattNotifyMessage {
    connectionId: string;
    service?: string | null;
    characteristic: string;
    data?: string | null;
}

function isGattNotify(m: unknown): m is GattNotifyMessage {
    return (
        isObject(m) &&
        typeof m.connectionId === 'string' &&
        typeof m.characteristic === 'string' &&
        isOptionalString(m.service) &&
        isOptionalHex(m.data)
    );
}

function isGattDisconnected(m: unknown): m is { connectionId: string; reason?: string | null } {
    return isObject(m) && typeof m.connectionId === 'string' && isOptionalString(m.reason);
}

interface Entry {
    filter: BleGatewayFilter;
    minIntervalMs?: number;
    handler: PacketHandler;
}

/** A characteristic of a connected device. UUIDs are lowercase, short form where possible ("fff1"). */
export interface BleGattCharacteristic {
    serviceUuid: string;
    uuid: string;
    /** e.g. ["read", "write", "writeWithoutResponse", "notify"] */
    properties: string[];
}

export interface BleGattConnectOptions {
    /** How long the device may take to show up in the scan (default 15000 ms). */
    discoverTimeoutMs?: number;
    /** How long the link may take to come up (default 15000 ms). */
    connectTimeoutMs?: number;
    /**
     * ATT MTU to request (23…517). The gateway's default is 256. The link gets the
     * smaller of this and the device's MTU, see `BleGattConnection.mtu`.
     */
    mtu?: number;
    /**
     * Who connects (gateway 0.3.0): "local" for the gateway's own controller or the id of a
     * remote radio. Without it the gateway keeps to its own controller where that hears the
     * device, unless a radio hears it 10 dB louder, and takes a radio where it does not.
     */
    radio?: string;
    /** The connection needs `writeAndSubscribe()`: radios whose app does not offer it are passed over (gateway 0.4.0). */
    writeAndSubscribe?: boolean;
}

export interface BleGattSubscribeOptions {
    /** Service UUID — only needed when the characteristic UUID exists in several services. */
    service?: string;
    /** Only listen, without writing the CCCD (devices that notify without one). */
    passive?: boolean;
}

// Minimal slice of the ioBroker Adapter API this helper needs.
interface AdapterLike {
    log: { info(m: string): void; warn(m: string): void; error(m: string): void; debug(m: string): void };
    sendTo(
        instance: string,
        command: string,
        message: unknown,
        callback?: (result: unknown) => void,
        options?: { timeout?: number },
    ): void;
    subscribeForeignStatesAsync(pattern: string): Promise<void>;
    unsubscribeForeignStatesAsync(pattern: string): Promise<void>;
    getForeignStateAsync(id: string): Promise<{ val: unknown } | null | undefined>;
    // The adapter's own timers: js-controller clears them when the adapter stops.
    setTimeout: (callback: () => void, ms: number) => ioBroker.Timeout | undefined;
    clearTimeout: (timer: ioBroker.Timeout | undefined) => void;
}

// Same canonical form as the gateway: "0000FFF1-0000-1000-8000-00805F9B34FB" → "fff1", "ff" → "00ff".
function normalizeUuid(u: string): string {
    const s = (u || '').toLowerCase().replace(/[^0-9a-f]/g, '');
    if (s.length === 32 && s.startsWith('0000') && s.endsWith('00001000800000805f9b34fb')) {
        return s.slice(4, 8);
    }
    return s.length > 0 && s.length < 4 ? s.padStart(4, '0') : s;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
// Keep the controller's callback alive for bounded cleanup of late links/registrations.
const LATE_REPLY_GRACE_MS = 120000;
const WATCH_TIMEOUT_MS = 5000;
// Two operations of 5 s each on the gateway, plus the way.
const WRITE_AND_SUBSCRIBE_TIMEOUT_MS = 13000;
// The gateway may wait up to 15 s for the controller to power on before it answers a subscribe.
const SUBSCRIBE_TIMEOUT_MS = 20000;
// Delay after the gateway's `alive` turned true, so it can finish its start-up first.
const RESUBSCRIBE_DELAY_MS = 2000;
// Delay before a subscribe that got no answer is sent again.
const RETRY_DELAY_MS = 10000;
// A removed subscription the gateway still sends packets for is unsubscribed again at most this often.
const REPEAT_UNSUBSCRIBE_MS = 30000;

/** Rejection of `request()` when the gateway did not answer in time. */
export class BleGatewayTimeoutError extends Error {}

/** An open GATT connection held by the gateway on behalf of this adapter. */
export class BleGattConnection {
    public readonly id: string;
    public readonly address: string;
    public readonly characteristics: BleGattCharacteristic[];
    /**
     * Negotiated ATT MTU of the link. A write without response carries at most
     * `mtu - 3` bytes. 23 if the gateway is older than 0.2.0 and did not report it.
     */
    public readonly mtu: number;
    /** Whether the gateway reported the negotiated MTU rather than using the legacy fallback. */
    public readonly mtuReported: boolean;
    /** Who connected: "local" (the gateway's own controller) or the id of a remote radio. */
    public readonly radio: string;
    private readonly client: BleGatewayClient;
    private readonly notifyHandlers = new Map<string, (data: Buffer) => void>();
    private readonly disconnectHandlers: ((reason: string) => void)[] = [];
    private closed = false;

    // Internal: created by BleGatewayClient.gattConnect().
    public constructor(
        client: BleGatewayClient,
        id: string,
        address: string,
        characteristics: BleGattCharacteristic[],
        mtu?: number,
        radio = 'local',
    ) {
        this.client = client;
        this.radio = radio;
        this.id = id;
        this.address = address;
        this.characteristics = characteristics;
        this.mtu = mtu ?? 23;
        this.mtuReported = mtu !== undefined;
    }

    public isOpen(): boolean {
        return !this.closed;
    }

    /** Find a characteristic by UUID (short or long form). */
    public findCharacteristic(uuid: string): BleGattCharacteristic | undefined {
        const want = normalizeUuid(uuid);
        return this.characteristics.find(c => c.uuid === want);
    }

    /**
     * Enable notifications; `onData` receives every notified value. The third
     * argument is the service UUID or `{ service, passive }`.
     */
    public async subscribe(
        characteristic: string,
        onData: (data: Buffer) => void,
        options?: string | BleGattSubscribeOptions,
    ): Promise<void> {
        const opts = typeof options === 'string' ? { service: options } : options || {};
        const key = this.key(characteristic, opts.service);
        const previous = this.notifyHandlers.get(key);
        this.notifyHandlers.set(key, onData);
        try {
            await this.client.request('gattSubscribe', {
                connectionId: this.id,
                characteristic,
                service: opts.service,
                ...(opts.passive ? { passive: true } : {}),
            });
        } catch (e) {
            if (this.notifyHandlers.get(key) === onData) {
                if (previous) {
                    this.notifyHandlers.set(key, previous);
                } else {
                    this.notifyHandlers.delete(key);
                }
            }
            throw e;
        }
    }

    public async unsubscribe(characteristic: string, service?: string): Promise<void> {
        this.notifyHandlers.delete(this.key(characteristic, service));
        await this.client.request('gattUnsubscribe', { connectionId: this.id, characteristic, service });
    }

    /** Write a value. `withoutResponse` = write command instead of write request. */
    public async write(characteristic: string, data: Buffer, withoutResponse = false, service?: string): Promise<void> {
        await this.client.request('gattWrite', {
            connectionId: this.id,
            characteristic,
            service,
            data: data.toString('hex'),
            withoutResponse,
        });
    }

    /**
     * Write a value (write request) and, as soon as the device confirmed it, enable
     * notifications of another characteristic - in one step on the gateway, with no way
     * over the message bus in between (gateway 0.4.0). For handshakes whose answer comes
     * as a notification, such as Matter's BTP. `onData` is in place before anything is
     * sent, so it can be called before this resolves.
     */
    public async writeAndSubscribe(
        characteristic: string,
        data: Buffer,
        subscribeCharacteristic: string,
        onData: (data: Buffer) => void,
        options: { service?: string; subscribeService?: string; withoutResponse?: boolean } = {},
    ): Promise<void> {
        const key = this.key(subscribeCharacteristic, options.subscribeService);
        const previous = this.notifyHandlers.get(key);
        this.notifyHandlers.set(key, onData);
        try {
            await this.client.request(
                'gattWriteAndSubscribe',
                {
                    connectionId: this.id,
                    characteristic,
                    service: options.service,
                    data: data.toString('hex'),
                    withoutResponse: !!options.withoutResponse,
                    subscribeCharacteristic,
                    subscribeService: options.subscribeService,
                },
                WRITE_AND_SUBSCRIBE_TIMEOUT_MS,
            );
        } catch (e) {
            if (this.notifyHandlers.get(key) === onData) {
                if (previous) {
                    this.notifyHandlers.set(key, previous);
                } else {
                    this.notifyHandlers.delete(key);
                }
            }
            throw e;
        }
    }

    public async read(characteristic: string, service?: string): Promise<Buffer> {
        const r = await this.client.request<{ data?: string }>('gattRead', {
            connectionId: this.id,
            characteristic,
            service,
        });
        return Buffer.from(r?.data || '', 'hex');
    }

    /** UUIDs of the descriptors of a characteristic (gateway ≥ 0.2.0). */
    public async descriptors(characteristic: string, service?: string): Promise<string[]> {
        const r = await this.client.request<{ descriptors?: string[] }>('gattDescriptors', {
            connectionId: this.id,
            characteristic,
            service,
        });
        return r?.descriptors || [];
    }

    /** Read a descriptor, e.g. "2901" (gateway ≥ 0.2.0). */
    public async readDescriptor(characteristic: string, descriptor: string, service?: string): Promise<Buffer> {
        const r = await this.client.request<{ data?: string }>('gattReadDescriptor', {
            connectionId: this.id,
            characteristic,
            service,
            descriptor,
        });
        return Buffer.from(r?.data || '', 'hex');
    }

    /** Write a descriptor (gateway ≥ 0.2.0). */
    public async writeDescriptor(
        characteristic: string,
        descriptor: string,
        data: Buffer,
        service?: string,
    ): Promise<void> {
        await this.client.request('gattWriteDescriptor', {
            connectionId: this.id,
            characteristic,
            service,
            descriptor,
            data: data.toString('hex'),
        });
    }

    /** Close the link. Safe to call twice or after the link dropped. */
    public async disconnect(): Promise<void> {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.notifyHandlers.clear();
        this.disconnectHandlers.length = 0;
        this.client.forget(this.id);
        try {
            await this.client.request('gattDisconnect', { connectionId: this.id });
        } catch {
            // already gone on the gateway side
        }
    }

    /** Called when the link drops without disconnect() (device gone, gateway restarted, ...). */
    public onDisconnect(cb: (reason: string) => void): void {
        this.disconnectHandlers.push(cb);
    }

    // Internal: called by BleGatewayClient.handleMessage().
    public dispatchNotify(characteristic: string, service: string, data: Buffer): void {
        const uuid = normalizeUuid(characteristic);
        const handler = this.notifyHandlers.get(`${normalizeUuid(service)}/${uuid}`) || this.notifyHandlers.get(uuid);
        handler?.(data);
    }

    // Internal: called by BleGatewayClient.handleMessage().
    public dispatchDisconnect(reason: string): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.notifyHandlers.clear();
        for (const cb of this.disconnectHandlers) {
            try {
                cb(reason);
            } catch {
                // ignore
            }
        }
        this.disconnectHandlers.length = 0;
    }

    private key(characteristic: string, service?: string): string {
        const uuid = normalizeUuid(characteristic);
        return service ? `${normalizeUuid(service)}/${uuid}` : uuid;
    }
}

export class BleGatewayClient {
    private readonly adapter: AdapterLike;
    private readonly gateway: string;
    private readonly aliveId: string;
    private readonly onConnectionChange?: (connected: boolean) => void;
    private readonly entries = new Map<string, Entry>();
    private readonly gattConnections = new Map<string, BleGattConnection>();
    // subscription ids waiting to be (re)sent to the gateway
    private readonly pending = new Set<string>();
    // removed subscription id -> when the gateway was last told to drop it (performance.now())
    private readonly droppedAt = new Map<string, number>();
    // subscription id -> the newest subscribe request for it, so the answer to an older one is ignored
    private readonly latestSubscribe = new Map<string, number>();
    private subscribeRequests = 0;
    private flushTimer: ioBroker.Timeout | undefined;
    private watching: Promise<void> | null = null;
    private aliveKnown = false;
    private gatewayAlive = false;
    private connected = false;
    private destroyed = false;
    private generation = 0;
    private readonly pendingRequests = new Set<(error: Error) => void>();
    private watchEventSeen = false;
    private cancelWatch: (() => void) | undefined;

    /**
     * @param adapter your adapter instance (`this`)
     * @param gatewayInstance gateway instance id, default "ble-gateway.0"
     * @param onConnectionChange optional, called with true once the gateway acknowledged a subscription
     *     and with false when the gateway stops or a subscription fails
     */
    public constructor(
        adapter: AdapterLike,
        gatewayInstance = 'ble-gateway.0',
        onConnectionChange?: (connected: boolean) => void,
    ) {
        this.adapter = adapter;
        this.gateway = gatewayInstance;
        this.aliveId = `system.adapter.${this.gateway}.alive`;
        this.onConnectionChange = onConnectionChange;
    }

    /** True while the gateway instance is running (its `alive` state is true). */
    public isGatewayAlive(): boolean {
        return this.gatewayAlive;
    }

    /**
     * Watch the gateway without subscribing to anything (`handleStateChange()` keeps
     * `isGatewayAlive()` up to date from then on). Resolves with whether it is running.
     */
    public async watch(): Promise<boolean> {
        await this.ensureWatching();
        return this.gatewayAlive;
    }

    /**
     * Register (or replace) a subscription and start receiving packets.
     * If the gateway is not running, the subscription is sent as soon as it starts.
     * Re-subscribes automatically if the gateway restarts.
     */
    public async subscribe(
        subscriptionId: string,
        filter: BleGatewayFilter,
        onPacket: PacketHandler,
        minIntervalMs?: number,
    ): Promise<void> {
        if (this.destroyed) {
            throw new Error('BLE gateway client destroyed');
        }
        if (!subscriptionId) {
            throw new Error('subscriptionId is required');
        }
        this.entries.set(subscriptionId, { filter, minIntervalMs, handler: onPacket });
        this.droppedAt.delete(subscriptionId);
        await this.ensureWatching();
        if (this.destroyed) {
            return;
        }
        if (!this.gatewayAlive) {
            this.adapter.log.warn(
                `${this.gateway} is not running — subscription '${subscriptionId}' is sent when it starts`,
            );
            return;
        }
        await this.sendSubscribe(subscriptionId);
    }

    /** Remove one subscription (or all when no id is given). */
    public async unsubscribe(subscriptionId?: string): Promise<void> {
        if (subscriptionId) {
            this.entries.delete(subscriptionId);
            this.pending.delete(subscriptionId);
        } else {
            this.entries.clear();
            this.pending.clear();
        }
        if (this.gatewayAlive && !this.destroyed) {
            if (subscriptionId) {
                this.markDropped(subscriptionId);
            }
            await this.send('unsubscribe', subscriptionId ? { subscriptionId } : {});
        }
    }

    /**
     * Open a GATT connection to a device through the gateway. The device must
     * advertise within `discoverTimeoutMs`. Always call `disconnect()` when done.
     */
    public async gattConnect(address: string, opts: BleGattConnectOptions = {}): Promise<BleGattConnection> {
        // Watch the gateway, so its connections are reported as lost when it stops.
        await this.ensureWatching();
        if (this.destroyed) {
            throw new Error('BLE gateway client destroyed');
        }
        if (!this.gatewayAlive) {
            throw new Error(`${this.gateway} is not running`);
        }
        const generation = this.generation;
        const discoverTimeoutMs = opts.discoverTimeoutMs ?? 15000;
        const connectTimeoutMs = opts.connectTimeoutMs ?? 15000;
        const r = await this.request<{
            connectionId: string;
            address: string;
            characteristics: BleGattCharacteristic[];
            mtu?: number;
            radio?: string;
        }>(
            'gattConnect',
            {
                address: address.toLowerCase(),
                discoverTimeoutMs,
                connectTimeoutMs,
                ...(opts.mtu ? { mtu: opts.mtu } : {}),
                ...(opts.radio ? { radio: opts.radio } : {}),
                ...(opts.writeAndSubscribe ? { writeAndSubscribe: true } : {}),
            },
            // Discovery + link + service discovery + margin for queued connections.
            discoverTimeoutMs + connectTimeoutMs + 45000,
            res => this.cleanupLateConnection(res, generation),
        );
        if (this.destroyed || this.generation !== generation) {
            this.cleanupLateConnection(r, generation);
            throw new Error('BLE gateway connection cancelled');
        }
        if (!isObject(r) || typeof r.connectionId !== 'string' || !r.connectionId ||
            typeof r.address !== 'string' || r.address.toLowerCase() !== address.toLowerCase() ||
            !Array.isArray(r.characteristics) || !r.characteristics.every(c =>
                isObject(c) && typeof c.uuid === 'string' && typeof c.serviceUuid === 'string' &&
                Array.isArray(c.properties) && c.properties.every(p => typeof p === 'string')) ||
            (r.mtu !== undefined && (!Number.isInteger(r.mtu) || r.mtu < 23 || r.mtu > 517)) ||
            (r.radio !== undefined && typeof r.radio !== 'string')) {
            this.cleanupLateConnection(r, generation);
            throw new Error('Invalid BLE gateway gattConnect response');
        }
        const conn = new BleGattConnection(
            this,
            r.connectionId,
            r.address,
            r.characteristics || [],
            r.mtu,
            r.radio || 'local',
        );
        this.gattConnections.set(conn.id, conn);
        return conn;
    }

    /**
     * Send a command to the gateway and wait for its answer. Rejects if the
     * gateway answers `{ error }` or does not answer within `timeoutMs`.
     */
    public request<T = Record<string, unknown>>(
        command: string,
        message: unknown,
        timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
        onLateSuccess?: (result: unknown) => void,
    ): Promise<T> {
        if (this.destroyed) {
            return Promise.reject(new Error('BLE gateway client destroyed'));
        }
        return new Promise<T>((resolve, reject) => {
            let settled = false;
            let accepted = false;
            let timer: ioBroker.Timeout | undefined;
            const cancel = (error: Error): void => {
                if (!settled) {
                    settled = true;
                    this.adapter.clearTimeout(timer);
                    this.pendingRequests.delete(cancel);
                    reject(error);
                }
            };
            const finish = (): void => {
                settled = true;
                this.adapter.clearTimeout(timer);
                this.pendingRequests.delete(cancel);
            };
            this.pendingRequests.add(cancel);
            try {
                timer = this.adapter.setTimeout(() => cancel(
                    new BleGatewayTimeoutError(`${this.gateway} did not answer ${command} within ${timeoutMs} ms`),
                ), timeoutMs);
                if (timer === undefined) {
                    cancel(new Error('BLE gateway client timer unavailable'));
                    return;
                }
                this.adapter.sendTo(
                    this.gateway,
                    command,
                    message,
                    (res: unknown) => {
                        const failed = res instanceof Error || (isObject(res) && !!res.error);
                        if (settled) {
                            if (!accepted && !failed) {
                                try {
                                    onLateSuccess?.(res);
                                } catch (e) {
                                    this.adapter.log.debug(`${this.gateway} late ${command}: ${String(e)}`);
                                }
                            }
                            return;
                        }
                        finish();
                        if (res instanceof Error) {
                            reject(res);
                        } else if (isObject(res) && res.error) {
                            reject(Object.assign(new Error(typeof res.error === 'string' ? res.error : 'BLE gateway returned an error'),
                                typeof res.code === 'string' ? { code: res.code } : {}));
                        } else {
                            accepted = true;
                            resolve(res as T);
                        }
                    },
                    { timeout: timeoutMs + (onLateSuccess ? LATE_REPLY_GRACE_MS : 1000) },
                );
            } catch (e) {
                cancel(e instanceof Error ? e : new Error(String(e)));
            }
        });
    }

    private cleanupLateConnection(result: unknown, generation: number): void {
        if (this.generation !== generation || !isObject(result) || result.error ||
            typeof result.connectionId !== 'string' || !result.connectionId ||
            this.gattConnections.has(result.connectionId)) {
            return;
        }
        // Never unsubscribe all: that would close unrelated chargers. On restart IDs can be reused.
        this.fireAndForget('gattDisconnect', { connectionId: result.connectionId });
    }

    private fireAndForget(command: string, message: unknown): void {
        try {
            this.adapter.sendTo(this.gateway, command, message);
        } catch (e) {
            this.adapter.log.debug(`${this.gateway} ${command}: ${String(e)}`);
        }
    }

    // Internal: a connection closed itself.
    public forget(connectionId: string): void {
        this.gattConnections.delete(connectionId);
    }

    /** Call from your adapter's `message` handler. Returns true if the message was for this helper. */
    public handleMessage(obj: ioBroker.Message | undefined): boolean {
        if (!obj || obj.from !== `system.adapter.${this.gateway}`) {
            return false;
        }
        switch (obj.command) {
            case 'blePacket': {
                const raw: unknown = obj.message;
                if (!isRawPacket(raw)) {
                    this.logInvalid(obj);
                    return true;
                }
                if (this.destroyed) {
                    return true;
                }
                const entry = this.entries.get(raw.subscriptionId);
                if (entry) {
                    try {
                        entry.handler(this.decode(raw));
                    } catch (e) {
                        this.adapter.log.debug(`${this.gateway} packet callback: ${String(e)}`);
                    }
                } else if (this.gatewayAlive && !this.destroyed && !this.droppedRecently(raw.subscriptionId)) {
                    // The gateway sends packets for a subscription this client no longer has
                    void this.drop(raw.subscriptionId);
                }
                return true; // ours by command, even without a live handler
            }
            case 'gattNotify': {
                const m: unknown = obj.message;
                if (!isGattNotify(m)) {
                    this.logInvalid(obj);
                    return true;
                }
                try {
                    this.gattConnections
                        .get(m.connectionId)
                        ?.dispatchNotify(m.characteristic, m.service || '', Buffer.from(m.data || '', 'hex'));
                } catch (e) {
                    this.adapter.log.debug(`${this.gateway} notification callback: ${String(e)}`);
                }
                return true;
            }
            case 'gattDisconnected': {
                const m: unknown = obj.message;
                if (!isGattDisconnected(m)) {
                    this.logInvalid(obj);
                    return true;
                }
                const conn = this.gattConnections.get(m.connectionId);
                if (conn) {
                    this.gattConnections.delete(conn.id);
                    conn.dispatchDisconnect(m.reason || 'unknown');
                }
                return true;
            }
            default:
                return false;
        }
    }

    /**
     * Call from your adapter's `stateChange` handler. Watches the gateway's `alive` state:
     * the gateway forgets all subscriptions and GATT connections when it restarts, so
     * subscriptions are sent again as soon as it is back and open connections are
     * reported via `onDisconnect`.
     */
    public handleStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (id !== this.aliveId || !this.watching) {
            return;
        }
        if (this.destroyed) {
            if (state?.val !== true) {
                this.generation++;
            }
            return;
        }
        // `alive` is refreshed periodically (true → true) and deleted (null) when it expires after a crash.
        this.watchEventSeen = true;
        const alive = state?.val === true;
        this.aliveKnown = true;
        if (alive === this.gatewayAlive) {
            return;
        }
        this.gatewayAlive = alive;
        if (alive) {
            if (this.entries.size) {
                this.adapter.log.info(`${this.gateway} started — re-subscribing`);
                this.clearFlushTimer();
                this.queueSubscribe(this.entries.keys(), RESUBSCRIBE_DELAY_MS);
            }
        } else {
            this.generation++;
            for (const cancel of this.pendingRequests) {
                cancel(new Error(`${this.gateway} stopped`));
            }
            this.latestSubscribe.clear();
            this.droppedAt.clear();
            this.adapter.log.warn(`${this.gateway} stopped — waiting for it to come back`);
            this.clearFlushTimer();
            this.pending.clear();
            this.setConnected(false);
            const conns = [...this.gattConnections.values()];
            this.gattConnections.clear();
            for (const conn of conns) {
                conn.dispatchDisconnect('gateway stopped');
            }
        }
    }

    /** Unsubscribe everything, close all GATT connections and stop watching the gateway. Call from onUnload. */
    public destroy(): Promise<void> {
        if (this.destroyed) {
            return Promise.resolve();
        }
        this.destroyed = true;
        this.cancelWatch?.();
        this.clearFlushTimer();
        this.pending.clear();
        for (const cancel of this.pendingRequests) {
            cancel(new Error('BLE gateway client destroyed'));
        }
        // No new adapter timers during unload. The gateway also watches our alive state.
        if (this.gatewayAlive || !this.aliveKnown) {
            this.fireAndForget('unsubscribe', {});
        }
        for (const conn of this.gattConnections.values()) {
            conn.dispatchDisconnect('client destroyed');
        }
        this.gattConnections.clear();
        this.entries.clear();
        this.latestSubscribe.clear();
        this.droppedAt.clear();
        this.setConnected(false);
        if (this.watching) {
            // Do not wait on ioBroker's state API during unload. Registration that completes
            // after unload will unsubscribe itself in ensureWatching().
            void this.stopWatching();
        }
        return Promise.resolve();
    }

    private async stopWatching(): Promise<void> {
        try {
            await this.adapter.unsubscribeForeignStatesAsync(this.aliveId);
        } catch {
            // ignore
        }
    }

    // --- internals ---------------------------------------------------------

    private ensureWatching(): Promise<void> {
        if (this.destroyed) {
            return Promise.resolve();
        }
        this.watching ||= new Promise<void>((resolve, reject) => {
            let timer: ioBroker.Timeout | undefined;
            let retryTimer: ioBroker.Timeout | undefined;
            let finished = false;
            let registered = false;
            let attempts = 0;
            const done = (error?: Error): void => {
                if (!finished) {
                    finished = true;
                    this.adapter.clearTimeout(timer);
                    this.adapter.clearTimeout(retryTimer);
                    this.cancelWatch = undefined;
                    if (error && !this.destroyed) {
                        reject(error);
                    } else {
                        resolve();
                    }
                }
            };
            this.cancelWatch = () => done();
            const attempt = async (): Promise<void> => {
                if (finished || this.destroyed) {
                    return;
                }
                attempts++;
                try {
                    await this.adapter.subscribeForeignStatesAsync(this.aliveId);
                } catch (e) {
                    if (finished || this.destroyed) {
                        return;
                    }
                    this.adapter.log.warn(`${this.gateway} watch registration failed: ${String(e)}`);
                    if (attempts < 3) {
                        retryTimer = this.adapter.setTimeout(() => {
                            void attempt();
                        }, 1000);
                        if (retryTimer !== undefined) {
                            return;
                        }
                    }
                    done(new Error(`${this.gateway} alive watch registration failed`));
                    return;
                }
                if (finished || this.destroyed) {
                    // A timed-out registration may eventually complete. Do not retain it.
                    await this.stopWatching();
                    return;
                }
                registered = true;
                try {
                    const state = await this.adapter.getForeignStateAsync(this.aliveId);
                    if (!finished && !this.destroyed && !this.watchEventSeen) {
                        this.gatewayAlive = state?.val === true;
                    }
                } catch (e) {
                    this.adapter.log.warn(`${this.gateway} alive state read failed: ${String(e)}`);
                } finally {
                    if (!this.destroyed) {
                        this.aliveKnown = true;
                    }
                    done();
                }
            };
            try {
                timer = this.adapter.setTimeout(() => {
                    // A registered watch can still report subsequent alive events. If it was
                    // never registered, fail initialization rather than permanently misreporting.
                    this.adapter.log.warn(`${this.gateway} alive watch timed out`);
                    done(registered ? undefined : new Error(`${this.gateway} alive watch registration timed out`));
                }, WATCH_TIMEOUT_MS);
                if (timer === undefined) {
                    done(new Error('BLE gateway client timer unavailable'));
                    return;
                }
                void attempt();
            } catch (e) {
                done(e instanceof Error ? e : new Error(String(e)));
            }
        });
        return this.watching;
    }

    private setConnected(connected: boolean): void {
        if (connected !== this.connected) {
            this.connected = connected;
            try {
                this.onConnectionChange?.(connected);
            } catch (e) {
                this.adapter.log.debug(`${this.gateway} connection callback: ${String(e)}`);
            }
        }
    }

    private clearFlushTimer(): void {
        if (this.flushTimer) {
            this.adapter.clearTimeout(this.flushTimer);
            this.flushTimer = undefined;
        }
    }

    /** Send the given subscriptions after `delayMs` (joins an already scheduled send). */
    private queueSubscribe(ids: Iterable<string>, delayMs: number): void {
        for (const id of ids) {
            this.pending.add(id);
        }
        if (this.flushTimer || this.destroyed) {
            return;
        }
        this.flushTimer = this.adapter.setTimeout(() => {
            this.flushTimer = undefined;
            if (!this.gatewayAlive || this.destroyed) {
                return;
            }
            const ids = [...this.pending];
            this.pending.clear();
            for (const id of ids) {
                void this.sendSubscribe(id);
            }
        }, delayMs);
    }

    private async sendSubscribe(subscriptionId: string): Promise<void> {
        const entry = this.entries.get(subscriptionId);
        if (!entry || this.destroyed || !this.gatewayAlive) {
            return;
        }
        const generation = this.generation;
        const request = ++this.subscribeRequests;
        this.latestSubscribe.set(subscriptionId, request);
        let error: unknown = null;
        try {
            await this.request(
                'subscribe',
                { subscriptionId, filter: entry.filter, minIntervalMs: entry.minIntervalMs },
                SUBSCRIBE_TIMEOUT_MS,
                res => {
                    if (generation === this.generation && isObject(res) && !res.error &&
                        !this.entries.has(subscriptionId)) {
                        this.fireAndForget('unsubscribe', { subscriptionId });
                    }
                },
            );
        } catch (e) {
            error = e;
        }
        const newest = this.latestSubscribe.get(subscriptionId) === request;
        if (newest) {
            this.latestSubscribe.delete(subscriptionId);
        }
        if (generation !== this.generation) {
            return;
        }
        if (this.destroyed || this.entries.get(subscriptionId) !== entry) {
            // The gateway may register a subscription after the unsubscribe for it arrived
            if (!error && !this.entries.has(subscriptionId) && this.gatewayAlive) {
                if (this.destroyed) {
                    this.fireAndForget('unsubscribe', { subscriptionId });
                } else {
                    await this.drop(subscriptionId);
                }
            }
            return; // unsubscribed or replaced meanwhile
        }
        if (!newest) {
            return; // a newer subscribe for this id reports for both
        }
        if (!error) {
            this.setConnected(true);
            return;
        }
        this.setConnected(false);
        if (!this.gatewayAlive) {
            return; // the gateway stopped meanwhile — sent again when it is back
        }
        if (error instanceof BleGatewayTimeoutError) {
            // The gateway may still be starting up — try again.
            this.adapter.log.warn(`${this.gateway} did not answer subscribe '${subscriptionId}' — retrying`);
            this.queueSubscribe([subscriptionId], RETRY_DELAY_MS);
        } else {
            this.adapter.log.warn(`${this.gateway} subscribe '${subscriptionId}' failed: ${(error as Error).message}`);
        }
    }

    /** Tells the gateway to drop a subscription this client removed. */
    private async drop(subscriptionId: string): Promise<void> {
        this.markDropped(subscriptionId);
        await this.send('unsubscribe', { subscriptionId });
    }

    private markDropped(subscriptionId: string): void {
        const now = performance.now();
        for (const [id, at] of this.droppedAt) {
            if (now - at < REPEAT_UNSUBSCRIBE_MS) {
                break; // in order of time
            }
            this.droppedAt.delete(id);
        }
        this.droppedAt.delete(subscriptionId);
        this.droppedAt.set(subscriptionId, now);
    }

    private droppedRecently(subscriptionId: string): boolean {
        const at = this.droppedAt.get(subscriptionId);
        return at !== undefined && performance.now() - at < REPEAT_UNSUBSCRIBE_MS;
    }

    private logInvalid(obj: ioBroker.Message): void {
        this.adapter.log.debug(`${this.gateway} sent an invalid ${obj.command}`);
    }

    // Fire a command and wait for the answer, but never hang (gateway may be down).
    private async send(command: string, message: unknown): Promise<void> {
        try {
            await this.request(command, message, 5000);
        } catch (e) {
            this.adapter.log.debug(`${this.gateway} ${command}: ${(e as Error).message}`);
        }
    }

    private decode(raw: RawPacket): BleGatewayPacket {
        const out: BleGatewayPacket = {
            subscriptionId: raw.subscriptionId,
            address: raw.address,
            addressType: raw.addressType,
            rssi: raw.rssi,
            ts: raw.ts,
            radio: raw.radio,
            connectable: raw.connectable,
            localName: raw.localName,
            txPowerLevel: raw.txPowerLevel,
            serviceUuids: raw.serviceUuids,
        };
        if (raw.manufacturerData) {
            out.manufacturerData = Buffer.from(raw.manufacturerData, 'hex');
        }
        if (raw.receivers) {
            out.receivers = raw.receivers;
        }
        if (raw.serviceData) {
            out.serviceData = raw.serviceData.map(sd => ({ uuid: sd.uuid, data: Buffer.from(sd.data, 'hex') }));
        }
        return out;
    }
}
