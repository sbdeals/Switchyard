import { describe, expect, it } from "vitest";
import { coverSpoken } from "./spoken";

/** What well-known programs print when they make up a password, and what must be gone from it. */
const SPOKEN: [line: string, secret: string][] = [
  ["2026/12/26 19:00:00 User 'admin' initialized with randomly generated password: Sl_xsaTr4AXluaK5", "Sl_xsaTr4AXluaK5"],
  ["The WebUI administrator password was not set. A temporary password is provided for this session: 9cJ2hHqjm", "9cJ2hHqjm"],
  ["2026-12-26T19:00:00.000000Z 1 [Note] [MY-010454] [Server] A temporary password is generated for root@localhost: k%dP2ah!Qx+w", "k%dP2ah!Qx+w"],
  ["2026-12-26 19:00:00+00:00 [Note] [Entrypoint]: GENERATED ROOT PASSWORD: Axegh3kAJyDLaRuBemecis&eShOs", "Axegh3kAJyDLaRuBemecis&eShOs"],
  ["Please use the following password to proceed to installation:\n\na8b2c3d4e5f60718293a4b5c6d7e8f90\n\nThis may also be found at: /var/jenkins_home/secrets/initialAdminPassword", "a8b2c3d4e5f60718293a4b5c6d7e8f90"],
  ["ℹ️  Password for the elastic user (reset with `bin/elasticsearch-reset-password -u elastic`):\n  lhQpLELkjkrawaBoaz0Q\n\nℹ️  HTTP CA", "lhQpLELkjkrawaBoaz0Q"],
  ["• Copy the following enrollment token and paste it into Kibana in your browser (valid for the next 30 minutes):\n  eyJ2ZXIiOiI4LjAuMCIsImFkciI6WyIx\n", "eyJ2ZXIiOiI4LjAuMCIsImFkciI6WyIx"],
  ["[i] Assigning random password: aBcD1234", "aBcD1234"],
  ["The admin password has been updated to:\nk7dm2x9q", "k7dm2x9q"],
  ["Bootstrap Password: 7xk2p", "7xk2p"],
  ["Unseal Key: hVq0f6n1Yw2Qy8U0J6d2=\nRoot Token: hvs.kq2n8zPmx1", "hVq0f6n1Yw2Qy8U0J6d2="],
  ["Unseal Key: hVq0f6n1Yw2Qy8U0J6d2=\nRoot Token: hvs.kq2n8zPmx1", "hvs.kq2n8zPmx1"],
  ["WARNING: Detected default credentials 'minioadmin:minioadmin', we recommend", "minioadmin:minioadmin"],
  ["Auto-generated pass = \"q8Zk2mLx9\". Setting in db...", "q8Zk2mLx9"],
  ["***    Password: 3f9a7c21bb   ***", "3f9a7c21bb"],
  ["Initial User Password: Zk29mQx1", "Zk29mQx1"],
  ["STATEMENT:  create role mailer password 'Plum-Cake-7741-tray'; alter role nobody password 'Plum-Cake-7741-tray'", "Plum-Cake-7741-tray"],
  ["{\"user\":\"admin\",\"adminPassword\":\"hugo1\",\"port\":3000}", "hugo1"], ["{\\\"password\\\":\\\"hugo1\\\",\\\"port\\\":3000}", "hugo1"],
  ["login with user=admin password=hugo1,port=3000", "hugo1"], ["admin password => hugo1", "hugo1"], ["credentials: admin / hugo1", "hugo1"],
  ["password: x", ": x"], ["Password is sourdough", "sourdough"], ["token: x", ": x"], ["token=x", "=x"], ["secret: hunter2, retries: 3", "hunter2"],
  ["api key: abc-def", "abc-def"], ["API_KEY = abcdef", "abcdef"], ["apiKey: 'abcdef'", "abcdef"], ["password: 'four words you must know'", "words"], ["license key: ABCD-EFGH-IJKL", "ABCD-EFGH-IJKL"],
  ["Your setup code 123-45-678 is ready", "123-45-678"], ["scan this: 123-45-678", "123-45-678"], ["Setup code: 12345678", "12345678"], ["Manual pairing code: 34970112332", "34970112332"],
  ["The door code is 48151", "48151"], ["pin 2718", "2718"], ["passphrase: correct horse battery staple", "horse"], ["Your recovery phrase is: apple tree river stone", "river"],
  ["User password set to: hugo1", "hugo1"], ["The password for admin is hugo1", "hugo1"], ["Passwort: hugo1", "hugo1"],
  ["Created admin user with email admin@example.com and password hugo12", "hugo12"], ["login: admin password: a,b;c", "a,b;c"],
  ["exec redis-server --requirepass wn3k8dzq5tya --port 6379", "wn3k8dzq5tya"], ["mailer --smtp-password sourdough --to x", "sourdough"], ["mysql -u root --password=sourdough", "sourdough"],
  ["session eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbm5hIn0.c2lnbmF0dXJl accepted", "eyJzdWIiOiJhbm5hIn0"],
];

