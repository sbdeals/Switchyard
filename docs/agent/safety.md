# Agent access and recovery

## Two-step sign-in

Open **Agent → Settings → Sign-in → Turn it on**. Enter your password,
scan the image with your authenticator app and enter the six-digit code.
Store the ten spare codes somewhere private that you can reach without your
phone. Each code works once.

If you lose a device, use **Sign them out** in **Sign-in** to end other
sessions. Set up your replacement phone before you run out of spare codes.

## A lost phone

Sign in with a spare code. Use another spare code and your password to turn
off two-step sign-in, then turn it on again with your new phone.

If you have no codes left, an administrator can reset two-step sign-in on
the computer running Switchyard. Open a terminal there, using PowerShell
on Windows. On Linux, put `sudo` before both occurrences of `docker` if
your installation requires it.

```bash
docker exec -w /app $(docker ps -qf is-task=true -f label=com.docker.swarm.service.name=dokploy) node -r dotenv/config dist-server/reset-2fa.mjs
```

Your password alone will work again. Enable two-step sign-in again as soon
as you regain access.

## A forgotten password

On the computer where you set up Switchyard, the following command displays
the saved administrator password. Keep the terminal output private.

```bash
npx switchyard-cli@latest config get adminPassword
```

If the password has changed, an administrator can reset it on the server.
For a different account, append a space and its email address. On Linux,
use `sudo` before both occurrences of `docker` if needed.

```bash
docker exec -w /app $(docker ps -qf is-task=true -f label=com.docker.swarm.service.name=dokploy) node -r dotenv/config dist-server/reset-password.mjs
```

After resetting the owner's password, update the saved password at the
prompt. Use **Sign them out** if someone else might still have access.

```bash
npx switchyard-cli@latest config set adminPassword
```

## Walls

**Agent → Settings → Walls** lists projects and the apps that can reach one
another. Review dependencies before isolating a project. A published port
can still let someone reach an app directly. Check the warnings for each
project and review its public addresses separately.

## Backups

In **Agent → Settings → Backups**, choose **Make a copy now** or turn on
nightly copies. Check the test result for the copy you plan to use. Keep
a separate copy on another disk so that losing the original disk does
not also cost you the backup.

### What is in one

An Agent backup can include application storage, database dumps, settings,
conversations, passwords and keys. Keep it private. Check the exclusions
shown with the copy. Back up your own shared folders and home kit films
separately.

## When Switchyard doesn't open, or lets nobody in

If only your account is affected, try the steps for [a lost phone](#a-lost-phone)
or [a forgotten password](#a-forgotten-password) first.

1. On the computer running Switchyard, try `npx switchyard-cli@latest up`.
2. If Agent still opens, use **Settings → Backups → Put it back**. Choose the
   smallest restore that covers the problem and read the impact summary.
3. If the dashboard is unavailable, locate a trusted Agent backup containing
   `README.txt` and `restore.sh`. The default location on Linux is
   `/var/lib/switchyard/backups`. Docker Desktop keeps copies in the
   `switchyard-backups` volume unless you chose a folder. Export the backup
   to a private folder before running the script.

**A full restore replaces newer data, accounts and passwords with the ones
in the backup.** Save any newer files you need before continuing. Follow
the instructions in that backup's `README.txt`. Run `sudo bash restore.sh`
from its folder on Linux, `bash restore.sh` on macOS, or use a WSL terminal
on Windows. Read the confirmation carefully before proceeding.
