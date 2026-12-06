import { set } from "lodash";
import * as osc from "osc";
import { logger } from "../log";
import { BaseMixer, MixerConfig, MixerModel, dbToMeter } from "./base";

/**
 * Behringer X32 and X Air (XR12 / XR16 / XR18 / MR18) mixers.
 */
export class XMixer extends BaseMixer {
    public udpPort: any;
    private udpRemotePort: number;
    private udpLocalPort: number;

    constructor(config: MixerConfig, model: MixerModel) {
        super(config.mixerIP, model);
        this.udpRemotePort = config.udpRemotePort || 10024;
        this.udpLocalPort = config.udpLocalPort || 57121;
    }

    get isX32() { return this.model === 'X32'; }

    public start() {
        logger.info(`Connecting to ${this.model} at ${this.mixerIP} (Port ${this.udpRemotePort})...`);
        this.udpPort = new osc.UDPPort({
            localAddress: "0.0.0.0",
            localPort: this.udpLocalPort,
            remotePort: this.udpRemotePort,
            remoteAddress: this.mixerIP,
        });
        this.udpPort.on("ready", () => {
            logger.info(`UDP Socket open and listening at 0.0.0.0:${this.udpLocalPort}`);
            this.requestChannelNames();
            this.requestBusLevels(null);
            this.requestBusNames();
        });
        this.udpPort.on('message', this.processUdpMessage.bind(this));
        this.udpPort.on("error", (err) => logger.error(err));
        this.udpPort.open();
    }

    public async requestChannelNames() {
        logger.debug('Requesting Channel Names');
        for (let i = 1; i <= this.channelCount; i++) {
            const channel = i.toString().padStart(2, '0');
            if (this.isX32) {
                this.udpPort.send({ address: `/ch/${channel}/config/name` });
                this.udpPort.send({ address: `/ch/${channel}/config/color` });
            } else {
                this.udpPort.send({ address: `/ch/${channel}/config` });
            }
            this.udpPort.send({ address: `/ch/${channel}/mix/on` });
            await this.pause(100);
        }
        this.emitState();
    }

    public async requestBusNames() {
        logger.debug('Requesting Bus Names');
        for (let i = 1; i <= this.busCount; i++) {
            if (this.isX32) {
                const bus = i.toString().padStart(2, '0');
                this.udpPort.send({ address: `/bus/${bus}/config/name` });
                this.udpPort.send({ address: `/bus/${bus}/config/color` });
            } else {
                this.udpPort.send({ address: `/bus/${i}/config` }); // XR18 only responds to this, and the bus doesn't have a 0 prefix
            }
            this.ensureBus(i); // Default in case these never resolve
            await this.pause(100);
        }
    }

    public async requestBusLevels(buses: number[] | null) {
        if (!buses) { buses = Array.from(Array(this.busCount).keys()).map(a => a + 1); }
        buses.forEach((bus) => {
            const busStr = bus.toString().padStart(2, '0');
            for (let i = 1; i <= this.channelCount; i++) {
                const channel = i.toString().padStart(2, '0');
                this.udpPort.send({ address: `/ch/${channel}/mix/${busStr}/level` });
            }
        });
    }

    public updateBusChannelVolume(bus: number, channel: number, volume: number) {
        const busStr = bus.toString().padStart(2, '0');
        const channelStr = channel.toString().padStart(2, '0');
        logger.info(`Updating bus ${busStr} channel ${channelStr} volume to ${volume}`);
        this.udpPort.send({
            address: `/ch/${channelStr}/mix/${busStr}/level`,
            args: [{ type: 'f', value: volume }],
        });
        set(this.mixerState, `buses.${bus}.channels.${channel}.level`, volume);
    }

    public subscribeToMeters() {
        logger.debug('Subscribing to Meters');
        this.udpPort.send({
            address: "/meters",
            args: [{ type: "s", value: "/meters/1" }]
        });
    }

    protected processUdpMessage(oscMessage) {
        const { address, args } = oscMessage;
        const aps = address.split('/');
        if (aps[1] !== 'meters') {
            logger.silly(`Received OSC Message:`, address, args);
        }

        if (aps[1] === 'ch' && aps[4] === 'name') {
            set(this.mixerState, `channels.${parseInt(aps[2], 10)}.name`, args[0]);
        } else if (aps[1] === 'bus' && aps[4] === 'name') {
            set(this.mixerState, `buses.${parseInt(aps[2], 10)}.name`, args[0]);
        } else if (aps[1] === 'bus' && aps[3] === 'config' && !aps[4]) {
            const bus = parseInt(aps[2], 10);
            set(this.mixerState, `buses.${bus}.name`, args[0]);
            set(this.mixerState, `buses.${bus}.color`, this.normaliseColor(args[1]));
        } else if (aps[1] === 'ch' && aps[3] === 'config' && !aps[4]) {
            const channel = parseInt(aps[2], 10);
            set(this.mixerState, `channels.${channel}.name`, args[0]);
            set(this.mixerState, `channels.${channel}.color`, this.normaliseColor(args[1]));
        } else if (aps[1] === 'ch' && aps[4] == 'color') {
            set(this.mixerState, `channels.${parseInt(aps[2], 10)}.color`, this.normaliseColor(args[0]));
        } else if (aps[1] === 'bus' && aps[4] == 'color') {
            set(this.mixerState, `buses.${parseInt(aps[2], 10)}.color`, this.normaliseColor(args[0]));
            this.emitState();
        } else if (aps[1] === 'ch' && aps[3] == 'mix' && aps[5] == 'level') {
            const channel = parseInt(aps[2], 10);
            const bus = parseInt(aps[4], 10);
            set(this.mixerState, `buses.${bus}.channels.${channel}.level`, Math.round(args[0] * 10000) / 10000);
            this.emitState();
        } else if (aps[1] === 'meters' && aps[2] === '1') {
            this.eventEmitter.emit('meters', this.processMeter1Packet(args[0]));
        } else if (aps[1] === 'ch' && aps[4] === 'on') {
            set(this.mixerState, `channels.${parseInt(aps[2], 10)}.on`, args[0] === 1);
        } else {
            logger.silly(aps);
        }
    }

    /**
     * /meters/1 returns 40 little-endian int16 values (1/256 dB) after a 4 byte header.
     * The first 16 are the channel prefade levels.
     */
    protected processMeter1Packet(inBuffer) {
        const buffer = Buffer.from(inBuffer);
        const levels: { [key: string]: number } = {};
        for (let ch = 1; ch <= 16 && 4 + ch * 2 <= buffer.length; ch++) {
            levels[ch] = dbToMeter(buffer.readInt16LE(4 + (ch - 1) * 2) / 256);
        }
        return levels;
    }

    protected normaliseColor(sourceColor: number) {
        // The X32 colors are offset by 8
        if (this.isX32) {
            return sourceColor > 7 ? sourceColor - 8 : sourceColor + 8;
        }
        return sourceColor;
    }
}
