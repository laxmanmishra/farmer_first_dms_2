# Farmer First DMS v2

Dealer management system for a tractor and implement dealership: enquiries, quotations, deals, delivery, service, spare parts, stock, insurance, HR and accounts.

| File | What it is |
|---|---|
| `public/index.html` | The whole app (HTML, CSS and JavaScript, English and Hindi) |
| `server.js` | The server: login, saving, live updates between employees, photos, daily backups |
| `data/dms.db` | The database (SQLite). Made by the server at the first start. It is **not** in this repository |

It needs Node.js 22.13 or newer. There are no other packages to install.

## Start

1. Install Node.js 22 from https://nodejs.org
2. In this folder run:

   ```
   node server.js
   ```

3. Open `data/FIRST_LOGIN.txt`. It has the Owner's ID (`E001`) and a temporary password.
4. Open http://localhost:3000, sign in and set your own password.
5. Add employees in the app. The app shows a temporary password for each one.

Other computers and phones in the same office network open `http://ADDRESS-OF-THIS-COMPUTER:3000`.

## Bring the data from the browser edition

1. In the browser edition open Backup and Restore as Owner or General Manager and save a backup file.
2. Before the first start of the server, with an empty `data` folder, run:

   ```
   node server.js import dms_v2_backup_2026-12-29.json
   ```

Employees who already set their own password keep it. The others get a temporary password in `data/FIRST_LOGIN.txt`.

## Use from outside the office

Put the server behind HTTPS (for example Caddy, Nginx or a hosting service that gives HTTPS) and set `TRUST_PROXY=1`. Do not open port 3000 to the internet without HTTPS, because passwords would travel unprotected. Working offline on phones also needs HTTPS.

With Docker:

```
docker build -t dms-v2 .
docker run -d --name dms -p 3000:3000 -v dms-data:/data --restart unless-stopped dms-v2
```

## Settings

| Name | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | Port |
| `HOST` | 0.0.0.0 | Address to listen on. Use 127.0.0.1 behind a proxy on the same computer |
| `DATA_DIR` | ./data | Folder of the database and backups |
| `TZ` | Asia/Kolkata | Time zone |
| `OWNER_ID`, `OWNER_NAME` | E001, Owner | Used only at the first start |
| `TRUST_PROXY` | off | Set to 1 behind an HTTPS proxy |
| `KEEP_BACKUPS` | 14 | How many daily backups to keep |

## Backups

The server saves one copy of the database every day in `data/backups`. Copy that folder to another computer or drive regularly, because a copy on the same disk does not help if the disk fails.

To go back to a backup: stop the server, delete `data/dms.db-wal` and `data/dms.db-shm` if they are there, replace `data/dms.db` with the backup file, start the server.

## Lost password

```
node server.js reset E001
```

This gives a new temporary password and turns off two-step sign-in for that employee.

## The database

| Table | Holds |
|---|---|
| `records` | All business data. One row for each record: `c` = kind (farmers, enq, acv, ...), `k` = record number, `v` = the record as JSON, `rev` = change number |
| `history` | The earlier version of every changed or deleted record, with who and when |
| `users` | Password hashes and two-step sign-in |
| `sessions`, `counters`, `photos`, `apikeys`, `meta` | Logins, record numbers, photos, keys for other software, settings |

Example, all farmers of one village:

```
SELECT k, json_extract(v,'$.name') FROM records WHERE c='farmers' AND json_extract(v,'$.village')='Dhamdha';
```

## Who can do what

The server itself checks the important rules: only the Owner approves payments, only the Head Accountant or Owner pays them, only the General Manager or Owner approves customer receipts and deal terms, the petty cash limit, employee roles, and that salaries are sent only to the employee, HR, accounts, the General Manager and the Owner. The other limits are applied by the app's pages.
