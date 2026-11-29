// Telegram-бот на Cloudflare Worker: погода в твоём городе и курсы валют.
// Telegram сам присылает сообщения на адрес /Telegram (webhook).
// Команды: /city (запомнить город), /weather (погода) и /rates (курсы).
// Без команды: название города — погода, название валюты — курс.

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

// ChatSettings не гарантирует, что в KV лежит именно это, поэтому проверяем сами.
// Если записи нет, это не JSON или в нём нет города, возвращает null
async function readSettings(chatId: number): Promise<ChatSettings | null> {
	const raw = await env.CITY_KV.get(String(chatId));
	if (raw === null) return null;

	try {
		const data = JSON.parse(raw) as { city?: unknown } | null;
		const city = data?.city;
		return typeof city === "string" && city.trim() ? { city } : null;
	} catch {
		return null;
	}
}

async function weatherText(chatId: number): Promise<string> {
	const settings = await readSettings(chatId);
	if (!settings) return "Напиши /city и свой город";

	return (
		(await cityWeatherText(settings.city)) ??
		`Не нашёл город «${settings.city}». Напиши /city и свой город ещё раз`
	);
}

// Погода в любом городе. Если такого города нет, возвращает null
async function cityWeatherText(city: string): Promise<string | null> {
	// Погоде нужны координаты, поэтому сначала ищем город по названию
	const query = new URLSearchParams({ name: city, count: "1", language: "ru" });
	const { results } = await getJson<Geocoding>(
		`https://geocoding-api.open-meteo.com/v1/search?${query}`,
	);
	const place = results?.[0];
	if (!place) return null;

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

// Какими словами можно назвать валюту
const CURRENCY_WORDS = new Map(
	Object.entries({
		USD: ["usd", "доллар", "доллары", "бакс", "$"],
		EUR: ["eur", "евро", "€"],
		RUB: ["rub", "рубль", "рубли", "₽"],
		KZT: ["kzt", "тенге", "₸"],
		TRY: ["try", "лира", "лиры"],
		CNY: ["cny", "юань", "юани"],
		GBP: ["gbp", "фунт", "фунты", "£"],
		JPY: ["jpy", "иена", "йена"],
		KGS: ["kgs", "сом"],
		UZS: ["uzs", "сум"],
		AED: ["aed", "дирхам"],
		CHF: ["chf", "франк"],
	}).flatMap(([code, words]) => words.map((word) => [word, code] as const)),
);

// "евро" -> ["EUR"], "usd rub" -> ["USD", "RUB"], "Астана" -> null
function findCurrencies(text: string): string[] | null {
	const words = text.toLowerCase().split(/[\s/]+/);
	if (words.length > 2) return null;

	const codes: string[] = [];
	for (const word of words) {
		const code = CURRENCY_WORDS.get(word);
		if (!code) return null;
		codes.push(code);
	}
	return codes;
}

// Одна валюта — курс к тенге, две — курс первой ко второй
async function currencyText([first = "USD", second = "KZT"]: string[]): Promise<string> {
	// Для самого тенге показываем, сколько тенге стоит доллар
	const base = first === second ? "USD" : first;
	const { rate } = await getCurrency(base, second);
	return `💱 1 ${base} = ${rate} ${second}`;
}

// Обычное сообщение без команды: это валюта или город
async function plainText(text: string): Promise<string> {
	if (text.toLowerCase() === "привет") return HELP_TEXT;

	const currencies = findCurrencies(text);
	if (currencies) return await currencyText(currencies);

	return (
		(await cityWeatherText(text)) ??
		`Не нашёл «${text}». Напиши название города или валюты, например: Астана или евро`
	);
}

const HELP_TEXT =
	"Привет! Я умею:\nНапиши город (Астана) — покажу погоду\nНапиши валюту (доллар, EUR, usd rub) — покажу курс\n/city Астана — запомнить твой город\n/weather — погода в твоём городе\n/rates — курсы доллара и лиры к тенге и кросс-курс";

async function replyText(chatId: number, text: string): Promise<string> {
	// "/city@my_bot Нью Йорк" -> команда "/city", аргумент "Нью Йорк"
	const [first = "", ...rest] = text.trim().split(/\s+/);
	const command = first.split("@")[0];

	try {
		if (command === "/city") return await cityText(chatId, rest.join(" "));
		if (command === "/weather") return await weatherText(chatId);
		if (command === "/rates") return await ratesText();
		if (command.startsWith("/")) return HELP_TEXT;
		return await plainText(text.trim());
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
