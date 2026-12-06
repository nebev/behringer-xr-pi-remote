import * as osc from "osc";
import * as net from "net";
import * as dgram from "dgram";
import { logger } from "../log";
import { BaseMixer, MixerConfig, dbToFader, dbToMeter, faderToDb } from "./base";

const WING_OSC_PORT = 2223;
const WING_NATIVE_PORT = 2222;
const METER_KEEPALIVE_MS = 3000;   // Desk stops sending meters after ~5s without a renewal
const METER_IDLE_MS = 15000;       // Stop metering this long after the last subscribeToMeters()
const METER_VALUES_PER_CHANNEL = 8; // [inL, inR, outL, outR, ...] as int16 BE, 1/256 dB

// Native protocol: 0xDF is the escape byte. DF Dn selects channel n; a literal DF is sent as DF DE
const ESC = 0xdf;

/**
 * Behringer WING (full size, Rack, Compact).
 *
 * Names, colours, icons, mutes and send levels use OSC on UDP 2223.
 * Every numeric reply is [displayString, normalised 0..1, rawValue]. A float written to a
 * level is interpreted as dB, and the normalised value follows the X32 fader law.
 *
 * Meters use the binary "native" protocol: a request on TCP 2222 (channel 3) tells the desk
 * which meters to send, and to which local UDP port.
 */
export class WingMixer extends BaseMixer {
    private udpPort: any;
    private udpLocalPort: number;
    private meterPort: number;

    private meterSocket: dgram.Socket | null = null;
    private nativeSocket: net.Socket | null = null;
    private meterId = 0;
    private meterUntil = 0;
    private meterTimer: NodeJS.Timeout | null = null;

    constructor(config: MixerConfig) {
        super(config.mixerIP, 'WING');
        this.udpLocalPort = config.udpLocalPort || 57121;
        this.meterPort = config.wingMeterPort || 0;
    }

    public start() {
        logger.info(`Connecting to WING at ${this.mixerIP} (Port ${WING_OSC_PORT})...`);
        this.udpPort = new osc.UDPPort({
            localAddress: "0.0.0.0",
            localPort: this.udpLocalPort,
            remotePort: WING_OSC_PORT,
            remoteAddress: this.mixerIP,
        });
        this.udpPort.on("ready", async () => {
            logger.info(`UDP Socket open and listening at 0.0.0.0:${this.udpLocalPort}`);
            await this.requestBusNames();
            await this.requestChannelNames();
            await this.requestBusLevels(null);
        });
        this.udpPort.on('message', this.processUdpMessage.bind(this));
        this.udpPort.on("error", (err) => logger.error(err));
        this.udpPort.open();
    }

    private get(address: string) {
        this.udpPort.send({ address });
    }

    public async requestChannelNames() {
        logger.debug('Requesting Channel Names');
        for (let ch = 1; ch <= this.channelCount; ch++) {
            this.ensureChannel(ch);
            // $-prefixed values are the "effective" ones, i.e. inherited from the input source
            this.get(`/ch/${ch}/$name`);
            this.get(`/ch/${ch}/$col`);
            this.get(`/ch/${ch}/$icon`);
            this.get(`/ch/${ch}/$mute`);
            await this.pause(10);
        }
        this.emitState();
    }

    public async requestBusNames() {
        logger.debug('Requesting Bus Names');
        for (let bus = 1; bus <= this.busCount; bus++) {
            this.ensureBus(bus);
            this.get(`/bus/${bus}/name`);
            this.get(`/bus/${bus}/col`);
            this.get(`/bus/${bus}/icon`);
            await this.pause(10);
        }
        this.emitState();
    }

    public async requestBusLevels(buses: number[] | null) {
        if (!buses) { buses = Array.from(Array(this.busCount).keys()).map(a => a + 1); }
        for (const bus of buses) {
            for (let ch = 1; ch <= this.channelCount; ch++) {
                this.get(`/ch/${ch}/send/${bus}/lvl`);
                this.get(`/ch/${ch}/send/${bus}/on`);
                if (ch % 8 === 0) { await this.pause(5); }
            }
        }
    }

    public updateBusChannelVolume(bus: number, channel: number, volume: number) {
        const db = Math.round(faderToDb(volume) * 10) / 10;
        logger.info(`Updating bus ${bus} channel ${channel} volume to ${volume} (${db} dB)`);
        this.udpPort.send({
            address: `/ch/${channel}/send/${bus}/lvl`,
            args: [{ type: 'f', value: db }],
        });
        this.ensureBus(bus).channels[channel] = { ...this.ensureBus(bus).channels[channel], level: volume };
    }

