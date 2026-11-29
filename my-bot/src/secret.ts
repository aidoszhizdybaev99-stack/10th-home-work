// Telegram принимает в секрете webhook только латиницу, цифры, _ и - (до 256 символов).
// Если в WEBHOOK_SECRET есть другие символы, берём вместо него отпечаток SHA-256.

import { env } from "cloudflare:workers";

export async function webhookSecret(): Promise<string> {
	if (/^[A-Za-z0-9_-]{1,256}$/.test(env.WEBHOOK_SECRET)) {
		return env.WEBHOOK_SECRET;
	}
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.WEBHOOK_SECRET));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
