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
  readonly timeout?: number;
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

  setTimeout(callback: () => void, timeoutMs: number): ioBroker.Timeout {
    return setTimeout(callback, timeoutMs) as unknown as ioBroker.Timeout;
  }

  clearTimeout(timer: ioBroker.Timeout | undefined): void {
    if (timer) {
      clearTimeout(timer);
    }
  }

  getForeignStateAsync(): Promise<{ val: unknown }> {
    return Promise.resolve({ val: this.alive });
  }

  sendTo(
    instance: string,
    command: string,
    message: unknown,
    callback?: (result: unknown) => void,
    options?: { timeout?: number },
  ): void {
    const payload = (message ?? {}) as Record<string, unknown>;
    this.sent.push({
      instance,
      command,
      message: payload,
      timeout: options?.timeout,
    });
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

async function createHarness(
  alive = true,
  debug?: (message: string) => void,
): Promise<Harness> {
  const gateway = new FakeGatewayAdapter();
  gateway.alive = alive;
  const client = new BleGatewayClient(gateway, GATEWAY);
  const scanner = new BleGatewayBluetoothScanner(
    client,
    GATEWAY,
    testTimers,
    debug ? { debug } : undefined,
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
    radio?: string;
    ts?: number;
  },
): void {
  client.handleMessage({
    from: `system.adapter.${GATEWAY}`,
    command: "blePacket",
    message: {
      subscriptionId,
      addressType: "public",
      rssi: -60,
      ts: Date.now(),
      radio: "local",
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
      harness.client.handleStateChange(ALIVE_ID, {
        val: true,
      } as ioBroker.State);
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

  describe("persistent gateway bonding", () => {
    it("does not request pairing from older or read-only gateways", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      for (const features of [[], ["gattBondingStatus"]]) {
        harness.gateway.handlers.set("getStatus", () => ({ features }));
        expect(await harness.scanner.prepareBonding(candidate, true)).to.equal(
          false,
        );
      }
      expect(harness.gateway.commands("gattBond")).to.deep.equal([]);
      answerGattConnect(harness.gateway);
      const link = await harness.scanner.connect(candidate);
      await link.disconnect();
    });

    it("requests an exact confirmed target and permits bounded temporary pairing only when selected", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      harness.gateway.handlers.set("getStatus", () => ({
        features: ["gattBonding"],
      }));
      harness.gateway.handlers.set("gattBond", () => ({
        ok: true,
        paired: true,
        bonded: true,
        newlyBonded: true,
      }));
      expect(await harness.scanner.prepareBonding(candidate, true)).to.equal(
        true,
      );
      expect(harness.gateway.commands("gattBond")).to.deep.equal([
        {
          address: candidate.id,
          name: candidate.name,
          confirm: true,
          allowTemporaryPairable: true,
        },
      ]);
      expect(
        harness.gateway.sent.find((item) => item.command === "gattBond")
          ?.timeout,
      ).to.be.at.least(150000);
      expect(harness.gateway.commands("gattBondingStatus")).to.deep.equal([]);
      harness.gateway.handlers.set("gattBond", () => ({
        ok: true,
        paired: true,
        bonded: true,
        newlyBonded: false,
      }));
      expect(await harness.scanner.prepareBonding(candidate, false)).to.equal(
        false,
      );
      expect(
        harness.gateway.commands("gattBond")[1].allowTemporaryPairable,
      ).to.equal(false);
    });

    it("never pairs name-only or remotely received advertisements", async () => {
      const harness = await createHarness();
      harness.gateway.handlers.set("getStatus", () => ({
        features: ["gattBonding"],
      }));
      const discovery = harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 80, {
        fallbackLocalName: "EH123456",
        scanWithoutServiceFilter: true,
        requireFreshAdvertisement: true,
      });
      await waitFor(
        () => harness.gateway.commands("subscribe").length === 3,
        "three subscriptions",
      );
      const [service, name] = harness.gateway.commands("subscribe");
      pushPacket(harness, name.subscriptionId, {
        address: "AA:BB:CC:DD:EE:01",
        localName: "EH123456",
      });
      pushPacket(harness, service.subscriptionId, {
        address: "AA:BB:CC:DD:EE:02",
        localName: "EH123456",
        serviceUuids: [SERVICE],
        radio: "remote-1",
      });
      const candidates = await discovery;
      expect(candidates).to.have.length(2);
      for (const candidate of candidates) {
        expect(await harness.scanner.prepareBonding(candidate, true)).to.equal(
          false,
        );
      }
      expect(harness.gateway.commands("gattBond")).to.deep.equal([]);
    });

    it("uses local reception time for bonding even when the gateway clock differs", async () => {
      for (const offset of [-10000, 2000]) {
        const harness = await createHarness();
        harness.gateway.handlers.set("getStatus", () => ({
          features: ["gattBonding"],
        }));
        harness.gateway.handlers.set("gattBond", () => ({
          ok: true,
          paired: true,
          bonded: true,
          newlyBonded: true,
        }));
        const discovery = harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 80, {
          requireFreshAdvertisement: true,
        });
        await waitFor(
          () => harness.gateway.commands("subscribe").length === 1,
          "subscription",
        );
        const [service] = harness.gateway.commands("subscribe");
        pushPacket(harness, service.subscriptionId, {
          address: "AA:BB:CC:DD:EE:01",
          localName: "EH123456",
          serviceUuids: [SERVICE],
          ts: Date.now() + offset,
        });
        const candidates = await discovery;
        expect(candidates).to.have.length(1);
        expect(
          await harness.scanner.prepareBonding(candidates[0], true),
        ).to.equal(true);
      }
    });

    it("accepts a fresh local company-ID advertisement without service UUID", async () => {
      const harness = await createHarness();
      harness.gateway.handlers.set("getStatus", () => ({
        features: ["gattBonding"],
      }));
      harness.gateway.handlers.set("gattBond", () => ({
        ok: true,
        paired: true,
        bonded: true,
        newlyBonded: true,
      }));
      const discovery = harness.scanner.discover(BLUETOOTH_SERVICE_UUID, 80, {
        fallbackLocalName: "EH123456",
        scanWithoutServiceFilter: true,
        requireFreshAdvertisement: true,
      });
      await waitFor(
        () => harness.gateway.commands("subscribe").length === 3,
        "three subscriptions",
      );
      const [, , manufacturer] = harness.gateway.commands("subscribe");
      pushPacket(harness, manufacturer.subscriptionId, {
        address: "AA:BB:CC:DD:EE:03",
        localName: "EH123456",
        manufacturerData: EASEE_MANUFACTURER_DATA,
      });
      const [candidate] = await discovery;
      expect(await harness.scanner.prepareBonding(candidate, true)).to.equal(
        true,
      );
    });

    it("retains GATT if the advertised gateway pairing service is unavailable on this host", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      harness.gateway.handlers.set("getStatus", () => ({
        features: ["gattBonding"],
      }));
      harness.gateway.handlers.set("gattBond", () => ({
        error: "BlueZ unavailable",
        code: "BONDING_UNAVAILABLE",
      }));
      expect(await harness.scanner.prepareBonding(candidate, true)).to.equal(
        false,
      );
      answerGattConnect(harness.gateway);
      const link = await harness.scanner.connect(candidate);
      await link.disconnect();
    });

    it("preserves gateway error codes and never claims incomplete pairing", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      harness.gateway.handlers.set("getStatus", () => ({
        features: ["gattBonding"],
      }));
      harness.gateway.handlers.set("gattBond", () => ({
        error: "Local controller busy",
        code: "BONDING_BUSY",
      }));
      expect(await harness.scanner.prepareBonding(candidate, true)).to.equal(
        false,
      );
      answerGattConnect(harness.gateway);
      const link = await harness.scanner.connect(candidate);
      await link.disconnect();
      // The explicit pairing action must still report the busy error.
      const error = await expectRejected(
        harness.scanner.getBondingStatus(candidate, true),
        "busy",
      );
      expect(error).to.have.property("code", "BONDING_BUSY");
      harness.gateway.handlers.set("gattBond", () => ({
        ok: true,
        paired: true,
        bonded: false,
        newlyBonded: false,
      }));
      await expectRejected(
        harness.scanner.prepareBonding(candidate, true),
        "did not complete",
      );
    });
  });

  describe("connect", () => {
    it("opens a GATT connection through the gateway with full discovery", async () => {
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

    it("rejects duplicated vendor characteristics assigned to the wrong service by a legacy gateway", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      const wrongService = easeeCharacteristics().map((characteristic) => ({
        ...characteristic,
        serviceUuid: "1800",
      }));
      answerGattConnect(harness.gateway, "wrong-service", [
        { serviceUuid: SERVICE, uuid: "2a00", properties: ["read"] },
        ...wrongService,
        ...wrongService,
        ...wrongService,
      ]);
      await expectRejected(
        harness.scanner.connect(candidate),
        `Expected exactly one BLE characteristic ${BLUETOOTH_CHARACTERISTICS.hello}; found 0`,
      );
      expect(harness.gateway.commands("gattSubscribe")).to.deep.equal([]);
      expect(harness.gateway.commands("gattWrite")).to.deep.equal([]);
      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "wrong-service" },
      ]);
    });

    it("reports a sanitized GATT inventory when the HELLO characteristic is missing", async () => {
      const logs: string[] = [];
      const harness = await createHarness(true, (message) =>
        logs.push(message),
      );
      const candidate = await discoverCharger(harness);
      const inventory = easeeCharacteristics({}, ["hello"]);
      inventory.push({
        serviceUuid: "not-a-uuid-secret",
        uuid: "also-not-a-uuid-secret",
        properties: ["secret-value"],
      });
      answerGattConnect(harness.gateway, "inventory", inventory);
      await expectRejected(
        harness.scanner.connect(candidate),
        `Expected exactly one BLE characteristic ${BLUETOOTH_CHARACTERISTICS.hello}; found 0`,
      );
      const lines = logs.filter((log) =>
        log.includes("stage=gatt.characteristic_inventory"),
      );
      expect(lines).to.have.length(inventory.length);
      expect(
        lines.some(
          (line) =>
            line.includes("service=u-1800") &&
            line.includes("characteristic=u-2a00"),
        ),
      ).to.equal(true);
      expect(
        lines.some(
          (line) =>
            line.includes("service=invalid") &&
            line.includes("characteristic=invalid"),
        ),
      ).to.equal(true);
      expect(lines.join("\n")).not.to.contain("secret");
      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "inventory" },
      ]);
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

    it("closes a too-small MTU link before retrying and uses the new MTU 333 link", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      let attempts = 0;
      harness.gateway.handlers.set("gattConnect", (message) => {
        attempts++;
        if (attempts === 2) {
          expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
            { connectionId: "low" },
          ]);
        }
        return {
          connectionId: attempts === 1 ? "low" : "good",
          address: message.address,
          characteristics: easeeCharacteristics(),
          mtu: attempts === 1 ? 256 : 333,
        };
      });
      const link = await harness.scanner.connect(candidate);
      expect(attempts).to.equal(2);
      expect(harness.gateway.commands("gattWrite")).to.deep.equal([]);
      await link.disconnect();
      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "low" },
        { connectionId: "good" },
      ]);
    });

    it("rejects once the single retry still negotiates an insufficient MTU", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      let attempts = 0;
      harness.gateway.handlers.set("gattConnect", (message) => ({
        connectionId: `low${++attempts}`,
        address: message.address,
        characteristics: easeeCharacteristics(),
        mtu: 256,
      }));
      await expectRejected(
        harness.scanner.connect(candidate),
        "ATT MTU 256; Easee requires 333",
      );
      expect(attempts).to.equal(2);
      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "low1" },
        { connectionId: "low2" },
      ]);
      expect(harness.gateway.commands("gattWrite")).to.deep.equal([]);
    });

    it("distinguishes an explicitly reported MTU 23 from the legacy fallback", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      let attempts = 0;
      harness.gateway.handlers.set("gattConnect", (message) => ({
        connectionId: `link${++attempts}`,
        address: message.address,
        characteristics: easeeCharacteristics(),
        mtu: attempts === 1 ? 23 : 333,
      }));
      const link = await harness.scanner.connect(candidate);
      expect(attempts).to.equal(2);
      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "link1" },
      ]);
      await link.disconnect();
    });

    it("accepts a legacy gateway that does not report MTU without retrying", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      answerGattConnect(harness.gateway, "legacy");
      const link = await harness.scanner.connect(candidate);
      expect(harness.gateway.commands("gattConnect")).to.have.length(1);
      await link.disconnect();
    });

    it("uses one retry budget for transient HCI errors and low MTU combined", async () => {
      const harness = await createHarness();
      const candidate = await discoverCharger(harness);
      let attempts = 0;
      harness.gateway.handlers.set("gattConnect", (message) => {
        attempts++;
        return attempts === 1
          ? { error: "Connection Failed to be Established" }
          : {
              connectionId: "low",
              address: message.address,
              characteristics: easeeCharacteristics(),
              mtu: 256,
            };
      });
      await expectRejected(
        harness.scanner.connect(candidate),
        "ATT MTU 256; Easee requires 333",
      );
      expect(attempts).to.equal(2);
      expect(harness.gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "low" },
      ]);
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
      harness.client.handleStateChange(ALIVE_ID, null);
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
        from: `system.adapter.${GATEWAY}`,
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
        from: `system.adapter.${GATEWAY}`,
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
        from: `system.adapter.${GATEWAY}`,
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
        from: `system.adapter.${GATEWAY}`,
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

