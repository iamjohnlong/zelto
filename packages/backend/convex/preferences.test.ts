import { expect, it } from "vitest";
import { newBackend, signUp } from "../test/setup";
import { api } from "./_generated/api";

it("keeps each person's Copilot layout, and leaves their language alone", async () => {
  const t = newBackend();
  const ada = await signUp(t, "ada");
  const grace = await signUp(t, "grace");
  await ada.mutation(api.preferences.setLanguage, { language: "de" });

  expect(await ada.query(api.preferences.get, {})).toEqual({
    language: "de",
    copilotLayout: null,
  });
  await ada.mutation(api.preferences.setCopilotLayout, { layout: "writing" });
  await grace.mutation(api.preferences.setCopilotLayout, { layout: "inline" });

  expect(await ada.query(api.preferences.get, {})).toEqual({
    language: "de",
    copilotLayout: "writing",
  });
  expect((await grace.query(api.preferences.get, {})).copilotLayout).toBe("inline");
  await expect(
    // @ts-expect-error: not a layout
    ada.mutation(api.preferences.setCopilotLayout, { layout: "sideways" }),
  ).rejects.toThrow();
});
