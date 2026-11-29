import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "aid-worker",
		compatibilityDate: "2026-11-23",
		entrypoint,
		// Логи в панели Cloudflare. Нужны для отладки.
		observability: {
			enabled: true,
			logs: { enabled: true, headSamplingRate: 1, invocationLogs: true, persist: true },
			// Трассировка выключена: она может записать адрес запроса к Telegram, а в нём токен
			traces: { enabled: false, headSamplingRate: 1, persist: true },
			issues: { enabled: false },
		},
		env: {
			// Значения секретов в код не пишутся
			BOT_TOKEN: bindings.secret(),
			WEBHOOK_SECRET: bindings.secret(),
			// KV my-bot-memory: город каждого чата
			CITY_KV: bindings.kv({ id: "45ba0a707cd2402d9c8f67c8e58b5b87" }),
		},
	},
});
