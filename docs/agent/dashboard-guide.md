# App addresses in Agent

Open **Agent → Apps**, choose an app and check the address on **Overview**.
An address ending in `.localhost` opens only on the computer running the app.
A private network address such as `192.168.1.20` usually works only on your
home or office network.

## So that your customers can open it

1. Choose a server that customers can reach over the internet. Its web router
   needs to accept traffic on ports 80 and 443. Keep the dashboard and database
   ports private.
2. In your DNS settings, point an **A** record for a name such as
   `bakery.example.com` at the server's public IPv4 address.
3. In the app's **Networking** tab, open **Add a domain**. Enter the name
   and the port where the app listens inside its container. Choose
   **Let's Encrypt**, then **Add**. If Dokploy needs a contact email for
   certificates, enter it under **Settings → Web Server** in Dokploy.
4. Once DNS updates, open `https://bakery.example.com` from a device outside
   your network. A phone on mobile data works well for this check.

Anyone who knows the public address can try to open the app. If only certain
customers should have access, require them to sign in before you publish it.

See the [dashboard guide](../dashboard-guide.md) for other ways to manage apps.
