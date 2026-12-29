import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DomainStatus } from "./DomainStatus";

const shown = (host: string) => renderToStaticMarkup(createElement(DomainStatus, { serviceType: "application", serviceId: "app", domainId: "one", host, https: false, path: null }));

it("doesn't call an address broken that only a browser on this computer can open", () => {
  expect(shown("shop.localhost")).toContain("This address opens only in a browser on the computer that runs Switchyard.");
  expect(shown("shop.localhost")).not.toContain("Domain health");
  expect(shown("shop.localhost.example.com")).toContain("Domain health");
});
