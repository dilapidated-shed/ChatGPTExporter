import { describe, expect, it, vi } from "vitest";
import * as envelopes from "../../src/chatgpt/envelopes";
import { validateConversationEvidence } from "../../src/chatgpt/evidence";

type Mapping = Record<string, envelopes.ChatGptMappingNode>;

function node(id: string, parent: string | null = null, children: string[] = []): envelopes.ChatGptMappingNode {
  return { id, parent, children, message: null };
}

function validate(mapping: Mapping) {
  return validateConversationEvidence({
    id: "fixture", mapping, current_node: "root", title: null, create_time: null, update_time: null,
  }, "fixture", "single");
}

function countReads(mapping: Mapping) {
  // The parser copies child arrays. Instrument its real output so reads
  // inside both graphFindings and the reciprocal checks are observable.
  const reads = { child: 0, parent: 0 };
  const parse = envelopes.parseConversationDetail;
  const spy = vi.spyOn(envelopes, "parseConversationDetail").mockImplementationOnce(raw => {
    const detail = parse(raw);
    for (const item of Object.values(detail.mapping)) {
      const parent = item.parent;
      Object.defineProperty(item, "parent", { get() { reads.parent++; return parent; } });
      item.children = new Proxy(item.children, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads.child++;
          return Reflect.get(target, key, receiver);
        },
      });
    }
    return detail;
  });
  try {
    validate(mapping);
    return reads;
  } finally {
    spy.mockRestore();
  }
}

describe("conversation evidence edge validation", () => {
  for (const shape of ["star", "chain", "mixed"]) {
    it(`bounds parent and child reads on a ${shape}`, () => {
      for (const edges of [100, 200, 400, 800, 1600]) {
        const mapping: Mapping = { root: node("root") };
        for (let index = 0; index < edges; index++) {
          const id = `n-${index}`;
          const atRoot = index === 0 || shape === "star" || (shape === "mixed" && index % 2 === 0);
          const parent = atRoot ? "root" : `n-${index - 1}`;
          mapping[id] = node(id, parent);
          mapping[parent]!.children.push(id);
        }
        const reads = countReads(Object.fromEntries(Object.entries(mapping).reverse()));
        expect(reads.child).toBeGreaterThanOrEqual(edges);
        expect(reads.child).toBeLessThanOrEqual(6 * edges);
        expect(reads.parent).toBeGreaterThanOrEqual(edges);
        expect(reads.parent).toBeLessThanOrEqual(8 * (edges + 1));
      }
    });
  }

  it("keeps unsorted siblings even when the parent appears last", () => {
    const result = validate({ a: node("a", "root"), b: node("b", "root"), root: node("root", null, ["b", "a"]) });
    expect(result.detail.mapping.root!.children).toEqual(["b", "a"]);
  });

  it("rejects duplicate children and both directions of asymmetric links", () => {
    expect(() => validate({ root: node("root", null, ["a", "a"]), a: node("a", "root") })).toThrow("duplicate child");
    expect(() => validate({ root: node("root"), a: node("a", "root") })).toThrow("parent/child agreement");
    expect(() => validate({ root: node("root", null, ["a"]), a: node("a") })).toThrow("child/parent agreement");
  });

  it("reports the first broken edge in input order when several links disagree", () => {
    expect(() => validate({
      a: node("a", "root"), root: node("root", null, ["b"]), b: node("b"),
    })).toThrow("parent/child agreement");
    expect(() => validate({
      root: node("root", null, ["b"]), a: node("a", "root"), b: node("b"),
    })).toThrow("child/parent agreement");
  });

  it("rejects disconnected cycles even when both links agree", () => {
    expect(() => validate({
      root: node("root"), a: node("a", "b", ["b"]), b: node("b", "a", ["a"]),
    })).toThrow("Invalid conversation evidence: graph");
  });
});
