import { createApp } from './app.js';
import { openDb } from './db.js';
import { createTransport } from './mail.js';

const { PORT = 4178, HOST = '127.0.0.1', DATA_DIR = './data' } = process.env;
const publicUrl = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

const db = openDb(DATA_DIR);
const transport = createTransport(process.env);
transport.verify().then(
  () => console.log('Email is ready.'),
  (err) => console.error(`EMAIL IS NOT WORKING: ${err.message}`),
);

const { app, alerts, closeStreams } = createApp({
  db, transport, publicUrl, mailFrom: process.env.MAIL_FROM || `Sentry SOS <${process.env.SMTP_USER || 'sentry@localhost'}>`,
});
const stopLoop = alerts.startLoop();
const server = app.listen(Number(PORT), HOST, (err) => {
  if (err) throw err;
  console.log(`Sentry is running at ${publicUrl} (listening on ${HOST}:${PORT}).`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopLoop();
    closeStreams();
    server.close(() => { db.close(); process.exit(0); });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
