import { describe, expect, it } from "vitest";
import { framed } from "./page-frame";

const HEAD = '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n';

describe("the frame of a page", () => {
  it("is put around a few lines, with plain looks", () => {
    const page = framed("<h1>Lantern evening</h1>\n<p>From 5\u202fpm</p>", "Lamps & <more>");
    expect(page.startsWith(`<!doctype html>\n${HEAD}<title>Lamps &amp; &lt;more&gt;</title>\n<style>\n`)).toBe(true);
    expect(page.endsWith("</style>\n<h1>Lantern evening</h1>\n<p>From 5\u202fpm</p>")).toBe(true);
  });

  it("goes into the head that is there, in front of everything else", () => {
    expect(framed('<!DOCTYPE html>\n<html lang="de"><head><title>Hallo</title></head><body class="x">Hi</body></html>', "Seite"))
      .toBe(`<!DOCTYPE html>\n<html lang="de"><head>${HEAD}<title>Hallo</title></head><body class="x">Hi</body></html>`);
    expect(framed("<html><body style='color:red'>Hi</body></html>", "Seite")).toBe(`<!doctype html>\n<html>${HEAD}<title>Seite</title>\n<body style='color:red'>Hi</body></html>`);
  });

  it("leaves a page alone that has everything", () => {
    const whole = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Shop</title><link rel="stylesheet" href="style.css"></head><body>Hi</body></html>';
    expect(framed(whole, "Other")).toBe(whole);
  });
});
