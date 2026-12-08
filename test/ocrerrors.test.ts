import { describe, expect, it } from "vitest";
import { describePageError } from "../src/lib/ocr";

describe("describePageError", () => {
  const decode = Object.assign(new Error("The source image could not be decoded."), { name: "InvalidStateError" });
  it("says a file is empty or damaged instead of the browser's wording", () => {
    expect(describePageError(decode, 0)).toBe("the image file is empty (0 bytes)");
    expect(describePageError(decode, 41_230)).toBe("the image is damaged or not a picture (41,230 bytes)");
  });
  it("passes other errors through", () => {
    expect(describePageError(new Error("worker crashed"), 10)).toBe("worker crashed");
  });
});
