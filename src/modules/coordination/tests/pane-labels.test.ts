/** @fileoverview One function maps a pane label to its owner, so two Mandem services on one Herdr server never touch each other's panes. */
import { describe, expect, it } from "vitest";
import { consumerName, labelFor, sessionOfLabel } from "../domain/pane-labels";
import { createHerdrPaneIo } from "../infrastructure/herdr-pane";
import { fakeHerdr } from "./fakes/herdr";

describe("pane labels", () => {
  it("an unnamed service owns mandem:SESSION, a named one owns mandem[NAME]:SESSION, and neither sees the other's", () => {
    expect(labelFor("eng")).toBe("mandem:eng");
    expect(labelFor("eng", "alpha")).toBe("mandem[alpha]:eng");
    expect(sessionOfLabel("mandem:eng")).toBe("eng");
    expect(sessionOfLabel("mandem[alpha]:eng")).toBeUndefined();
    expect(sessionOfLabel("mandem[alpha]:eng", "alpha")).toBe("eng");
    expect(sessionOfLabel("mandem:eng", "alpha")).toBeUndefined();
    expect(sessionOfLabel("mandem[beta]:eng", "alpha")).toBeUndefined();
    expect(sessionOfLabel("mandem[alpha]x:eng", "alpha")).toBeUndefined();
    expect(sessionOfLabel("user-pane")).toBeUndefined();
  });

  it("a consumer name is a lowercase letter, then up to 31 lowercase letters, digits or hyphens", () => {
    expect(consumerName("alpha-2")).toBe("alpha-2");
    for (const bad of ["", "Alpha", "1a", "a_b", "a".repeat(33), "a]b", "a b"]) expect(() => consumerName(bad)).toThrow(/consumer name/u);
  });

  it("services with different names, and the unnamed one, read, launch and close only their own panes on one server", async () => {
    const fake = fakeHerdr([], [{ paneId: "w1:p1", label: "mandem:legacy" }, { paneId: "w2:p1", label: "mandem[alpha]:eng" }, { paneId: "w3:p1", label: "mandem[beta]:eng" }]);
    const unnamed = createHerdrPaneIo({ parentPaneId: "w1:p1", run: fake.run });
    const alpha = createHerdrPaneIo({ parentPaneId: "w1:p1", run: fake.run, consumer: "alpha" });
    const beta = createHerdrPaneIo({ parentPaneId: "w1:p1", run: fake.run, consumer: "beta" });
    expect(unnamed.readMap()).toEqual({ legacy: "w1:p1" });
    expect(alpha.readMap()).toEqual({ eng: "w2:p1" });
    expect(beta.readMap()).toEqual({ eng: "w3:p1" });
    await alpha.killPane("eng");
    await unnamed.killPane("eng");
    expect(fake.closed).toEqual(["w2:p1"]);
    const fresh = await beta.launchPane({ window: "agents", label: "eng", command: "true", fresh: true });
    expect(fake.closed).toEqual(["w2:p1", "w3:p1"]);
    expect(fake.calls).toContainEqual(["pane", "rename", fresh, "mandem[beta]:eng"]);
    expect(Object.keys((await alpha.readServer()).owned)).toEqual([]);
    expect(Object.keys((await beta.readServer()).owned)).toEqual(["eng"]);
    expect(Object.keys((await unnamed.readServer()).owned)).toEqual(["legacy"]);
  });
});
