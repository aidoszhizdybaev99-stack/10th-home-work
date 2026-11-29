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
		},
	},
});
