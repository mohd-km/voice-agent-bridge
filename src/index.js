import { readConfig } from './config.js';
import { createBridgeServer } from './server.js';

const config = await readConfig();
const server = createBridgeServer(config);

server.listen(config.port, config.host, () => {
  console.log(`Listening on http://${config.host}:${config.port} (${config.carrier} -> ${config.voice})`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
