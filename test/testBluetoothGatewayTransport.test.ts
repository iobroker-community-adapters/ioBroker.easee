"use strict";

export {};

import { execFileSync } from "node:child_process";
import { expect } from "chai";
import sinon from "sinon";
import { afterEach, describe, it } from "mocha";
import { BleGatewayClient } from "../src/lib/ble-gateway-client.ts";
import {
  BLE_GATEWAY_BINDING,
  BleGatewayBluetoothScanner,
  DEFAULT_BLE_GATEWAY_INSTANCE,
  isBleGatewayBinding,
  resolveBleGatewayCharacteristics,
  resolveBleGatewayInstance,
} from "../src/lib/ble-gateway-bluetooth-transport.ts";
import {
  BLUETOOTH_CHARACTERISTICS,
  BLUETOOTH_SERVICE_UUID,
} from "../src/lib/bluetooth-protocol.ts";
import type { BluetoothChannel } from "../src/lib/bluetooth-protocol.ts";
import type {
  BluetoothAdvertisementReport,
  BluetoothCandidate,
  BluetoothLink,
  BluetoothTimerApi,
} from "../src/lib/bluetooth-transport.ts";
import { resolveNobleBinding } from "../src/lib/noble-bluetooth-transport.ts";

const GATEWAY = "ble-gateway.0";
const ALIVE_ID = `system.adapter.${GATEWAY}.alive`;
// ble-gateway reports UUIDs like Noble: lowercase hex without dashes.
const SERVICE = BLUETOOTH_SERVICE_UUID.replace(/-/g, "");
const EASEE_MANUFACTURER_DATA = "2e0c0102"; // company ID 3118, little endian
const NO_ANSWER = Symbol("no answer");

const testTimers: BluetoothTimerApi = {
  setTimeout: (callback, timeoutMs) =>
    setTimeout(callback, timeoutMs) as unknown as ioBroker.Timeout,
  clearTimeout: (timer) => {
    if (timer) {
      clearTimeout(timer);
    }
  },
};

// Returns the gateway's answer (or a promise of it), or NO_ANSWER.
type GatewayHandler = (message: Record<string, unknown>) => unknown;

interface SentCommand {
  readonly instance: string;
  readonly command: string;
  readonly message: Record<string, unknown>;
}

/** The adapter side the client helper talks to, answering like ble-gateway. */
class FakeGatewayAdapter {
  alive = true;
  readonly sent: SentCommand[] = [];
  readonly handlers = new Map<string, GatewayHandler>();
  readonly log = {
    debug: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub(),
  };
  readonly subscribeForeignStatesAsync = sinon.stub().resolves();
  readonly unsubscribeForeignStatesAsync = sinon.stub().resolves();

  getForeignStateAsync(): Promise<{ val: unknown }> {
    return Promise.resolve({ val: this.alive });
  }

  sendTo(
    instance: string,
    command: string,
    message: unknown,
    callback?: (result: unknown) => void,
  ): void {
    const payload = (message ?? {}) as Record<string, unknown>;
    this.sent.push({ instance, command, message: payload });
    const handler = this.handlers.get(command);
    const answer = handler ? handler(payload) : {};
    if (answer === NO_ANSWER) {
      return;
    }
    void Promise.resolve(answer).then((result) => callback?.(result));
  }

  commands(command: string): Record<string, unknown>[] {
    return this.sent
      .filter((sent) => sent.command === command)
      .map((sent) => sent.message);
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 2000,
): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function expectRejected(
  promise: Promise<unknown>,
  message: string,
): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).to.be.instanceOf(Error);
    expect((error as Error).message).to.contain(message);
    return error as Error;
  }
  throw new Error(`Expected rejection containing "${message}"`);
}

function easeeCharacteristics(
  overrides: Partial<Record<BluetoothChannel, string[]>> = {},
  omit: BluetoothChannel[] = [],
): { serviceUuid: string; uuid: string; properties: string[] }[] {
  const defaults: Record<BluetoothChannel, string[]> = {
    hello: ["write", "notify"],
    command: ["writeWithoutResponse", "notify"],
    config: ["write", "writeWithoutResponse", "notify"],
    state: ["write", "indicate"],
  };
  return (Object.keys(BLUETOOTH_CHARACTERISTICS) as BluetoothChannel[])
    .filter((channel) => !omit.includes(channel))
    .map((channel) => ({
      serviceUuid: SERVICE,
      uuid: BLUETOOTH_CHARACTERISTICS[channel].replace(/-/g, ""),
      properties: overrides[channel] ?? defaults[channel],
    }))
    .concat([
      // Standard services the gateway reports too.
      { serviceUuid: "1800", uuid: "2a00", properties: ["read"] },
    ]);
}

