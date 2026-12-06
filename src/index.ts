const _ = require("lodash");
import { logger } from './log';
import { BaseMixer } from './mixers/base';
import { detectMixer } from './mixers/detect';
const fs = require('fs');
const prompt = require('prompt-sync')();
const os = require('os');
const networkInterfaces = os.networkInterfaces();
const qrcode = require('qrcode-terminal');

let config;

logger.info(`Behringer Mixer Websocket Server`);

const httpPort = process.env.PORT || 3000;
let udpRemotePort = process.env.UDP_REMOTE_PORT || 10024;
const udpLocalPort = process.env.UDP_LOCAL_PORT || 57121;

// Search for some config files
// The first one found wins: ./config.json, then ~/behringer-remote.json, then ~/.behringer-remote.json
[`${process.cwd()}/config.json`, `${os.homedir()}/behringer-remote.json`, `${os.homedir()}/.behringer-remote.json`].forEach((path) => {
    if (config) { return; }
    logger.debug(`Checking for config file at ${path}`);
    if (fs.existsSync(path)) {
        logger.info(`Found config file at ${path}`);
        config = JSON.parse(fs.readFileSync(path, 'utf8'));
        if (config.udpRemotePort) {
            udpRemotePort = config.udpRemotePort;
        }
    }
});

if (!config) {
  // We need to prompt for an IP address
  logger.info('No config.json found. Please enter the IP address of your Behringer XR12/XR16/XR18/X32/WING mixer');
  const ipToValidate = prompt('Enter the IP address of your mixer: ');
  const ipRegex = /^([0-9]{1,3}\.){3}[0-9]{1,3}$/;
  if (!ipRegex.test(ipToValidate)) {
    logger.error('Invalid IP address');
    process.exit(1);
  }

  udpRemotePort = parseInt(prompt('Enter the OSC port of your X32/XR mixer, or press enter if it is a WING (10024): ', '10024'), 10);
  config = {
    mixerIP: ipToValidate,
  };
}

const mixerIP = config.mixerIP;

const express = require('express');
const app = express();
const http = require('http');
const server = http.createServer(app);
const { Server } = require("socket.io");
const io = new Server(server);

let mixer: BaseMixer | null = null;

const sendMixerState = () => {
    logger.silly('Mixer state updated');
    io.emit('mixerState', mixer.mixerState);
};

const sendMeters = (meters) => {
    io.volatile.emit('meters', meters);
};

detectMixer({
    ...config,
    mixerIP,
    udpRemotePort: Number(udpRemotePort),
    udpLocalPort: Number(udpLocalPort),
    wingMeterPort: Number(process.env.WING_METER_PORT || config.wingMeterPort || 0),
}).then((detected) => {
    mixer = detected;
    mixer.eventEmitter.on('mixerState', _.debounce(sendMixerState, 250, { 'maxWait': 1000 }));
    // Throttle rather than debounce: meters arrive continuously, so a debounce would never fire
    mixer.eventEmitter.on('meters', _.throttle(sendMeters, 100));
    mixer.start();
}).catch((err) => {
    logger.error(err.message);
    logger.error(`Exiting in 5 seconds...`);
    setTimeout(() => process.exit(1), 5000);
});

// Web UI. A compiled release binary carries the files inside it (see scripts/build.ts);
// otherwise they're served from the public/ folder.
const embeddedAssets: Record<string, string> | undefined = (globalThis as any).__EMBEDDED_ASSETS;
if (embeddedAssets) {
  app.get('*', async (req, res, next) => {
    const urlPath = req.path === '/' ? '/index.html' : req.path;
    const file = embeddedAssets[urlPath];
    if (!file) { return next(); }
    res.type(urlPath.substring(urlPath.lastIndexOf('.')));
    res.send(Buffer.from(await Bun.file(file).arrayBuffer()));
  });
} else {
  app.use(express.static(require('path').join(__dirname, '..', 'public')));
}

// Websocket listeners
io.on('connection', (socket) => {
  logger.debug('WebSocket user connected');
  if (mixer) {
    socket.emit('mixerState', mixer.mixerState);
    mixer.subscribeToMeters();
  }

  socket.on('getBusVolumes', (busNo) => {
    const bus = parseInt(busNo, 10);
    if (!mixer || !(bus >= 1 && bus <= mixer.busCount)) { return; }
    mixer.requestBusLevels([bus]);
  });

  socket.on('updateBusVolume', ({bus, channel, volume}) => {
    bus = parseInt(bus, 10);
    channel = parseInt(channel, 10);
    volume = Number(volume);
    if (!mixer || !(bus >= 1 && bus <= mixer.busCount) || !(channel >= 1 && channel <= mixer.channelCount)) { return; }
    if (!(volume >= 0 && volume <= 1)) { return; }
    mixer.updateBusChannelVolume(bus, channel, volume);
  });
});

io.on('disconnect', (socket) => {
    logger.debug('WebSocket user disconnected');
});

// Every 10 seconds, check if there are any sockets connected. If so, we want to show meter levels
setInterval(async () => {
    const sockets = await io.fetchSockets();
    if (mixer && sockets.length > 0) {
        mixer.subscribeToMeters();
        mixer.requestChannelNames(); // Channel names and mute status change every so often
    }
}, 10000);

// Every 125 seconds, check if there are any sockets connected. If so, we want to refresh bus information
setInterval(async () => {
    const sockets = await io.fetchSockets();
    if (mixer && sockets.length > 0) {
        mixer.requestBusNames();
    }
}, 125000);


server.listen(httpPort, () => {
  logger.info(`Spawned HTTP server on port ${httpPort}`);
  const availableUris = Object.values(networkInterfaces)
    .flat()
    .filter((iface: any) => iface.family === 'IPv4')
    .filter((iface: any) => iface.address !== '127.0.0.1')
    .map((iface: any) => `http://${iface.address}:${httpPort}`);
  logger.warn(`Access this application via browser at: \n${availableUris.join(' OR \n')}`);
  if (process.env.IS_DOCKER === '1') {
    logger.warn('This application is running in a Docker container. You will need to forward the port to your host machine.');
  } else {
    qrcode.generate(availableUris[0]);
  }

});

process.on('uncaughtException', (err) => {
  logger.error('Unhandled Exception. This application cannot recover and will exit in 5 seconds:', err);
  setTimeout(() => {
    process.exit(1);
  }, 5000);
});

process.on('unhandledRejection', (err) => {
  logger.error('Unhandled rejection. This application cannot recover and will exit in 5 seconds:', err);
  setTimeout(() => {
    process.exit(1);
  }, 5000);
});
