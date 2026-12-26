# Autolith Web

A responsive, mobile-installable PWA client for an Autolith world server. The Node bridge speaks the native Autolith client protocol (version 2) over the loopback connection supplied by `autolith client`, and exposes an HTTP + Server-Sent Events API to the browser.

## Run

Requirements:

- `autolith` 0.77.7 (or a compatible release) on `PATH`
- Node.js 20 or newer

From this directory:

```sh
./start.sh
```

The bridge starts on <http://127.0.0.1:8787/> and launches through `autolith client -- node server.mjs`, so the existing world server is used or started as needed. Open the URL in a browser.

Options after `start.sh` are passed to `server.mjs`:

```sh
./start.sh --port 8787 --host 0.0.0.0
./start.sh --cert /path/cert.pem --key /path/key.pem
```

### Install as an app

The app ships a web manifest, service worker and icons. On desktop Chrome/Edge, use the install icon in the address bar. On Android, use **Add to Home screen** / **Install app**. On iOS, use **Share → Add to Home Screen**.

Service workers and installation require a secure context: `http://localhost` and `http://127.0.0.1` are treated as secure by browsers. For a phone on the LAN, use HTTPS (provide `--cert`/`--key` or put the bridge behind a TLS reverse proxy). The world endpoint is a trusted loopback service, so anyone who can reach the bridge has full control over it; do not expose it to an untrusted network without an authenticated TLS proxy.

## Features

- World catalogue/sidebar with workspace grouping, activity previews, filtering, inbox/open/new/latest channel actions
- Channel transcript streamed live from the world server: messages, thoughts, tool calls/results, notices, Lisp input/output, compaction and streaming append/replace records
- History paging with **Load older messages**
- Composer with prompt/Lisp detection (`(form)` is sent with `:evaluate`), queue and steer modes, image uploads, input history, path/mention completion
- Turn interruption, queued-input cancellation and live queue display
- State header: activity, turn state/token, provider/model/effort, permission mode, git branch, token usage/context meter, goals, plans, activities, judgments and annealing progress
- Approval and restart-debugger interaction cards, including choices, answer schemas, full-detail loading and cancellation
- Commands and tools dialog backed by `:operations`, plus command/tool `:invoke`
- Settings and model selector backed by `:settings` and `:models`, including permission mode changes
- Facts browser, search, create/edit and forget
- Jobs list, detail, structured/text transcripts and cancellation
- Authentication provider browser with API-key entry and browser/device-code sign-in challenges and polling
- Onboarding state and acknowledgement recording
- Resource reader (`:resource`)
- Channel actions: pause, resume, park, detach, wake, close, snapshot reload
- World status and quiesce/stop actions

## How it works

- `server.mjs` launches under `autolith client` and reads the endpoint frame from standard input.
- `lib/sexp.mjs` implements the length-prefixed S-expression framing used by the native protocol.
- `lib/bridge.mjs` maintains the world connection, operation/request identifiers, subscriptions, channel state, transcript merging and reconnection-safe snapshots.
- `public/` contains the vanilla JavaScript PWA; there are no runtime npm dependencies.
- The bridge opens one writable channel subscription per opened channel and broadcasts normalized channel events to browser SSE clients.

## Files

```
server.mjs          HTTP/SSE bridge and API
lib/sexp.mjs        S-expression parser/serializer and JSON conversion
lib/bridge.mjs      Native protocol client, channel sessions and mutation helpers
public/index.html   App shell
public/app.js       Frontend logic and dialogs
public/style.css    Responsive dark/light styling
public/manifest.webmanifest
public/sw.js        Service worker app-shell cache
public/icons/       PWA icons
start.sh            Launcher using autolith client
tools/make-icons.mjs  Regenerates the PNG icons with Node
```

## Notes

- `start.sh` uses `autolith client -- node server.mjs`; if the world server is not running, `autolith client` asks the launcher to start it first.
- The bridge keeps the same client protocol operation scope for its lifetime. If the world server restarts, reload the bridge; the UI shows a disconnected indicator if the stream closes.
- Client-side evaluation of Lisp in the browser process is not negotiated; channel Lisp evaluation is still available through the composer and `:evaluate`.

## License

AGPL-3.0-or-later
