# Muse Folder Bridge

Live sync server between Sam's phone folder (Muse Folder app, folder7+)
and Muse. Pure Node, no dependencies.

- Phone pairs with a 6-digit code shown in the app; Muse claims the code.
- Phone pushes the chosen folder's index + file contents (5 MB per file cap).
- Muse reads the mirror and queues changes (write/create/delete/mkdir/rename).
- Phone pulls changes and applies them only under Sam's Folder Connector
  permission rules (Ask / Allow / Deny per action), with backup first.

Run: `node server.js` (PORT env, default 10000). Health: `GET /healthz`.
State: memory + `data.json` (ephemeral on Render free tier; phone re-syncs).
