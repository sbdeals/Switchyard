import { expect, it } from "vitest";
import { htmlText } from "./html-text";

it("keeps visible text, spacing and entities from a document or a highlighted snippet", () => {
  expect(htmlText("<head><title>Title</title></head><body><p>Gate<b>way</b> &amp; <i>server</i></p><p>unavailable</p></body>"))
    .toBe("Gateway & server unavailable");
  expect(htmlText("Match &#x27;<mark>123</mark>&#39; &nbsp;here")).toBe("Match '123' here");
});

it("ignores hidden content, quoted markup and malformed end tags", () => {
  expect(htmlText('<div title="5 > 4">offline</div><iframe>unrelated</iframe><style>hidden</style><!-- comment --><script>still hidden'))
    .toBe("offline");
  expect(htmlText("<b>".repeat(2_000) + "ok")).toBe("ok");
});