interface Harness {
  readonly gateway: FakeGatewayAdapter;
  readonly client: BleGatewayClient;
  readonly scanner: BleGatewayBluetoothScanner;
}

const scanners: BleGatewayBluetoothScanner[] = [];

async function createHarness(alive = true): Promise<Harness> {
  const gateway = new FakeGatewayAdapter();
  gateway.alive = alive;
  const client = new BleGatewayClient(gateway, GATEWAY);
  const scanner = new BleGatewayBluetoothScanner(
    client,
    gateway,
    GATEWAY,
    testTimers,
    undefined,
    { connectRetryDelayMs: 1 },
  );
  scanners.push(scanner);
  await scanner.init();
  return { gateway, client, scanner };
}

function pushPacket(
  { client }: Harness,
  subscriptionId: unknown,
  packet: {
    address: string;
    localName?: string;
    serviceUuids?: string[];
    manufacturerData?: string;
    connectable?: boolean;
  },
): void {
  client.handleMessage({
    command: "blePacket",
    message: {
      subscriptionId,
      addressType: "public",
      rssi: -60,
      ts: Date.now(),
      connectable: true,
      ...packet,
    },
  } as unknown as ioBroker.Message);
}

/** Runs a discovery in which the gateway reports one Easee charger. */
async function discoverCharger(
  harness: Harness,
  address = "AA:BB:CC:DD:EE:01",
  name = "EH123456",
): Promise<BluetoothCandidate> {
  const subscribesBefore = harness.gateway.commands("subscribe").length;
  const discovery = harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 60, {
    fallbackLocalName: name,
  });
  await waitFor(
    () => harness.gateway.commands("subscribe").length >= subscribesBefore + 2,
    "the discovery subscriptions",
  );
  const [serviceSubscription] = harness.gateway
    .commands("subscribe")
    .slice(subscribesBefore);
  pushPacket(harness, serviceSubscription.subscriptionId, {
    address,
    localName: name,
    serviceUuids: [SERVICE],
  });
  const candidates = await discovery;
  expect(candidates).to.have.length(1);
  return candidates[0];
}

function answerGattConnect(
  gateway: FakeGatewayAdapter,
  connectionId = "c1",
  characteristics = easeeCharacteristics(),
): void {
  gateway.handlers.set("gattConnect", (message) => ({
    connectionId,
    address: message.address,
    characteristics,
  }));
}

async function connectCharger(
  harness: Harness,
  connectionId = "c1",
): Promise<BluetoothLink> {
  const candidate = await discoverCharger(harness);
  answerGattConnect(harness.gateway, connectionId);
  return harness.scanner.connect(candidate);
}

