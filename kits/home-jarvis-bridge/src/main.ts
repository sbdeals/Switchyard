import { createApp } from './server.js';

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3002);
const app = await createApp(process.env);
app.server.listen(port, host, () => console.log('Home Jarvis Bridge listening on ' + host + ':' + port));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
