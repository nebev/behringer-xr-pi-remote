import { EventEmitter } from "events";

export type MixerModel = 'XR12' | 'XR16' | 'XR18' | 'X32' | 'WING';

export const mixerMap: Record<MixerModel, { channels: number; buses: number }> = {
    XR12: { channels: 8, buses: 2 },
    XR16: { channels: 16, buses: 4 },
    XR18: { channels: 16, buses: 6 },
    X32: { channels: 32, buses: 8 },
    WING: { channels: 40, buses: 16 },
};

export interface MixerConfig {
    mixerIP: string;
    udpRemotePort?: number;
    udpLocalPort?: number;
    /** Skip auto-detection and force a model (e.g. "WING") */
    model?: MixerModel;
    /** WING only: fixed local UDP port for meter data (0 / unset = random). Needed behind Docker NAT. */
    wingMeterPort?: number;
}

export interface IChannelState {
    name?: string | null;
    color?: number | null;
    /** WING only: icon id as reported by the desk (0 / 1 = no icon) */
    icon?: number | null;
    on?: boolean;
}

export interface IBusChannelState {
    /** Normalised fader position, 0..1 */
    level?: number;
    /** WING only: whether this channel's send to the bus is switched on */
    sendOn?: boolean;
}

export interface IBusState {
    name?: string | null;
    color?: number | null;
    icon?: number | null;
    channels: { [key: number]: IBusChannelState };
}

export interface IMixerState {
    model: MixerModel | null;
    channels: { [key: number]: IChannelState };
    buses: { [key: number]: IBusState };
}

/**
 * Shared behaviour for all supported mixers. Each mixer family implements its own
 * OSC addressing; the web server only talks to this interface.
 *
 * Events emitted on `eventEmitter`:
 *  - `mixerState` (IMixerState) whenever names/colours/levels change
 *  - `meters` ({ [channel]: 0..1 }) whenever a meter packet arrives
 */
export abstract class BaseMixer {
    public mixerState: IMixerState;
    public eventEmitter = new EventEmitter();

    constructor(public readonly mixerIP: string, public readonly model: MixerModel) {
        this.mixerState = { model, channels: {}, buses: {} };
    }

    get channelCount() { return mixerMap[this.model].channels; }
    get busCount() { return mixerMap[this.model].buses; }

    /** Open sockets and request the initial state */
    public abstract start(): void;
    /** Request channel names, colours, icons and mute status */
    public abstract requestChannelNames(): Promise<void>;
    /** Request bus names and colours */
    public abstract requestBusNames(): Promise<void>;
    /** Request each channel's send level for the given buses (null = all buses) */
    public abstract requestBusLevels(buses: number[] | null): Promise<void>;
    /** Set a channel's send level on a bus. `volume` is a normalised fader position, 0..1 */
    public abstract updateBusChannelVolume(bus: number, channel: number, volume: number): void;
    /** (Re)subscribe to meters. Called every ~10 seconds while browsers are connected */
    public abstract subscribeToMeters(): void;

    protected emitState() {
        this.eventEmitter.emit('mixerState', this.mixerState);
    }

    protected ensureBus(bus: number) {
        if (!this.mixerState.buses[bus]) {
            this.mixerState.buses[bus] = { name: null, color: null, channels: {} };
        }
        return this.mixerState.buses[bus];
    }

    protected ensureChannel(channel: number) {
        if (!this.mixerState.channels[channel]) {
            this.mixerState.channels[channel] = {};
        }
        return this.mixerState.channels[channel];
    }

    protected pause(pauseMs: number) {
        return new Promise(resolve => setTimeout(resolve, pauseMs));
    }
}

/*
 * Fader law shared by the X32, XR and WING (from Patrick-Gilles Maillot's X32 documentation).
 * d: dB in [-90, +10]   f: fader position in [0, 1]   (0.75 = 0 dB)
 */
export function dbToFader(d: number): number {
    if (d <= -90) return 0;
    if (d < -60) return (d + 90) / 480;
    if (d < -30) return (d + 70) / 160;
    if (d < -10) return (d + 50) / 80;
    if (d <= 10) return (d + 30) / 40;
    return 1;
}

/** Inverse of dbToFader. Returns -144 (the WING's "-oo") for 0 */
export function faderToDb(f: number): number {
    if (f <= 0) return -144;
    if (f >= 1) return 10;
    if (f >= 0.5) return f * 40 - 30;
    if (f >= 0.25) return f * 80 - 50;
    if (f >= 0.0625) return f * 160 - 70;
    return f * 480 - 90;
}

/** Meter scaling: 0..1 for -90 dB..0 dB on the fader law */
export function dbToMeter(d: number): number {
    return Math.min(1, dbToFader(d) / 0.75);
}