/** Lines about passwords in which none stands. An assistant needs every one of them to find out what is wrong. */
const TALK = `FATAL:  password authentication failed for user "shop"
Access denied for user 'shop'@'172.18.0.5' (using password: YES)
Password stored to /etc/gitlab/initial_root_password. This file will be cleaned up in 24 hours
Your admin user password is located in /nexus-data/admin.password on the server.
password is required
Password is too short
token is invalid
The token has expired
secret is not set
JWT_SECRET environment variable is not set
SyntaxError: Unexpected token '<', "<!DOCTYPE "... is not valid JSON
SyntaxError: Unexpected token } in JSON at position 4
SyntaxError: Unexpected token: string
Error: secretOrPrivateKey must have a value
Missing required environment variable: DB_PASSWORD
token: undefined
password: null
password: ***
"password":"***"
{"password":"This field is required."}
password: 'must not be empty'
"password": "Must be at least 8 characters"
token: expected string, got number
auth: token: signature is invalid
grant_type=refresh_token
token_type: bearer
max_tokens: 4096
usage: prompt tokens: 12, completion tokens: 40
CSRF token: missing
pass: 12, fail: 0
bypass: false
proxy_pass http://backend:3000;
exit code: 1
error code: 1045
status code: 401
encryption key: not configured
No encryption key found - Auto-generating and saving to: /home/node/.n8n/config
Loading WEBUI_SECRET_KEY from file, not provided as an environment variable.
secret: /run/secrets/db_password
private key: /etc/ssl/private/key.pem
const token = req.headers.authorization
password: process.env.DB_PASSWORD,
Created superuser "admin" with provided password.
primary key: id
public key: ssh-ed25519
Add OAuth access token to user_auth
plain text \`ADMIN_TOKEN\` which is insecure
(WORDPRESS_DB_HOST WORDPRESS_DB_NAME WORDPRESS_DB_PASSWORD WORDPRESS_DB_USER)
password reset link sent to 3 people
token refresh took 120ms
password hash algorithm: argon2id
the api key was rejected by the server: 401 Unauthorized
fe_sendauth: no password supplied
"GET /password HTTP/1.1" 200 615
A verification code was sent to anna@example.com`.split("\n");

describe("a password that an app made up and wrote into its log", () => {
  it.each(SPOKEN)("is covered: %j", (line, secret) => {
    const shown = coverSpoken(line);
    expect(shown).toContain("***");
    expect(shown).not.toContain(secret);
  });
  it("leaves everything around it", () => {
    expect(coverSpoken(SPOKEN[0][0])).toBe("2026/12/26 19:00:00 User 'admin' initialized with randomly generated password: ***");
    expect(coverSpoken("The password for admin is hugo1. Sign in at http://localhost:8080")).toBe("The password for admin is ***. Sign in at http://localhost:8080");
  });
  it.each(TALK)("isn't seen where there is none: %s", (line) => {
    expect(coverSpoken(line)).toBe(line);
  });
});
