import { expect, it } from "vitest";
import { thumbnailUrl } from "./thumbnail.js";

it("asks the server for the small copy of a stored picture only", () => {
  expect(thumbnailUrl("/api/v1/media/a.png")).toBe("/api/v1/media/a.png?thumb");
  expect(thumbnailUrl("/api/v1/media/a.png?thumb")).toBe("/api/v1/media/a.png?thumb");
  expect(thumbnailUrl("blob:http://localhost/1")).toBe("blob:http://localhost/1");
  expect(thumbnailUrl("https://example.com/a.png")).toBe("https://example.com/a.png");
});
