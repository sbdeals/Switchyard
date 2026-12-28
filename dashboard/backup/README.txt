This folder is a copy of everything that ran on your computer
=============================================================

Your apps and their settings, every database, every app's saved data, and
Switchyard's own notes. It was made at the time in the folder's name, in
universal time (UTC). Models that think on your own computer aren't in here,
because Switchyard downloads them again. Films that you put in aren't either,
because they are too big to be copied every night.

It also holds passwords and keys, as they are. Whoever can read this folder can
read them, so keep it in a safe place.


Does Switchyard still open?
---------------------------
Then you don't need these files. Open Switchyard, go to Settings, then Backups,
and choose "Put it back" next to this copy. That also helps when your apps don't
start anymore: choose "Everything" there.


Switchyard doesn't open or lets nobody in, or this is a new computer
--------------------------------------------------------------------
1. Install Docker, if it isn't there. On Linux, this line does it:

       curl -fsSL https://get.docker.com | sudo sh

   On a Mac or on Windows, install Docker Desktop from docker.com and start it.

2. Open a terminal in this folder and type:

       sudo bash restore.sh

   (On a Mac: without "sudo". On Windows: in a WSL window.)

3. It tells you what it will do and asks before it starts. The computer has to
   be on the internet, because the programs themselves are downloaded again.

If apps are on this computer already, everything in them that is newer than this
copy will be gone. So if you can still copy something out of them, do that first.

If the power goes off in the middle, it goes on by itself as soon as the computer
is on again. If something is still missing after that, start restore.sh again. It
then asks whether to do only the rest.

Your apps come back with the addresses, passwords and data they had. Sign in with
the email and password from that time. If you used two-step sign-in, it works with
the same phone.


Taking out a single thing by hand
---------------------------------
parts.tsv          what is in here
apps.tsv           what the apps are called
volumes/*.tar      the files of one app: unpack the one that ends in .1.tar, then
                   the one that ends in .2.tar over it (it has what changed last)
etc-dokploy.*.tar  what Dokploy keeps for your apps, also what they have in folders
                   beside their compose file. Unpack .1.tar, then .2.tar over it
databases/*        dumps: .pgdump for pg_restore, .sql.gz for mysql or mariadb,
                   .mongo.gz for mongorestore --archive --gzip
SHA256SUMS         "sha256sum -c SHA256SUMS" tells whether the files are intact
tested.tsv         how the test of this copy ended
