// The `xmlText` cases are ported from convex-objects 0.1.2
// (src/shared/xml.test.ts), same author, Apache-2.0.
import { describe, expect, test } from "vitest";
import { xmlBlocks, xmlChild, xmlChildText, xmlItems, xmlText } from "./xml.js";

// Globbed rather than named, so no provider's name appears in src/shared:
// the one recorded instance listing in test/fixtures.
const [instances] = Object.values(
  import.meta.glob<string>("../../test/fixtures/*/describeInstances.xml", {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);
if (instances === undefined) throw new Error("fixture missing");

const doc = xmlChild(instances, "DescribeInstancesResponse") ?? "";
const allInstances = xmlItems(doc, "reservationSet").flatMap((r) =>
  xmlItems(r, "instancesSet"),
);
const byId = (id: string) => {
  const found = allInstances.find((i) => xmlChildText(i, "instanceId") === id);
  if (found === undefined) throw new Error(`no instance ${id}`);
  return found;
};

describe("nested item sets", () => {
  test("two reservations hold two instances, in any order", () => {
    expect(xmlItems(doc, "reservationSet")).toHaveLength(2);
    expect(
      allInstances.map((i) => xmlChildText(i, "instanceId")).sort(),
    ).toEqual(["i-0598c7d356eba48d7", "i-1234567890abcdef0"]);
  });

  test("the state is read from instanceState, not stateReason", () => {
    const stopped = byId("i-0598c7d356eba48d7");
    // stateReason comes first in this instance, and also has a <code>.
    expect(xmlText(stopped, "code")).toBe("Client.UserInitiatedShutdown");
    const state = xmlChild(stopped, "instanceState") ?? "";
    expect(xmlChildText(state, "name")).toBe("stopped");
    expect(xmlChildText(state, "code")).toBe("80");
    const reason = xmlChild(stopped, "stateReason") ?? "";
    expect(xmlChildText(reason, "code")).toBe("Client.UserInitiatedShutdown");

    const running = xmlChild(byId("i-1234567890abcdef0"), "instanceState");
    expect(xmlChildText(running ?? "", "name")).toBe("running");
  });

  test("tagSet and groupSet items stay apart", () => {
    const first = byId("i-1234567890abcdef0");
    const tags = Object.fromEntries(
      xmlItems(first, "tagSet").map((t) => [
        xmlChildText(t, "key"),
        xmlChildText(t, "value"),
      ]),
    );
    expect(tags).toEqual({
      Name: "Server_1",
      "convex-fleet/fleet": "prod",
      "convex-fleet/token": "abcdefgh234567qz",
    });
    expect(
      xmlItems(first, "groupSet").map((g) => xmlChildText(g, "groupId")),
    ).toEqual(["sg-e4076980"]);
    const second = byId("i-0598c7d356eba48d7");
    expect(
      xmlItems(second, "tagSet").map((t) => xmlChildText(t, "value")),
    ).toEqual(["Server_2"]);
    expect(
      xmlItems(second, "groupSet").map((g) => xmlChildText(g, "groupName")),
    ).toEqual(["SecurityGroup2"]);
  });

  test("an element's own set is read, not a deeper one", () => {
    // Reservation 1's own <groupSet/> is empty and comes after its
    // instances, whose groupSets are deeper.
    const [first] = xmlItems(doc, "reservationSet");
    expect(xmlItems(first ?? "", "groupSet")).toEqual([]);
  });

  test("an absent own set is empty, even when a nested child has one", () => {
    const parent =
      "<id>p</id><children><item><id>c</id><tagSet><item><key>k</key></item></tagSet></item></children>";
    expect(xmlItems(parent, "tagSet")).toEqual([]);
    const [child] = xmlItems(parent, "children");
    expect(xmlItems(child ?? "", "tagSet")).toHaveLength(1);
  });

  test("an item nested in an item is one item of its own set", () => {
    const first = byId("i-1234567890abcdef0");
    const [eni] = xmlItems(first, "networkInterfaceSet");
    expect(xmlItems(first, "networkInterfaceSet")).toHaveLength(1);
    expect(xmlChildText(eni ?? "", "networkInterfaceId")).toBe("eni-551ba033");
    expect(
      xmlItems(eni ?? "", "privateIpAddressesSet").map((p) =>
        xmlChildText(p, "privateIpAddress"),
      ),
    ).toEqual(["192.168.1.88"]);
  });

  test("xmlChild reads direct children only", () => {
    const first = byId("i-1234567890abcdef0");
    // <privateIpAddress> is a direct child, and also nested deeper.
    expect(xmlChildText(first, "privateIpAddress")).toBe("192.168.1.88");
    // <publicIp> occurs only nested.
    expect(xmlChild(first, "publicIp")).toBeUndefined();
    expect(xmlChildText(first, "reason")).toBe("");
  });
});

describe("xmlChild", () => {
  test("is order-independent and skips the prolog, comments and CDATA", () => {
    const xml =
      '<?xml version="1.0"?><!-- <a>no</a> --><r><b><a>deep</a></b><![CDATA[<a>cdata</a>]]><a>x &amp; y</a></r>';
    const r = xmlChild(xml, "r") ?? "";
    expect(xmlChildText(r, "a")).toBe("x & y");
    expect(xmlChild(r, "b")).toBe("<a>deep</a>");
  });
  test("a self-closing child is empty, an absent one undefined", () => {
    expect(xmlChild("<a/><b>1</b>", "a")).toBe("");
    expect(xmlChild("<b>1</b>", "a")).toBeUndefined();
    expect(xmlItems("<s/>", "s")).toEqual([]);
    expect(xmlItems("<b/>", "s")).toEqual([]);
  });
});

describe("error replies", () => {
  test("Code and Message decode", () => {
    const xml =
      "<Response><Errors><Error><Code>SomeCode</Code><Message>a &amp; b</Message></Error></Errors><RequestID>x</RequestID></Response>";
    expect(xmlText(xml, "Code")).toBe("SomeCode");
    expect(xmlText(xml, "Message")).toBe("a & b");
    expect(xmlBlocks(xml, "Error")).toHaveLength(1);
  });
});

describe("xmlText", () => {
  test("decodes named and numeric entities", () => {
    expect(xmlText("<a>x &amp; &#x41;</a>", "a")).toBe("x & A");
    expect(
      xmlText("<a>&lt;b&gt; &quot;q&quot; &apos;s&apos; &#66;</a>", "a"),
    ).toBe("<b> \"q\" 's' B");
  });
  test("is absent for a missing tag", () => {
    expect(xmlText("<a>1</a>", "b")).toBeUndefined();
  });
  test("a tag name is not matched as a prefix of another", () => {
    expect(xmlText("<KeyCount>3</KeyCount><Key>k</Key>", "Key")).toBe("k");
  });
  test("handles empty and CDATA content", () => {
    expect(xmlText("<a></a>", "a")).toBe("");
    expect(xmlText("<a><![CDATA[<x> & y]]></a>", "a")).toBe("<x> & y");
  });
});
