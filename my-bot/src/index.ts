// Telegram-бот на Cloudflare Worker: погода в твоём городе и курсы валют.
// Telegram сам присылает сообщения на адрес /Telegram (webhook).
// Команды: /city (запомнить город), /weather (погода) и /rates (курсы).

import { env } from "cloudflare:workers";
import { webhookSecret } from "./secret.ts";

interface TelegramUpdate {
	message?: {
		chat: { id: number };
		text?: string;
	};
}

// То, что лежит в KV под ключом «id чата»
interface ChatSettings {
	city: string;
}

// Ответ поиска города. Если ничего не найдено, results нет вовсе
interface Geocoding {
	results?: {
		name: string;
		latitude: number;
		longitude: number;
	}[];
}

interface Weather {
	current: {
		temperature_2m: number;
		wind_speed_10m: number;
	};
}

interface Currency {
	base: string;
	quote: string;
	rate: number;
}

// ---------- Данные ----------
async function getJson<T>(url: string): Promise<T> {
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Ошибка запроса: ${response.status}`);
	}
	return (await response.json()) as T;
}

function getCurrency(base: string, quote: string): Promise<Currency> {
	return getJson<Currency>(`https://api.frankfurter.dev/v2/rate/${base}/${quote}`);
}

// ---------- Тексты ответов ----------
async function cityText(chatId: number, city: string): Promise<string> {
	if (!city) return "Напиши /city и свой город, например: /city Астана";

	const settings: ChatSettings = { city };
	await env.CITY_KV.put(String(chatId), JSON.stringify(settings));
	return `✅ Запомнил город: ${city}`;
}

async function weatherText(chatId: number): Promise<string> {
	const settings = await env.CITY_KV.get<ChatSettings>(String(chatId), "json");
	if (!settings) return "Напиши /city и свой город";

	// Погоде нужны координаты, поэтому сначала ищем город по названию
	const query = new URLSearchParams({ name: settings.city, count: "1", language: "ru" });
	const { results } = await getJson<Geocoding>(
		`https://geocoding-api.open-meteo.com/v1/search?${query}`,
	);
	const place = results?.[0];
	if (!place) {
		return `Не нашёл город «${settings.city}». Напиши /city и свой город ещё раз`;
	}

	const { current } = await getJson<Weather>(
		`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,wind_speed_10m`,
	);
	return `🌤 ${place.name}: сейчас ${current.temperature_2m} °C\n💨 Ветер ${current.wind_speed_10m} км/ч`;
}

// Кросс-курс USD → TRY через KZT. Нужны оба курса, поэтому Promise.all.
async function ratesText(): Promise<string> {
	const [usdKzt, tryKzt] = await Promise.all([
		getCurrency("USD", "KZT"),
		getCurrency("TRY", "KZT"),
	]);
	return (
		`💵 1 ${usdKzt.base} = ${usdKzt.rate} ${usdKzt.quote}\n` +
		`🇹🇷 1 ${tryKzt.base} = ${tryKzt.rate} ${tryKzt.quote}\n` +
		`🔁 Кросс-курс через KZT: 1 USD = ${(usdKzt.rate / tryKzt.rate).toFixed(4)} TRY`
	);
}

const HELP_TEXT =
	"Привет! Я умею:\n/city Астана — запомнить твой город\n/weather — погода в твоём городе\n/rates — курсы доллара и лиры к тенге и кросс-курс";

async function replyText(chatId: number, text: string): Promise<string> {
	// "/city@my_bot Нью Йорк" -> команда "/city", аргумент "Нью Йорк"
	const [first = "", ...rest] = text.trim().split(/\s+/);
	const command = first.split("@")[0];

	try {
		if (command === "/city") return await cityText(chatId, rest.join(" "));
		if (command === "/weather") return await weatherText(chatId);
		if (command === "/rates") return await ratesText();
		return HELP_TEXT;
	} catch (error) {
		console.error("Ошибка команды", command, error instanceof Error ? error.message : error);
		return "⚠️ Что-то пошло не так, попробуй ещё раз позже";
	}
}

// ---------- Telegram API ----------
async function sendMessage(chatId: number, text: string): Promise<void> {
	// В адресе есть токен, поэтому сам адрес в лог не пишем
	const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chat_id: chatId, text }),
	});
	if (!response.ok) {
		console.error("Telegram sendMessage: статус", response.status);
	}
}

async function handleMessage(chatId: number, text: string): Promise<void> {
	await sendMessage(chatId, await replyText(chatId, text));
}

// ---------- Webhook ----------
export default {
	async fetch(request, _env, ctx) {
		if (new URL(request.url).pathname !== "/Telegram") {
			return new Response("Not found", { status: 404 });
		}
		if (request.method !== "POST") {
			return new Response("Method not allowed", { status: 405 });
		}
		// Защита: Telegram присылает в заголовке секрет, заданный при setWebhook
		const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
		if (!env.WEBHOOK_SECRET || secret !== (await webhookSecret())) {
			return new Response("Forbidden", { status: 403 });
		}

		let update: TelegramUpdate | null;
		try {
			update = await request.json();
		} catch {
			return new Response("Bad request", { status: 400 });
		}

		const message = update?.message;
		if (message?.text) {
			// Сразу отвечаем Telegram «принято», а сообщение обрабатываем следом
			ctx.waitUntil(
				handleMessage(message.chat.id, message.text).catch((error) => {
					console.error("Ошибка:", error instanceof Error ? error.name : "неизвестная");
				}),
			);
		}
		return new Response("ok");
	},
} satisfies ExportedHandler;
