import { SELF } from "cloudflare:test";
import { expect, it } from "vite-plus/test";

it("отвечает 404 на чужой адрес", async () => {
	const response = await SELF.fetch("https://example.com/");
	expect(response.status).toBe(404);
});

it("отклоняет запрос на /Telegram без секрета", async () => {
	const response = await SELF.fetch("https://example.com/Telegram", {
		method: "POST",
		body: JSON.stringify({ message: { chat: { id: 1 }, text: "/weather" } }),
	});
	expect(response.status).toBe(403);
});
