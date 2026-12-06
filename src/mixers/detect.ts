import * as dgram from "dgram";
import * as osc from "osc";
import { logger } from "../log";
import { BaseMixer, MixerConfig, MixerModel, mixerMap } from "./base";
import { XMixer } from "./xmixer";
import { WingMixer } from "./wing";

const WING_OSC_PORT = 2223;
const DETECT_TIMEOUT_MS = 20000;

/** Map the model string a desk reports to one we support */
function normaliseModel(reported: string): MixerModel | null {
    const model = (reported || '').toUpperCase();
    if (model.startsWith('WING')) return 'WING';
    if (model.startsWith('X32')) return 'X32';  // X32, X32RACK, X32C, X32P, emulator...
    if (model.startsWith('MR18')) return 'XR18';
    if (model in mixerMap) return model as MixerModel;
    return null;
}

/**
 * Find out what's at the configured IP and build the matching mixer driver.
 * Sends X32/XR "/info" (to the configured port) and WING "/?" (to 2223) at the same time and
 * uses whichever answers. Set `model` in the config to skip detection.
 */
export function detectMixer(config: MixerConfig): Promise<BaseMixer> {
    if (config.model) {
        const model = normaliseModel(config.model);
        if (!model) { return Promise.reject(new Error(`Unknown model "${config.model}" in config`)); }
        logger.info(`Using ${model} from config`);
        return Promise.resolve(createMixer(config, model));
    }

    const xPort = config.udpRemotePort || 10024;
    logger.info(`Looking for a mixer at ${config.mixerIP} (X32/XR on port ${xPort}, WING on port ${WING_OSC_PORT})...`);
    logger.info('Update config.json to change the mixer IP');

    return new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        let timer: NodeJS.Timeout;
        let deadline: NodeJS.Timeout;
        let done = false;
        const finish = (err: Error | null, mixer?: BaseMixer) => {
            if (done) { return; }
            done = true;
            clearInterval(timer);
            clearTimeout(deadline);
            sock.close();
            err ? reject(err) : resolve(mixer as BaseMixer);
        };

        sock.on('message', (buf) => {
            let packet: any;
            try { packet = osc.readPacket(buf, { metadata: false }); } catch (e) { return; }
            const args: any[] = packet.args || [];
            let model: MixerModel | null = null;
            if (packet.address === '/info') {
                model = normaliseModel(args[2]);
            } else if (packet.address === '/*' && String(args[0]).startsWith('WING,')) {
                model = 'WING'; // "WING,<ip>,<name>,<model>,<serial>,<firmware>"
            }
            if (model) {
                logger.info(`Found ${model} mixer (${args.join(' ')})`);
                finish(null, createMixer(config, model));
            } else {
                logger.warn(`Unrecognised reply from mixer: ${packet.address} ${args.join(' ')}`);
            }
        });
        sock.on('error', (err) => finish(err));

        const probe = () => {
            sock.send(new Uint8Array(osc.writePacket({ address: '/info', args: [] })), xPort, config.mixerIP);
            sock.send(new Uint8Array(osc.writePacket({ address: '/?', args: [] })), WING_OSC_PORT, config.mixerIP);
        };
        sock.bind(0, () => {
            probe();
            timer = setInterval(probe, 1000);
        });
        deadline = setTimeout(() => {
            finish(new Error(`Mixer not found at ${config.mixerIP} (tried port ${xPort} and ${WING_OSC_PORT})`));
        }, DETECT_TIMEOUT_MS);
    });
}

function createMixer(config: MixerConfig, model: MixerModel): BaseMixer {
    return model === 'WING' ? new WingMixer(config) : new XMixer(config, model);
}
