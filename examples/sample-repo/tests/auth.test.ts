import { describe, expect, it } from "vitest";
import { authenticate } from "../src/auth.js";

describe("authenticate", () => {
  it("rejects an invalid email", async () => {
    await expect(authenticate("not-an-email", "long-enough-password")).resolves.toBeNull();
  });
});