describe("ble-gateway Bluetooth transport", () => {
  afterEach(async () => {
    sinon.restore();
    await Promise.all(
      scanners
        .splice(0)
        .map((scanner) => scanner.close().catch(() => undefined)),
    );
  });

  describe("configuration", () => {
    it("selects the gateway only when it is configured explicitly", () => {
      expect(BLE_GATEWAY_BINDING).to.equal("gateway");
      expect(isBleGatewayBinding("gateway")).to.equal(true);
      expect(isBleGatewayBinding(" Gateway ")).to.equal(true);
      for (const value of ["auto", "", "dbus", "hci", undefined, null, 1]) {
        expect(isBleGatewayBinding(value)).to.equal(false);
      }
      // "auto" keeps resolving to a Noble binding on every platform.
      for (const platform of ["linux", "darwin", "win32", "freebsd"] as const) {
        for (const configured of [undefined, "auto", "gateway"]) {
          expect(resolveNobleBinding(platform, configured)).not.to.equal(
            "gateway",
          );
        }
      }
    });

    it("resolves the configured gateway instance", () => {
      expect(DEFAULT_BLE_GATEWAY_INSTANCE).to.equal("ble-gateway.0");
      expect(resolveBleGatewayInstance(undefined)).to.equal("ble-gateway.0");
      expect(resolveBleGatewayInstance("  ")).to.equal("ble-gateway.0");
      expect(resolveBleGatewayInstance("ble-gateway.2")).to.equal(
        "ble-gateway.2",
      );
      expect(
        resolveBleGatewayInstance("system.adapter.ble-gateway.1"),
      ).to.equal("ble-gateway.1");
      expect(() => resolveBleGatewayInstance("wattcycle.0")).to.throw(
        "Invalid ble-gateway instance",
      );
    });

    it("loads neither Noble nor dbus-next for the gateway transport", function () {
      this.timeout(30000);
      // A fresh process: other test files load Noble into this one.
      const script = [
        'require("./src/lib/ble-gateway-bluetooth-transport.ts");',
        'require("./src/lib/ble-gateway-client.ts");',
        'require("./src/lib/noble-bluetooth-transport.ts");',
        'require("./src/lib/bluetooth-client.ts");',
        "const loaded = Object.keys(require.cache).filter((file) =>",
        "  /[\\\\/]node_modules[\\\\/](@stoprocent[\\\\/]noble|dbus-next)[\\\\/]/.test(file));",
        "process.stdout.write(JSON.stringify(loaded));",
      ].join("\n");
      const output = execFileSync(
        process.execPath,
        ["--require", "@alcalzone/esbuild-register/register", "-e", script],
        { cwd: process.cwd(), encoding: "utf8" },
      );
      expect(JSON.parse(output)).to.deep.equal([]);
    });
  });

  describe("gateway state", () => {
    it("maps the gateway's alive state to the Bluetooth adapter state", async () => {
      const gateway = new FakeGatewayAdapter();
      gateway.alive = false;
      const scanner = new BleGatewayBluetoothScanner(
        new BleGatewayClient(gateway, GATEWAY),
        gateway,
        GATEWAY,
        testTimers,
      );
      scanners.push(scanner);
      expect(scanner.getAdapterState()).to.equal("unknown");
      const listener = sinon.stub();
      scanner.onAdapterStateChange(listener);

      await scanner.init();
      expect(gateway.subscribeForeignStatesAsync.calledWith(ALIVE_ID)).to.equal(
        true,
      );
      expect(scanner.getAdapterState()).to.equal("poweredOff");
      expect(scanner.isGatewayRunning()).to.equal(false);
      expect(listener.calledOnceWithExactly("poweredOff")).to.equal(true);

      expect(
        scanner.handleStateChange("system.adapter.other.0.alive", {
          val: true,
        } as ioBroker.State),
      ).to.equal(false);
      expect(
        scanner.handleStateChange(ALIVE_ID, { val: true } as ioBroker.State),
      ).to.equal(true);
      expect(scanner.getAdapterState()).to.equal("poweredOn");
      // The periodic refresh (true → true) is no change.
      scanner.handleStateChange(ALIVE_ID, { val: true } as ioBroker.State);
      // An expired alive state is deleted.
      scanner.handleStateChange(ALIVE_ID, null);
      expect(scanner.getAdapterState()).to.equal("poweredOff");
      expect(listener.args.map(([state]) => state)).to.deep.equal([
        "poweredOff",
        "poweredOn",
        "poweredOff",
      ]);
      expect(scanner.getBinding()).to.equal("gateway");
      expect(scanner.getGatewayInstance()).to.equal(GATEWAY);
    });
  });

  describe("discovery", () => {
    it("subscribes to Easee advertisements and matches them like the Noble transport", async () => {
      const harness = await createHarness();
      const reports: BluetoothAdvertisementReport[] = [];
      const discovery = harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 80, {
        fallbackLocalName: "EH123456",
        onAdvertisement: (report) => reports.push(report),
      });
      await waitFor(
        () => harness.gateway.commands("subscribe").length === 2,
        "two subscriptions",
      );
      const subscribes = harness.gateway.commands("subscribe");
      expect(subscribes.map((message) => message.filter)).to.deep.equal([
        { serviceUuids: [BLUETOOTH_SERVICE_UUID] },
        { namePrefixes: ["EH123456"] },
      ]);
      expect(subscribes.map((message) => message.minIntervalMs)).to.deep.equal([
        1000, 1000,
      ]);
      expect(
        harness.gateway.sent.every((sent) => sent.instance === GATEWAY),
      ).to.equal(true);
      const [byService, byName] = subscribes.map(
        (message) => message.subscriptionId,
      );

      pushPacket(harness, byService, {
        address: "AA:BB:CC:DD:EE:01",
        serviceUuids: [SERVICE],
      });
      // The name filter is a prefix filter; only the exact name is a charger.
      pushPacket(harness, byName, {
        address: "AA:BB:CC:DD:EE:02",
        localName: "EH1234567",
      });
      pushPacket(harness, byName, {
        address: "AA:BB:CC:DD:EE:03",
        localName: "EH123456",
        connectable: false,
      });
      const candidates = await discovery;

      expect(candidates).to.deep.equal([
        { id: "aa:bb:cc:dd:ee:01", connectable: true },
        { id: "aa:bb:cc:dd:ee:03", name: "EH123456", connectable: false },
      ]);
      expect(reports).to.have.length(3);
      expect(reports[0]).to.deep.equal({
        serviceUuids: [SERVICE],
        connectable: true,
        easeeManufacturerMatch: false,
      });
      await waitFor(
        () => harness.gateway.commands("unsubscribe").length === 2,
        "the discovery unsubscriptions",
      );
      expect(
        harness.gateway
          .commands("unsubscribe")
          .map((message) => message.subscriptionId),
      ).to.deep.equal([byService, byName]);
      // A packet after the discovery reaches nobody.
      pushPacket(harness, byService, {
        address: "AA:BB:CC:DD:EE:04",
        serviceUuids: [SERVICE],
      });
      expect(reports).to.have.length(3);
    });

    it("adds the Easee manufacturer ID for the manual search", async () => {
      const harness = await createHarness();
      const reports: BluetoothAdvertisementReport[] = [];
      const discovery = harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 80, {
        scanWithoutServiceFilter: true,
        onAdvertisement: (report) => reports.push(report),
      });
      await waitFor(
        () => harness.gateway.commands("subscribe").length === 2,
        "two subscriptions",
      );
      const subscribes = harness.gateway.commands("subscribe");
      expect(subscribes.map((message) => message.filter)).to.deep.equal([
        { serviceUuids: [BLUETOOTH_SERVICE_UUID] },
        { manufacturerId: 3118 },
      ]);
      pushPacket(harness, subscribes[1].subscriptionId, {
        address: "AA:BB:CC:DD:EE:05",
        localName: "Easee",
        manufacturerData: EASEE_MANUFACTURER_DATA,
      });
      pushPacket(harness, subscribes[1].subscriptionId, {
        address: "AA:BB:CC:DD:EE:06",
        manufacturerData: "4c000215",
      });
      const candidates = await discovery;
      expect(candidates.map((candidate) => candidate.id)).to.deep.equal([
        "aa:bb:cc:dd:ee:05",
      ]);
      expect(
        reports.map((report) => report.easeeManufacturerMatch),
      ).to.deep.equal([true, false]);
    });

    it("collects advertisements before the gateway answers the subscription", async () => {
      const harness = await createHarness();
      // E.g. the gateway still waits for its controller to power on.
      const answer = deferred<unknown>();
      harness.gateway.handlers.set("subscribe", () => answer.promise);
      const discovery = harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 60);
      await waitFor(
        () => harness.gateway.commands("subscribe").length === 1,
        "the subscription",
      );
      pushPacket(
        harness,
        harness.gateway.commands("subscribe")[0].subscriptionId,
        {
          address: "AA:BB:CC:DD:EE:07",
          serviceUuids: [SERVICE],
        },
      );

      const candidates = await discovery;

      expect(candidates.map((candidate) => candidate.id)).to.deep.equal([
        "aa:bb:cc:dd:ee:07",
      ]);
      answer.resolve({});
    });

    it("fails when the gateway does not run during the discovery window", async () => {
      const harness = await createHarness(false);
      await expectRejected(
        harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 40),
        `${GATEWAY} is not running`,
      );
      expect(harness.gateway.commands("subscribe")).to.deep.equal([]);
    });

    it("starts once the gateway runs within the discovery window", async () => {
      const harness = await createHarness(false);
      const discovery = harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 400);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(harness.gateway.commands("subscribe")).to.deep.equal([]);
      harness.gateway.alive = true;
      harness.scanner.handleStateChange(ALIVE_ID, {
        val: true,
      } as ioBroker.State);
      await waitFor(
        () => harness.gateway.commands("subscribe").length === 1,
        "the subscription",
      );
      expect(await discovery).to.deep.equal([]);
    });

    it("allows one discovery at a time and cancels it on close", async () => {
      const harness = await createHarness();
      const discovery = harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 60000);
      await expectRejected(
        harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 100),
        "already in progress",
      );
      await waitFor(
        () => harness.gateway.commands("subscribe").length === 1,
        "the subscription",
      );
      const startedAt = Date.now();
      await harness.scanner.close();
      expect(Date.now() - startedAt).to.be.below(1000);
      await expectRejected(discovery, "cancelled");
      expect(harness.gateway.commands("unsubscribe")).to.have.length(1);
      await expectRejected(
        harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 100),
        "closed",
      );
    });
  });

  describe("connect", () => {
    it("opens a GATT connection through the gateway", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      expect(candidate).to.deep.equal({
        id: "aa:bb:cc:dd:ee:01",
        name: "EH123456",
        connectable: true,
      });
      answerGattConnect(harness.gateway);

      const link = await harness.scanner.connect(candidate);

      expect(harness.gateway.commands("gattConnect")).to.deep.equal([
        {
          address: "aa:bb:cc:dd:ee:01",
          discoverTimeoutMs: 15000,
          connectTimeoutMs: 15000,
          // the HELLO in one write, as on the Raw HCI binding
          mtu: 333,
        },
      ]);
      expect(link).not.to.have.property("pair");
    });

    it("refuses candidates that are not from its discovery", async () => {
      const harness = await createHarness();
      await expectRejected(
        harness.scanner.connect({ id: "aa:bb:cc:dd:ee:99" }),
        "not from this scanner's discovery",
      );
      expect(harness.gateway.commands("gattConnect")).to.deep.equal([]);
    });

    it("rejects a device without exactly the four Easee characteristics", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      answerGattConnect(
        harness.gateway,
        "c1",
        easeeCharacteristics({}, ["state"]),
      );

      await expectRejected(
        harness.scanner.connect(candidate),
        `Expected exactly one BLE characteristic ${BLUETOOTH_CHARACTERISTICS.state}; found 0`,
      );
      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "c1" },
      ]);
      expect(() =>
        resolveBleGatewayCharacteristics([
          { serviceUuid: "1800", uuid: "2a00", properties: ["read"] },
        ]),
      ).to.throw(`BLE service ${BLUETOOTH_SERVICE_UUID}`);
    });

    it("retries once when the controller drops the link while it is set up", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      let attempts = 0;
      harness.gateway.handlers.set("gattConnect", (message) => {
        attempts++;
        return attempts === 1
          ? { error: "Connection Failed to be Established" }
          : {
              connectionId: "c2",
              address: message.address,
              characteristics: easeeCharacteristics(),
            };
      });

      await harness.scanner.connect(candidate);

      expect(harness.gateway.commands("gattConnect")).to.have.length(2);
    });

    it("does not retry other connect errors", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      harness.gateway.handlers.set("gattConnect", () => ({
        error: "Device aa:bb:cc:dd:ee:01 not found",
      }));

      await expectRejected(harness.scanner.connect(candidate), "not found");
      expect(harness.gateway.commands("gattConnect")).to.have.length(1);
    });

    it("runs one gattConnect at a time", async () => {
      const harness = await createHarness();
      const first = await discoverCharger(harness);
      const answers: Deferred<unknown>[] = [];
      harness.gateway.handlers.set("gattConnect", () => {
        const answer = deferred<unknown>();
        answers.push(answer);
        return answer.promise;
      });

      const firstLink = harness.scanner.connect(first);
      const secondLink = harness.scanner.connect(first);
      await waitFor(() => answers.length === 1, "the first gattConnect");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(answers).to.have.length(1);

      answers[0].resolve({ error: "Device not found" });
      await expectRejected(firstLink, "Device not found");
      await waitFor(() => answers.length === 2, "the second gattConnect");
      answers[1].resolve({
        connectionId: "c3",
        address: "aa:bb:cc:dd:ee:01",
        characteristics: easeeCharacteristics(),
      });
      await secondLink;
    });

    it("refuses to connect while the gateway does not run", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      harness.scanner.handleStateChange(ALIVE_ID, null);

      await expectRejected(
        harness.scanner.connect(candidate),
        `${GATEWAY} is not running`,
      );
      expect(harness.gateway.commands("gattConnect")).to.deep.equal([]);
    });
  });

  describe("link", () => {
    it("subscribes, receives notifications and writes with or without response", async () => {
      const harness = await createHarness();
      const link = await connectCharger(harness);
      const hello = sinon.stub();
      const command = sinon.stub();

      await link.subscribe("hello", hello);
      await link.subscribe("command", command);
      await link.subscribe("state", sinon.stub()); // indicate only

      expect(harness.gateway.commands("gattSubscribe")).to.deep.equal([
        {
          connectionId: "c1",
          characteristic: BLUETOOTH_CHARACTERISTICS.hello.replace(/-/g, ""),
          service: SERVICE,
        },
        {
          connectionId: "c1",
          characteristic: BLUETOOTH_CHARACTERISTICS.command.replace(/-/g, ""),
          service: SERVICE,
        },
        {
          connectionId: "c1",
          characteristic: BLUETOOTH_CHARACTERISTICS.state.replace(/-/g, ""),
          service: SERVICE,
        },
      ]);
      harness.client.handleMessage({
        command: "gattNotify",
        message: {
          connectionId: "c1",
          service: SERVICE,
          characteristic: BLUETOOTH_CHARACTERISTICS.hello.replace(/-/g, ""),
          data: "a1b2",
        },
      } as unknown as ioBroker.Message);
      expect(hello.calledOnce).to.equal(true);
      expect(hello.firstCall.args[0]).to.deep.equal(Buffer.from("a1b2", "hex"));
      expect(command.called).to.equal(false);

      // The 330-byte HELLO is one write request, as on the Noble transport.
      await link.write("hello", Buffer.alloc(330, 1));
      await link.write("command", Buffer.from("0102", "hex"));
      await link.write("config", Buffer.from("03", "hex"));
      const writes = harness.gateway.commands("gattWrite");
      expect(
        writes.map((message) => [
          message.characteristic,
          message.withoutResponse,
          (message.data as string).length / 2,
        ]),
      ).to.deep.equal([
        [BLUETOOTH_CHARACTERISTICS.hello.replace(/-/g, ""), false, 330],
        [BLUETOOTH_CHARACTERISTICS.command.replace(/-/g, ""), true, 2],
        [BLUETOOTH_CHARACTERISTICS.config.replace(/-/g, ""), false, 1],
      ]);
      expect(writes[1]).to.include({ connectionId: "c1", service: SERVICE });
    });

    it("refuses channels without notifications or writes", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      answerGattConnect(
        harness.gateway,
        "c1",
        easeeCharacteristics({ hello: ["read"] }),
      );
      const link = await harness.scanner.connect(candidate);

      await expectRejected(
        link.subscribe("hello", sinon.stub()),
        "does not support notifications",
      );
      await expectRejected(
        link.write("hello", Buffer.from("00", "hex")),
        "does not support writes",
      );
      expect(harness.gateway.commands("gattSubscribe")).to.deep.equal([]);
      expect(harness.gateway.commands("gattWrite")).to.deep.equal([]);
    });

    it("explains a notification subscription the gateway could not enable", async () => {
      const harness = await createHarness();
      const link = await connectCharger(harness);
      harness.gateway.handlers.set("gattSubscribe", () => ({
        error: "Timeout: subscribe",
      }));
      const listener = sinon.stub();

      const error = await expectRejected(
        link.subscribe("state", listener),
        "Timeout: subscribe",
      );
      expect(error.message).to.contain("CCCD");

      harness.client.handleMessage({
        command: "gattNotify",
        message: {
          connectionId: "c1",
          service: SERVICE,
          characteristic: BLUETOOTH_CHARACTERISTICS.state.replace(/-/g, ""),
          data: "01",
        },
      } as unknown as ioBroker.Message);
      expect(listener.called).to.equal(false);
    });

    it("listens without a CCCD when the gateway reports none", async () => {
      const harness = await createHarness();
      const link = await connectCharger(harness);
      const characteristic = BLUETOOTH_CHARACTERISTICS.state.replace(/-/g, "");
      harness.gateway.handlers.set("gattSubscribe", (message) =>
        message.passive
          ? { ok: true }
          : {
              error: `ATT error 0x0a (attribute not found) on ${characteristic}`,
            },
      );
      const listener = sinon.stub();

      await link.subscribe("state", listener);

      expect(harness.gateway.commands("gattSubscribe")).to.deep.equal([
        { connectionId: "c1", characteristic, service: SERVICE },
        { connectionId: "c1", characteristic, service: SERVICE, passive: true },
      ]);
      harness.client.handleMessage({
        command: "gattNotify",
        message: {
          connectionId: "c1",
          service: SERVICE,
          characteristic,
          data: "01",
        },
      } as unknown as ioBroker.Message);
      expect(listener.calledOnce).to.equal(true);
    });

    it("propagates gateway write errors", async () => {
      const harness = await createHarness();
      const link = await connectCharger(harness);
      harness.gateway.handlers.set("gattWrite", () => ({
        error: "Timeout: write",
      }));

      await expectRejected(
        link.write("hello", Buffer.from("00", "hex")),
        "Timeout: write",
      );
    });

    it("reports a link the gateway lost as disconnected", async () => {
      const harness = await createHarness();
      const link = await connectCharger(harness);
      const onDisconnect = sinon.stub();
      link.onDisconnect(onDisconnect);

      harness.client.handleMessage({
        command: "gattDisconnected",
        message: { connectionId: "c1", reason: "19" },
      } as unknown as ioBroker.Message);

      expect(onDisconnect.calledOnce).to.equal(true);
      const late = sinon.stub();
      link.onDisconnect(late);
      expect(late.calledOnce).to.equal(true);
      await expectRejected(
        link.write("hello", Buffer.from("00", "hex")),
        "disconnected",
      );
      // Disconnecting a lost link asks the gateway nothing more.
      await link.disconnect();
      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([]);
      expect(onDisconnect.calledOnce).to.equal(true);
    });

    it("reports open links as disconnected when the gateway stops", async () => {
      const harness = await createHarness();
      const link = await connectCharger(harness);
      const onDisconnect = sinon.stub();
      link.onDisconnect(onDisconnect);

      // Both the client helper and the scanner get every stateChange.
      harness.client.handleStateChange(ALIVE_ID, null);
      harness.scanner.handleStateChange(ALIVE_ID, null);

      expect(onDisconnect.calledOnce).to.equal(true);
      expect(harness.scanner.getAdapterState()).to.equal("poweredOff");
    });

    it("disconnects once through the gateway", async () => {
      const harness = await createHarness();
      const link = await connectCharger(harness);
      const onDisconnect = sinon.stub();
      link.onDisconnect(onDisconnect);

      await Promise.all([link.disconnect(), link.disconnect()]);
      await link.disconnect();

      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "c1" },
      ]);
      // A requested disconnect is not reported as a lost link.
      expect(onDisconnect.called).to.equal(false);
    });
  });

  describe("close", () => {
    it("disconnects open links", async () => {
      const harness = await createHarness();
      await connectCharger(harness);

      await harness.scanner.close();
      await harness.scanner.close();

      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "c1" },
      ]);
    });

    it("stays bounded when the gateway does not answer", async () => {
      const harness = await createHarness();
      await connectCharger(harness);
      harness.gateway.handlers.set("gattDisconnect", () => NO_ANSWER);
      const clock = sinon.useFakeTimers({
        now: Date.now(),
        toFake: ["setTimeout", "clearTimeout", "Date"],
      });

      const closing = harness.scanner.close();
      await clock.tickAsync(10_000);
      await closing;
      clock.restore();
    });

    it("closes a connection that arrives after close", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      const answer = deferred<unknown>();
      harness.gateway.handlers.set("gattConnect", () => answer.promise);

      const connecting = harness.scanner.connect(candidate);
      await waitFor(
        () => harness.gateway.commands("gattConnect").length === 1,
        "the gattConnect",
      );
      await harness.scanner.close();
      await expectRejected(connecting, "closed");

      answer.resolve({
        connectionId: "late",
        address: "aa:bb:cc:dd:ee:01",
        characteristics: easeeCharacteristics(),
      });
      await waitFor(
        () => harness.gateway.commands("gattDisconnect").length === 1,
        "the late disconnect",
      );
      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "late" },
      ]);
    });
  });
});
