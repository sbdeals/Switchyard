/** A certificate is renewed by itself weeks before its end. One that ends within days is in trouble. */
import "server-only";
import { moment } from "../backup/words";
import { findTraefik } from "../docker";
import type { AppDomain } from "../dokploy";
import { domainsOf, targetOf } from "../gateway/workspace";
import { evidence, lastMoments } from "./evidence";
import { closeIncident, notOver, openIncident } from "./incidents";
import { watch, type WatchedApp } from "./memory";
import type { PageCheck } from "./page-check";

const DAY_MS = 86_400_000;
const WARN_DAYS = 7;

export async function lookAtCertificate({ service }: WatchedApp, { host }: AppDomain, { certificateEnds: ends }: PageCheck): Promise<void> {
  watch().certificates.set(host, Date.now());
  if (ends === null) return;
  const fingerprint = `certificate:${host}`;
  const left = ends - Date.now();
  if (left >= WARN_DAYS * DAY_MS) return closeIncident(fingerprint, `The certificate of ${host} was renewed`);
  const over = left <= 0;
  const days = Math.round(left / DAY_MS);
  const news = {
    kind: "certificate" as const, fingerprint, target: targetOf(service),
    title: over ? `The certificate of ${host} has ended` : `The certificate of ${host} ends ${left < DAY_MS ? "within a day" : `in ${days} day${days === 1 ? "" : "s"}`}`,
    detail: `${over ? "Browsers warn" : "After that, browsers warn"} everybody who opens this address of “${service.name}”. Certificates are renewed by themselves weeks before their end, so something keeps this one from being renewed.`,
  };
  if (notOver().some((one) => one.fingerprint === fingerprint)) return void await openIncident(news);
  // Traefik gets the certificates and writes down why it couldn't, for all apps.
  const moments = await lastMoments(await findTraefik().catch(() => null), { lines: 400 });
  const others = [...watch().apps.values()].flatMap((app) => domainsOf(app.service)).map((address) => address.host).filter((other) => other !== host);
  const log = moments.log.split("\n").filter((line) => /acme|certificate/i.test(line) && !others.some((other) => line.includes(other)));
  await openIncident({
    ...news,
    evidence: evidence({
      facts: [`The certificate of ${host} ends on ${moment(ends)}.`],
      name: "the router about certificates",
      moments: { ...moments, log: log.slice(-15).join("\n") },
    }),
  });
}
