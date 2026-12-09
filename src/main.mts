import { VoiceServer } from './server.js';

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535');
}

const voiceServer = new VoiceServer(port);
await voiceServer.start();

function shutdown(): void {
  voiceServer.stop().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