    protected processUdpMessage(oscMessage) {
        const { address, args } = oscMessage;
        logger.silly(`Received OSC Message:`, address, args);
        const aps: string[] = address.split('/');
        const raw = args[2] !== undefined ? args[2] : args[0];

        if (aps[1] === 'ch') {
            const ch = parseInt(aps[2], 10);
            const channel = this.ensureChannel(ch);
            switch (aps[3]) {
                case '$name': channel.name = args[0] || null; break;
                case '$col': channel.color = Number(raw); break;
                case '$icon': channel.icon = Number(raw); break;
                case '$mute': channel.on = Number(raw) === 0; break;
                case 'send': {
                    const bus = parseInt(aps[4], 10);
                    const sendState = this.ensureBus(bus).channels[ch] = this.ensureBus(bus).channels[ch] || {};
                    if (aps[5] === 'lvl') {
                        sendState.level = Math.round(dbToFader(Number(args[2])) * 10000) / 10000; // from the exact dB value
                        this.emitState();
                    } else if (aps[5] === 'on') {
                        sendState.sendOn = Number(raw) === 1;
                    }
                    break;
                }
            }
        } else if (aps[1] === 'bus') {
            const bus = this.ensureBus(parseInt(aps[2], 10));
            switch (aps[3]) {
                case 'name': bus.name = args[0] || null; break;
                case 'col': bus.color = Number(raw); this.emitState(); break;
                case 'icon': bus.icon = Number(raw); break;
            }
        }
    }

    /* ---------------------------------------------------------------- Meters */

    public subscribeToMeters() {
        this.meterUntil = Date.now() + METER_IDLE_MS;
        if (!this.meterTimer) {
            this.meterTimer = setInterval(() => this.meterTick(), METER_KEEPALIVE_MS);
        }
        if (!this.meterSocket) {
            this.openMeterSocket();
        } else if (!this.nativeSocket) {
            this.openNativeSocket();
        }
    }

    private openMeterSocket() {
        const sock = dgram.createSocket('udp4');
        sock.on('message', (msg) => this.processMeterPacket(msg));
        sock.on('error', (err) => {
            logger.error('WING meter socket error', err);
            sock.close();
            this.meterSocket = null;
        });
        sock.bind(this.meterPort, () => {
            logger.debug(`WING meter UDP socket listening on ${sock.address().port}`);
            this.openNativeSocket();
        });
        this.meterSocket = sock;
    }

    private openNativeSocket() {
        const tcp = net.createConnection({ host: this.mixerIP, port: WING_NATIVE_PORT });
        tcp.setNoDelay(true);
        tcp.on('connect', () => {
            logger.debug('WING native connection open, requesting meters');
            tcp.write(Uint8Array.from([ESC, 0xd1]));
            this.sendMeterRequest();
        });
        tcp.on('data', () => { /* Not needed: we only use this connection to request meters */ });
        tcp.on('error', (err) => logger.warn('WING native connection error', err.message));
        tcp.on('close', () => {
            logger.debug('WING native connection closed');
            if (this.nativeSocket === tcp) { this.nativeSocket = null; }
        });
        this.nativeSocket = tcp;
    }

    private meterTick() {
        if (Date.now() > this.meterUntil) {
            // No browsers connected: let the subscription lapse and hang up
            if (this.nativeSocket) {
                logger.debug('No clients, stopping WING meters');
                this.nativeSocket.end();
                this.nativeSocket = null;
            }
            return;
        }
        if (this.nativeSocket && !this.nativeSocket.connecting) {
            const port = this.meterSocket.address().port;
            this.nativeSocket.write(Uint8Array.from([
                ESC, 0xd3,
                0xd4, ...escape16(this.meterId), ...escape16(port),
                ESC, 0xd1,
            ]));
        }
    }

    private sendMeterRequest() {
        if (!this.nativeSocket || !this.meterSocket) { return; }
        this.meterId = (this.meterId % 0x7fff) + 1;
        const port = this.meterSocket.address().port;
        const bytes = [
            ESC, 0xd3,                                       // Switch to channel 3 (meters)
            0xd3, ...escape16(port),                         // UDP port to send meter data to
            0xd4, ...escape16(this.meterId), ...escape16(port),
            0xdc,                                            // Start of meter list
        ];
        for (let ch = 0; ch < this.channelCount; ch++) {
            bytes.push(0xa0, ch);                            // Input channel meter (0 based)
        }
        bytes.push(0xde, ESC, 0xd1);                         // End of list, back to channel 1
        this.nativeSocket.write(Uint8Array.from(bytes));
    }

    private processMeterPacket(msg: Buffer) {
        if (msg.length < 4 || msg.readUInt16BE(0) !== this.meterId) { return; }
        const levels: { [key: number]: number } = {};
        for (let ch = 1; ch <= this.channelCount; ch++) {
            const offset = 4 + (ch - 1) * METER_VALUES_PER_CHANNEL * 2;
            if (offset + 4 > msg.length) { break; }
            // Input (pre-fader) level: the louder of left / right
            const db = Math.max(msg.readInt16BE(offset), msg.readInt16BE(offset + 2)) / 256;
            levels[ch] = dbToMeter(db);
        }
        this.eventEmitter.emit('meters', levels);
    }
}

/** Big-endian 16 bit value, with 0xDF bytes escaped for the native protocol */
function escape16(value: number): number[] {
    const out: number[] = [];
    for (const b of [(value >> 8) & 0xff, value & 0xff]) {
        out.push(b);
        if (b === ESC) { out.push(0xde); }
    }
    return out;
}
