import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pollUntilStopped } from "../pollUntilStopped.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("pollUntilStopped", () => {
    it("runs straight away and never overlaps a slow run", async () => {
        let active = 0;
        let most = 0;
        let runs = 0;
        const stop = pollUntilStopped(async () => {
            runs += 1;
            active += 1;
            most = Math.max(most, active);
            await sleep(30);
            active -= 1;
        }, 5);
        assert.equal(runs, 1);
        await sleep(150);
        stop();
        assert.ok(runs >= 2);
        assert.equal(most, 1);
    });

    it("does not run again once stopped, even when stopped mid-run", async () => {
        let runs = 0;
        const stop = pollUntilStopped(async () => {
            runs += 1;
            await sleep(20);
        }, 5);
        stop();
        await sleep(60);
        assert.equal(runs, 1);
    });

    it("keeps going after a failed run", async (t) => {
        t.mock.method(console, "warn", () => {});
        let runs = 0;
        const stop = pollUntilStopped(async () => {
            runs += 1;
            throw new Error("timeout");
        }, 5);
        await sleep(60);
        stop();
        assert.ok(runs >= 2);
    });
});
