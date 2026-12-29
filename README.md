<img src="public/icons/logo.svg" alt="Sentry logo: a location pin sending out a signal" width="96">

# Sentry

One SOS button for the people you trust. Hold it for 3 seconds, let go, and everyone in your group gets an alarm on their phone, an email, and your exact location.

Free, no ads, no app store. It installs from the browser on Android and iPhone: **https://sentry.stefanvasilescu.com**

| Ready | Hold for 3 seconds | Let go to send |
|:---:|:---:|:---:|
| <img src="docs/screenshots/home.png" width="240" alt="A large red SOS button on yellow"> | <img src="docs/screenshots/holding.png" width="240" alt="The button pressed, counting down"> | <img src="docs/screenshots/armed.png" width="240" alt="The button says Let go"> |
| **What your group gets** | **Where you are** | **What you see** |
| <img src="docs/screenshots/alarm.png" width="240" alt="Full-screen alarm: Ana needs help"> | <img src="docs/screenshots/alert.png" width="240" alt="Location, Maps link and who has seen the SOS"> | <img src="docs/screenshots/sent.png" width="240" alt="SOS sent, with who has seen it"> |
| **Install** | **Invite by code or email** | **Check your phone** |
| <img src="docs/screenshots/install.png" width="240" alt="Install instructions"> | <img src="docs/screenshots/group.png" width="240" alt="Group members and invitation code"> | <img src="docs/screenshots/phone.png" width="240" alt="Alarm and location status, with a test button"> |

## Install it on a phone

- **Android:** open the address in Chrome and tap **Install the app**.
- **iPhone (iOS 16.4 or newer):** open the address in Safari, tap Share, then **Add to Home Screen**. Alarms only work from the Home Screen app, not from a Safari tab.

Then create an account, turn on alarms, allow location, and create or join a group. **This phone** has a test button.

## How an SOS works

1. Letting go before 3 seconds sends nothing. After 3 seconds, however the press ends (finger lifted, slid off, a call coming in), it sends.
2. The phone retries until the server confirms, also after the app is closed and opened again. Retries never send twice.
3. Everyone who shares a group with you gets a notification and an email. If GPS has no position within 2 seconds, the alarm goes out without one and the location follows.
4. The notification repeats for about five minutes, until each person taps **I've seen it**. You see who has.
5. Your location keeps updating while your app is open. **I'm safe** ends the SOS, tells everyone, and stops sharing.

### What the sound can and cannot do

| | App open | Phone locked or app closed |
|---|---|---|
| Android | Full siren | Notification sound, repeated. Can be set to the Sentry siren and to override Do Not Disturb: see **This phone → Make it loud** |
| iPhone | Full siren, also in silent mode | The iPhone's own notification sound, repeated. Silent mode and Focus can mute it |

Phones do not let web apps play their own sound while closed or break through silent mode the way RO-Alert does. That needs a native app and, on iPhone, Apple's permission for critical alerts.

Sentry does not contact the emergency services. In danger, call **112**.

## Run it locally

Needs Node 22.13 or newer.

```bash
npm install
npm start          # http://localhost:4178
npm test           # needs: npx playwright install chromium
```

Without a `.env`, emails (including sign-up codes) are printed in the terminal. To send real ones, copy `.env.example` to `.env` and fill it in. `.env` is never committed.

`npm run assets` rebuilds the icons and the siren (needs ffmpeg). `npm run screenshots` retakes the pictures above.

## Deploy

For Debian or Ubuntu, with the domain already pointing at the server and ports 80 and 443 open. Commit first: only committed files are deployed.

```bash
bash deploy/deploy.sh root@your-server
```

On Windows, run it from Git Bash. If SSH is not on port 22, put `SSH_PORT=2222` in front.

The script installs what is missing (nginx, certbot), gives Sentry its own user and its own copy of Node, gets an HTTPS certificate, adds an nginx site and starts the service. Other sites on the server are left alone. Run it again to update: it backs up the database first, and goes back to the previous version if the new one does not start.

The first deploy uploads your local `.env`. Later ones keep the server's settings; add `--env` at the end to replace them.

| On the server | |
|---|---|
| Logs | `journalctl -u sentry -f` |
| Settings | `/etc/sentry/sentry.env`, then `systemctl restart sentry` |
| Database | `/var/lib/sentry/sentry.db` |
| Backups | `/var/backups/sentry`, last 10 deploys |

Keep the database: it holds the keys that phones subscribed with. Without it, every phone has to open the app once before it gets alarms again.

## How it is built

- `server/`: Node, Express and SQLite. The API is under `/api`. `alerts.js` holds the SOS logic.
- `public/`: the app, in plain JavaScript with no build step. `sw.js` receives alarms while the app is closed.
- `deploy/`: the nginx site, the systemd service and the deploy scripts.

Passwords are hashed with scrypt. Locations are visible only to your group, only while an SOS is active, and are deleted with the alert after 7 days.

## License

Copyright (C) 2026 Stefan Vasilescu. Licensed under the [GNU AGPL v3](LICENSE): you may use, change and share Sentry, but if you share or host a changed version, you must offer its source under the same license.

The font is [Barlow](https://github.com/jpt/barlow), under the [SIL Open Font License](public/fonts/OFL.txt).
