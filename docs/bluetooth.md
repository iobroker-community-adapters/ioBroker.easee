# Bluetooth connection

Bluetooth mode connects the adapter directly to configured Easee chargers. It
is separate from Easee Cloud: it does not use Cloud login, discover chargers
from your account, or switch to Cloud automatically. Use Cloud mode for site
information and charging-session history.

Bluetooth compatibility depends on the charger, firmware, and ioBroker host.
Easee's published requirements list firmware 316 or newer for three-phase
chargers and firmware 60 or newer for Easee One. These are Easee's prerequisites
and do not guarantee compatibility with every setup. Firmware updates may also
affect Bluetooth support.

## Before you start

- Have the charger's serial number and Bluetooth PIN ready. The PIN is not your
  Easee account password. You can find or recover the PIN using the
  [Easee support guide](https://support.easee.com/hc/en-gb/articles/4856383404177-Easee-charger-PIN-code-find-or-recover-the-PIN).
- Keep the charger close to the computer or device running ioBroker. The host
  must have Bluetooth enabled and allow ioBroker to use it.
- Make the charger available for Bluetooth. Easee says holding the charger
  button for at least five seconds opens a ten-minute window; Bluetooth can
  also be enabled in its app. See
  [Easee: Using Bluetooth](https://support.easee.com/hc/en-gb/articles/19270172294161-Using-Bluetooth)
  and [Bluetooth in the Installer App](https://support.easee.com/hc/en-gb/articles/19160690698513-Bluetooth-in-the-Installer-App)
  for model-specific instructions.
- A charger may allow only one local connection at a time. Close the Easee app
  or other Bluetooth connections while setting up the adapter.

## Setup

Use the Device Manager on the **Connection** tab to add, edit, and remove local
chargers.

1. Select **Bluetooth (local)** in the adapter settings.
2. On the **Connection** tab, add each charger in the Device Manager with its ID
   or serial number and Bluetooth PIN. An optional name is only an ioBroker
   label; it does not rename the charger.
3. Save the settings and restart the adapter to apply the charger list. The PIN
   is stored encrypted in the adapter configuration. Do not include it in logs
   or support requests.
4. Keep the ioBroker host within range while the adapter connects.

To add or remove chargers later, use the Device Manager on the **Connection**
tab, then save the settings and restart the adapter. Existing Bluetooth
configuration remains usable; you do not need to re-enter stored PINs.

## Bluetooth status and search

The **Advanced Bluetooth functions** tab shows whether the host Bluetooth
adapter is available, the selected connection method, and whether a search can
start. Make sure Bluetooth is enabled on the device running ioBroker and that
ioBroker can access it. Manual search is optional; use **Search for nearby Easee
chargers** to look for nearby devices. A search runs for up to 30 seconds. Its
results show detected names, identifiers and diagnostic details, but are only
suggestions: they are not added automatically and do not replace the charger ID
or PIN entered on the **Connection** tab. Finding an advertisement confirms
that the host can detect the charger; it does not guarantee that a connection
can be established. Likewise, an adapter state of `poweredOn` only reports that
the host Bluetooth adapter is on.

If a charger is not found, check that it is powered, in range, and available for
Bluetooth. A missing search result does not necessarily mean Bluetooth is
disabled; also check the host's Bluetooth permissions and, for Linux or Docker,
access to the host Bluetooth adapter. If the adapter finds the charger but
cannot connect, verify the configured serial number and PIN, and make sure
another phone or adapter is not already using the charger. A charger may allow
only one local connection at a time.

On Linux with the BlueZ D-Bus binding, the adapter automatically requests
operating-system-level pairing for a configured charger before its first BLE
hello exchange. This pairing is separate from the Easee Bluetooth PIN entered in
the adapter settings and is limited to the charger whose advertised name exactly
matches its configured serial number. The adapter re-establishes the bond when a
restored charger configuration first connects; the operating-system bond itself
is not included in an ioBroker backup. When using BlueZ D-Bus, removing a
charger from the configuration also removes its matching BlueZ bond when BlueZ
exposes it as paired. Automatic pairing is not available with Raw HCI.

On Linux, **Automatic** is the recommended connection setting. It uses
BlueZ D-Bus and falls back to **Raw HCI** if Noble cannot resolve `dbus-next`
and its HCI backend is available. On macOS and Windows, Automatic selects the
platform binding; on FreeBSD it uses Raw HCI. Choose the binding in the adapter
settings; `NOBLE_BINDINGS` environment overrides are not used. The adapter also
offers **BlueZ D-Bus** and **Raw HCI** explicitly for troubleshooting in the
**Advanced Bluetooth functions** tab. Raw HCI may require
extra host permissions and can conflict with other Bluetooth apps or scanners;
leave it on Automatic unless you need to troubleshoot a specific setup. Linux
and Docker installations may need access to the host Bluetooth adapter. If an
explicit BlueZ D-Bus selection reports that Noble cannot resolve `dbus-next`,
reinstall the adapter with its runtime dependencies. Adapter-state, binding,
scanning, and intermediate connection-failure details are logged at debug
level. Each configured charger gets at most three scan/connect attempts (the
initial attempt plus two retries). The adapter logs one info-level `connecting`
state and, on success, `connected`; a successful connection resets the retry
count. If all three attempts fail, one error is logged and automatic retries
for that charger stop until the adapter is restarted. A disconnect after a
successful connection starts a new three-attempt cycle.

## Bluetooth through ble-gateway

Several Bluetooth adapters on one host compete for the same Bluetooth
controller. The [ble-gateway](https://github.com/ioBroker/ioBroker.ble-gateway)
adapter owns the controller and shares it with other adapters. To use it,
install and start a ble-gateway instance, then select **Via ble-gateway
adapter** as the **Bluetooth connection method** on the **Advanced Bluetooth
functions** tab and choose the **BLE gateway instance** (default
`ble-gateway.0`). **Automatic** never selects the gateway; it is only used when
selected explicitly. Use ble-gateway 0.2.0 or newer: older versions lack the
ATT MTU request, ATT error reporting and notifications without CCCD that the
first handshake with an Easee charger relies on (see the limits below).

With the gateway selected, the adapter opens no Bluetooth controller itself and
loads neither Noble nor `dbus-next`. It asks the gateway for advertisements
with the Easee service UUID or the charger's serial number as its name (the
manual search also asks for Easee's manufacturer ID 3118) and lets the gateway
connect to the charger. The Bluetooth status shows whether the gateway instance
is running, not the state of its controller; see the gateway's own states for
that. Connections wait for the gateway: it connects to one device at a time for
all its client adapters, so the adapter allows up to 70 seconds for a charger
connection instead of 15. When the gateway stops, open charger connections are
reported as lost; when it runs again, chargers that used up their three
attempts meanwhile get new ones.

Limits of the gateway path:

- **No pairing.** Easee chargers only accept the vendor characteristics over an
  encrypted Bluetooth link. The gateway has no pairing command, so the adapter
  cannot request operating-system pairing as it does with BlueZ D-Bus. The
  gateway drives the controller with Noble's Raw HCI stack, which reacts to the
  charger's "insufficient authentication" error by pairing without a stored
  bond ("Just Works") and repeating the request, on every connection. This is
  the same mechanism the adapter's own **Raw HCI** setting relies on. A charger
  or firmware that requires Secure Connections or MITM-protected pairing, or
  that refuses to pair again with a device it has bonded before, cannot be used
  through the gateway; the failure shows up as a gateway timeout while
  notifications are set up or during the first handshake write.
- **ATT MTU.** The first handshake message is 330 bytes and fits one write
  only with an ATT MTU of at least 333. As with **Raw HCI**, the adapter
  requests an ATT MTU of 333 when it asks the gateway to connect. ble-gateway
  0.2.0 and newer uses the smaller of 333 and the charger's MTU and reports it
  back; the adapter writes the negotiated MTU to the debug log. With less than
  333 the handshake is sent as a long write, and if the charger rejects it, the
  gateway reports the charger's ATT error at once. Older gateways ignore the
  request, take the charger's MTU unclamped (so the handshake may be sent as
  an oversized write) and report a rejected write only as a timeout.
- **Notifications.** A subscription enables notifications through the CCCD
  descriptor. If a charger firmware exposes none, ble-gateway 0.2.0 and newer
  reports "attribute not found", and the adapter then listens without it, as
  it does with **Raw HCI**. Older gateways only time out there, and the
  connection attempt fails.

These limits have not been tested with a charger. If a charger connects with
**Raw HCI** but not through the gateway, use Raw HCI and include the debug log
when reporting it.

## What is available in Bluetooth mode

Bluetooth mode provides charger status, power, energy, and electrical
readings. The Device Manager card for each charger also shows its current
charging power (kW) and Bluetooth signal strength (dBm). It can change the
charger and circuit current limits, phase mode, permanent cable lock, and LED
brightness. Pause, resume, and reboot controls are also available. Changing
the phase mode takes effect only after the charger is turned off and on again.

When changing `config.dynamicCircuitCurrentP1`–`P3`, provide all three phase
values together. The adapter does not send the change if it cannot determine
the other phase values.

Bluetooth mode does not provide Cloud-only information such as site prices,
charging-session history, or authorization-token owner names. Smart-charging
and smart-button settings, charger renaming, Wi-Fi password changes, and
Cloud-only start/stop controls are also unavailable. Bluetooth datapoints use the
configured charger serial number; if that differs from the Cloud charger ID,
their datapoint paths will differ.

Only datapoints supported by the selected connection mode are exposed. When the
mode changes, stale adapter-created datapoints that are unsupported in the new
mode are removed; supported datapoints and unrelated custom objects are left
untouched.

## If you contact support

Enable adapter debug logging and include only the log lines for one connection
attempt. Remove charger serial numbers, Bluetooth addresses, PINs, account
credentials, and other private values before sharing logs. Never send a
Bluetooth PIN or account password.

## Attribution

Bluetooth support is based on publicly available information from the
independent [easee-ble project](https://github.com/parrel/easee-ble/tree/bec7b061fc8199cd150dbb8bbce5ed5112145ede)
and [Home Assistant Easee integration](https://github.com/parrel/ha-easee-ble/tree/9973cec92660ecd791a9809eb06361bd5b535f1b). They are not affiliated with Easee; their MIT license texts are available in the respective projects ([easee-ble license](https://github.com/parrel/easee-ble/blob/bec7b061fc8199cd150dbb8bbce5ed5112145ede/LICENSE)).
