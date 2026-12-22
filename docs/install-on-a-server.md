# SAM on your own server

SAM is made for a Mac, but its server part is a plain Node program. You can run it on a Linux
server of your own, without any cloud service. You look after that server yourself: its
updates, its backups and who can sign in to it.

## What works only on a Mac

- SAM's own AI. On a server, start SAM with `--model none`, or install Ollama beside it and
  give the name of a model that you have there.
- Writing down recordings of calls (it uses a program in SAM.app).
- The Keychain. A server keeps the key for your saved passwords in a file (`SAM_KEY_FILE`).
  Anyone who can read that file and SAM's folder can read those passwords.
- The check whether the disk is encrypted. Ask whoever rents you the server.
- Opening and updating SAM as an app. Here you replace its files yourself.

## You need

- A Linux server (x64 or arm64) with Node 24, or with Podman or Docker.
- A web address of your own that points to the server, and Caddy (free) for HTTPS.

## 1. Put SAM on the server

On a computer with this project: `npm ci`, then `npm run bundle`. That makes the folder
`dist-app`. Copy it to the server as `/opt/sam`.

As a service:

    sudo useradd --system --home /var/lib/sam sam
    sudo cp packaging/server/sam.service /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now sam

Or as a container, in the folder `packaging/server`: `docker compose up -d --build`.

## 2. Set it up before anyone else can reach it

SAM answers only on the server itself. Reach it from your own computer through SSH:

    ssh -L 4100:127.0.0.1:4100 you@your-server

Leave that open, go to http://127.0.0.1:4100 and make the owner's sign-in. Then, under Your
sign-in, turn on two-step sign-in. Without it nobody can sign in from outside.

## 3. HTTPS in front

Put your address in `packaging/server/Caddyfile`, copy it to `/etc/caddy/Caddyfile` and run
`sudo systemctl reload caddy`. Let the server's firewall accept only ports 22, 80 and 443.

Your address now answers "Not found". That is right: the way in is closed.
To open it, still through SSH, go to Settings, then Phones and other computers, and type your
address under "From elsewhere". You can close it there at any time.

## 4. Backups

SAM makes a backup of its own every day, in its folder. Keep copies away from the server too:
set up Copies and old data in Settings. Keep a copy of `connection.key` somewhere else than
the backups. Without it you must type your saved passwords again.

Try once whether you can put a backup back. After that, every way in from outside is closed
again, until you open it.

## 5. Updates

Make a backup, stop SAM, replace `/opt/sam` with the new `dist-app`, and start SAM:

    sudo systemctl stop sam
    sudo mv /opt/sam /opt/sam-old && sudo cp -r dist-app /opt/sam
    sudo systemctl start sam

If it does not start, stop it, put `/opt/sam-old` back and restore the backup, because a newer
SAM may have changed the database. Keep the server's own system and Caddy up to date as well.
