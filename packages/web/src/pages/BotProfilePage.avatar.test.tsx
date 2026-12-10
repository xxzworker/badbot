// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("../api/index.js", () => ({
  api: {
    getRooms: () => Promise.resolve({ rooms: [] }),
    request: () => Promise.reject(new Error("offline")),
  },
}));

import { RouterProvider } from "../router/index.js";
import { writeUiStyle } from "../utils/uiStyle.js";
import { BotAvatar, botAvatarOf } from "../components/BotAvatar.js";
import { BotProfilePage } from "./BotProfilePage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
});

const shapeOf = (root: ParentNode): string | null | undefined =>
  root.querySelector(".mascot-shape")?.getAttribute("d");

it("classic: a bot with no stored avatar wears the same mascot on its profile as in the chat list", async () => {
  writeUiStyle("classic");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <RouterProvider>
        <BotProfilePage botId="main" name="管家" avatar={null} subPage="" />
      </RouterProvider>,
    );
  });
  const listFace = document.createElement("div");
  listFace.innerHTML = renderToStaticMarkup(<BotAvatar avatar={botAvatarOf({ id: "main", name: "管家", avatar: null })} />);
  expect(shapeOf(listFace)).toBeTruthy();
  expect(shapeOf(container.querySelector(".bot-profile-avatar") ?? container)).toBe(shapeOf(listFace));
  act(() => root.unmount());
});