describe("ble-gateway client lifecycle", () => {
  const address = "aa:bb:cc:dd:ee:01";
  const result = (
    connectionId: string,
  ): {
    connectionId: string;
    address: string;
    characteristics: ReturnType<typeof easeeCharacteristics>;
  } => ({
    connectionId,
    address,
    characteristics: easeeCharacteristics(),
  });

  it("forwards supported connection options but ignores obsolete discovery selectors", async () => {
    const gateway = new FakeGatewayAdapter();
    const client = new BleGatewayClient(gateway, GATEWAY);
    gateway.handlers.set("gattConnect", () => result("full-discovery"));
    try {
      // A caller may still have the wider, unpublished options object at runtime.
      const opts = {
        discoverTimeoutMs: 12000,
        connectTimeoutMs: 16000,
        mtu: 333,
        radio: "remote-1",
        writeAndSubscribe: true,
        serviceUuid: SERVICE,
        characteristicUuids: [BLUETOOTH_CHARACTERISTICS.hello],
      };
      expect((await client.gattConnect(address, opts)).id).to.equal(
        "full-discovery",
      );
      expect(gateway.commands("gattConnect")).to.deep.equal([
        {
          address,
          discoverTimeoutMs: 12000,
          connectTimeoutMs: 16000,
          mtu: 333,
          radio: "remote-1",
          writeAndSubscribe: true,
        },
      ]);
    } finally {
      await client.destroy();
    }
  });

  it("allows a queued connection to arrive after the former 45 second limit", async () => {
    const gateway = new FakeGatewayAdapter();
    const client = new BleGatewayClient(gateway, GATEWAY);
    const answer = deferred<unknown>();
    gateway.handlers.set("gattConnect", () => answer.promise);
    const clock = sinon.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const connected = client.gattConnect(address);
      await clock.tickAsync(46_000);
      expect(
        gateway.sent.find((c) => c.command === "gattConnect")?.timeout,
      ).to.equal(195_000);
      answer.resolve(result("queued"));
      expect((await connected).id).to.equal("queued");
      expect(gateway.commands("gattDisconnect")).to.deep.equal([]);
      await client.destroy();
    } finally {
      clock.restore();
    }
  });

  it("cleans up an orphan reply after timeout without closing a newer link", async () => {
    const gateway = new FakeGatewayAdapter();
    const client = new BleGatewayClient(gateway, GATEWAY);
    const answer = deferred<unknown>();
    gateway.handlers.set("gattConnect", () => answer.promise);
    const clock = sinon.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const timeout = expectRejected(client.gattConnect(address), "75000 ms");
      await clock.tickAsync(76_000);
      await timeout;
      gateway.handlers.set("gattConnect", () => result("newer"));
      const active = await client.gattConnect(address);
      answer.resolve(result("old"));
      await clock.tickAsync(0);
      expect(gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "old" },
      ]);
      expect(active.isOpen()).to.equal(true);
      await client.destroy();
    } finally {
      clock.restore();
    }
  });

  it("never disconnects an ID reused after a gateway restart", async () => {
    const gateway = new FakeGatewayAdapter();
    const client = new BleGatewayClient(gateway, GATEWAY);
    const answer = deferred<unknown>();
    gateway.handlers.set("gattConnect", () => answer.promise);
    const clock = sinon.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const old = expectRejected(client.gattConnect(address), "stopped");
      await clock.tickAsync(0);
      client.handleStateChange(ALIVE_ID, null);
      await old;
      client.handleStateChange(ALIVE_ID, { val: true } as ioBroker.State);
      gateway.handlers.set("gattConnect", () => result("reuse"));
      const active = await client.gattConnect(address);
      answer.resolve(result("reuse"));
      await clock.tickAsync(0);
      expect(gateway.commands("gattDisconnect")).to.deep.equal([]);
      expect(active.isOpen()).to.equal(true);
      await client.destroy();
    } finally {
      clock.restore();
    }
  });

  it("cancels pending connection requests immediately on destroy and disconnects late success", async () => {
    const gateway = new FakeGatewayAdapter();
    const client = new BleGatewayClient(gateway, GATEWAY);
    const answer = deferred<unknown>();
    gateway.handlers.set("gattConnect", () => answer.promise);
    gateway.handlers.set("unsubscribe", () => NO_ANSWER);
    const clock = sinon.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const connecting = expectRejected(
        client.gattConnect(address),
        "destroyed",
      );
      await clock.tickAsync(0);
      await client.destroy();
      await connecting;
      answer.resolve(result("late"));
      await clock.tickAsync(0);
      expect(gateway.commands("gattDisconnect")).to.deep.equal([
        { connectionId: "late" },
      ]);
      expect(clock.countTimers()).to.equal(0);
      await expectRejected(client.gattConnect(address), "destroyed");
    } finally {
      clock.restore();
    }
  });

  it("ignores forged messages and malformed packets and notification data", async () => {
    const gateway = new FakeGatewayAdapter();
    const client = new BleGatewayClient(gateway, GATEWAY);
    const listener = sinon.stub();
    await client.subscribe("valid", { macs: [address] }, listener);
    const packet = {
      subscriptionId: "valid",
      address,
      addressType: "public",
      rssi: -60,
      ts: Date.now(),
    };
    function send(from: string, command: string, message: unknown): boolean {
      return client.handleMessage({
        from,
        command,
        message,
      } as ioBroker.Message);
    }
    const sender = `system.adapter.${GATEWAY}`;
    expect(send("system.adapter.ble-gateway.1", "blePacket", packet)).to.equal(
      false,
    );
    expect(send(sender, "blePacket", { ...packet, serviceUuids: 3 })).to.equal(
      true,
    );
    expect(
      send(sender, "blePacket", { ...packet, manufacturerData: "xyz" }),
    ).to.equal(true);
    expect(send(sender, "blePacket", null)).to.equal(true);
    expect(
      send(sender, "blePacket", { ...packet, receivers: [null] }),
    ).to.equal(true);
    expect(listener.called).to.equal(false);
    const receivers = [{ radio: "local", rssi: -60, ts: packet.ts }];
    expect(
      send(sender, "blePacket", { ...packet, radio: "local", receivers }),
    ).to.equal(true);
    expect(listener.calledOnce).to.equal(true);
    expect(listener.firstCall.args[0]).to.include({ radio: "local" });
    expect(listener.firstCall.args[0].receivers).to.deep.equal(receivers);
    gateway.handlers.set("gattConnect", () => result("active"));
    const conn = await client.gattConnect(address);
    const notify = sinon.stub();
    await conn.subscribe("fff1", notify);
    expect(
      send("system.adapter.ble-gateway.1", "gattDisconnected", {
        connectionId: "active",
      }),
    ).to.equal(false);
    expect(conn.isOpen()).to.equal(true);
    expect(
      send(sender, "gattNotify", {
        connectionId: "active",
        characteristic: "fff1",
        data: "xyz",
      }),
    ).to.equal(true);
    expect(notify.called).to.equal(false);
    expect(
      send(sender, "gattNotify", {
        connectionId: "active",
        characteristic: "fff1",
        data: "a1",
      }),
    ).to.equal(true);
    expect(notify.calledOnce).to.equal(true);
    await client.destroy();
  });

  it("drops a registration that succeeds after unsubscribe or unload", async () => {
    const gateway = new FakeGatewayAdapter();
    const client = new BleGatewayClient(gateway, GATEWAY);
    const answer = deferred<unknown>();
    gateway.handlers.set("subscribe", () => answer.promise);
    const clock = sinon.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const subscribing = client.subscribe(
        "late-sub",
        { macs: [address] },
        sinon.stub(),
      );
      await clock.tickAsync(0);
      await client.unsubscribe("late-sub");
      await client.destroy();
      await subscribing;
      answer.resolve({ ok: true });
      await clock.tickAsync(0);
      expect(gateway.commands("unsubscribe")).to.deep.equal([
        { subscriptionId: "late-sub" },
        {},
        { subscriptionId: "late-sub" },
      ]);
      expect(clock.countTimers()).to.equal(0);
    } finally {
      clock.restore();
    }
  });

  it("retries a transient watch registration failure and reports a valid snapshot", async () => {
    const gateway = new FakeGatewayAdapter();
    gateway.subscribeForeignStatesAsync
      .onFirstCall()
      .rejects(new Error("not available"));
    const client = new BleGatewayClient(gateway, GATEWAY);
    const clock = sinon.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const watching = client.watch();
      await clock.tickAsync(1000);
      expect(await watching).to.equal(true);
      expect(gateway.subscribeForeignStatesAsync.callCount).to.equal(2);
      await client.destroy();
    } finally {
      clock.restore();
    }
  });

  it("fails explicitly after bounded watch retries instead of misreporting running", async () => {
    const gateway = new FakeGatewayAdapter();
    gateway.subscribeForeignStatesAsync.rejects(new Error("not available"));
    const client = new BleGatewayClient(gateway, GATEWAY);
    const clock = sinon.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const watching = expectRejected(client.watch(), "registration failed");
      await clock.tickAsync(2000);
      await watching;
      expect(client.isGatewayAlive()).to.equal(false);
      expect(gateway.subscribeForeignStatesAsync.callCount).to.equal(3);
      await client.destroy();
      expect(clock.countTimers()).to.equal(0);
    } finally {
      clock.restore();
    }
  });

  it("ignores an initial watch snapshot that arrives after its timeout", async () => {
    const gateway = new FakeGatewayAdapter();
    const client = new BleGatewayClient(gateway, GATEWAY);
    const state = deferred<{ val: unknown }>();
    sinon.stub(gateway, "getForeignStateAsync").returns(state.promise);
    const clock = sinon.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const watching = client.watch();
      await clock.tickAsync(5000);
      expect(await watching).to.equal(false);
      state.resolve({ val: true });
      await clock.tickAsync(0);
      expect(client.isGatewayAlive()).to.equal(false);
      client.handleStateChange(ALIVE_ID, { val: true } as ioBroker.State);
      expect(client.isGatewayAlive()).to.equal(true);
      await client.destroy();
    } finally {
      clock.restore();
    }
  });

  it("unsubscribes a foreign-state watch whose registration finishes after destroy", async () => {
    const gateway = new FakeGatewayAdapter();
    const client = new BleGatewayClient(gateway, GATEWAY);
    const answer = deferred<void>();
    gateway.subscribeForeignStatesAsync.returns(answer.promise);
    const watching = client.watch();
    await client.destroy();
    await watching;
    answer.resolve(undefined);
    await Promise.resolve();
    await Promise.resolve();
    expect(gateway.unsubscribeForeignStatesAsync.callCount).to.equal(2);
  });
});
